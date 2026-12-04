import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {dayFor,dashboardSeries,dashboardForIdentity} from '../src/dashboard.mjs';
import {timedCredentialWait} from '../runtime/cloud/credential-timing.mjs';
import {allowedApiRequest,proxyApi} from '../src/ui/api.mjs';
const time=s=>Date.parse(s)/1000;
const now=time('2026-12-03T20:00:00Z');
const attempt=(id,task_id,created_at,repository='one',ordinal=1)=>({id,task_id,created_at,repository,ordinal});
const event=(task_id,state,created_at,sequence=1)=>({task_id,state,created_at,sequence});
const bucket=(result,day)=>result.buckets.find(b=>b.day===day);
test('Los Angeles midnight, DST, and incomplete current day',()=>{
  assert.equal(dayFor(time('2026-12-03T07:59:59Z')),'2026-12-02');
  assert.equal(dayFor(time('2026-12-03T08:00:00Z')),'2026-12-03');
  assert.equal(dayFor(time('2026-07-03T06:59:59Z')),'2026-07-02');
  assert.equal(dayFor(time('2026-07-03T07:00:00Z')),'2026-07-03');
  assert.equal(dayFor(time('2026-11-01T08:30:00Z')),dayFor(time('2026-11-01T09:30:00Z')));
  const r=dashboardSeries({attempts:[],events:[],now,days:7});
  assert.equal(r.buckets.length,7);assert.equal(r.buckets.at(-1).incomplete,true);
  assert.equal(r.buckets[0].incomplete,false);assert.equal(r.buckets[0].firstAttempt.value,null);assert.equal(r.buckets[0].credential.median,null);
});
test('unique completions across retries, duplicate events, rework and range boundaries',()=>{
  const earlier=now-40*86400;
  const attempts=[attempt('a','task',earlier),attempt('b','task',now-100,'one',2),attempt('c','other',now-100,'two',3)];
  const events=[event('a','completed',earlier+5),event('a','completed',now-10,2),event('b','completed',now-5),event('c','blocked',now-4)];
  const r=dashboardSeries({attempts,events,now,days:7});const b=r.buckets.at(-1);
  assert.equal(b.completed,0);assert.equal(b.retries,1);assert.equal(b.blocked,1);
  assert.deepEqual(b.firstAttempt,{value:0,success:0,n:1});assert.equal(b.recovery.n,0);
  const filtered=dashboardSeries({attempts,events,now,repository:'one'}).buckets.at(-1);
  assert.equal(filtered.blocked,0);assert.equal(filtered.firstAttempt.value,null);
});
test('resolved recovery denominator, unresolved exclusion, repository filter and credential deduplication',()=>{
  const attempts=[attempt('a','task',now-100),attempt('b','task',now-70,'one',2),attempt('c','pending',now-60),attempt('d','x',now-50,'two')];
  const events=[event('a','failed',now-90),event('b','completed',now-10),event('d','failed',now-5)];
  const evidence_json=JSON.stringify({slice:0,startedAtMs:(now-40)*1000,endedAtMs:(now-20)*1000});
  const history=[{kind:'credential_wait',attempt_id:'b',evidence_json,created_at:now-20,sequence:1},{kind:'credential_wait',attempt_id:'b',evidence_json,created_at:now-19,sequence:2},{kind:'receipt_retry_scheduled',attempt_id:'d',created_at:now-25}];
  const b=dashboardSeries({attempts,events,history,now,repository:'one'}).buckets.at(-1);
  assert.equal(b.completed,1);assert.deepEqual(b.firstAttempt,{value:0,success:0,n:1});assert.deepEqual(b.recovery,{value:1,success:1,n:1});assert.deepEqual(b.credential,{median:20,p95:20,n:1});
  assert.deepEqual(dashboardSeries({attempts,events,history,now}).buckets.at(-1).recovery,{value:.5,success:1,n:2});
});
test('historical measured waits are counted once only on an unambiguous Pacific day',()=>{
  const attempts=['one','two','three'].map(id=>({...attempt(id,id,now-100),wait_ms:7500}));
  attempts[2].started_at=now-86400;
  const events=attempts.map(a=>event(a.id,'completed',now-1));
  const history=[{kind:'credential_wait',attempt_id:'one',created_at:now-1,sequence:1,
    evidence_json:JSON.stringify({slice:0,startedAtMs:(now-12)*1000,endedAtMs:(now-2)*1000})}];
  assert.deepEqual(dashboardSeries({attempts,events,history,now}).buckets.at(-1).credential,{median:8.75,p95:10,n:2});
});

test('credential timing includes transport retries and carries no secrets',async()=>{
  let calls=0,ticks=[1000,9000];
  const {grant,timing}=await timedCredentialWait({async waitForCredential(id,budget){assert.equal(id,"id");assert.equal(budget,30000);if(++calls<3)throw Error('secret');return {kind:'granted',auth:'secret'};}},'id',()=>ticks.shift());
  assert.equal(grant.kind,'granted');assert.deepEqual(timing,{startedAtMs:1000,endedAtMs:9000});
  assert.equal(JSON.stringify(timing).includes('secret'),false);
});
test('dashboard SQL backfill, prospective recovery trigger, auth and API filters',async()=>{
  const db=new DatabaseSync(':memory:');
  try{
    for(const file of ['0020_standalone_dispatch.sql','0021_standalone_d1_proof.sql','0022_standalone_codex_runner.sql','0023_native_tasks.sql','0024_repository_store.sql','0026_artifacts_task_authority.sql','0027_repository_registrations.sql','0029_manual_task_unblock.sql','0030_force_immediate_run.sql','0031_native_scheduling.sql','0032_native_task_numbers.sql','0033_task_notes.sql','0034_task_archival.sql','0035_task_priority.sql','0037_dashboard_recovery.sql'])db.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
    db.exec(`INSERT INTO native_tasks(id,title,instructions,created_by,data_json) VALUES ('t','Task','Do it','test','{"repositoryBinding":"one"}');
      INSERT INTO standalone_tasks(id,instructions) VALUES ('a','Do it');
      INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES ('a','t','test');
      UPDATE standalone_tasks SET state='failed' WHERE id='a';
      INSERT INTO standalone_tasks(id,instructions) VALUES ('b','Do it');
      INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES ('b','t','test');
      UPDATE standalone_tasks SET state='completed' WHERE id='b';`);
    assert.equal(db.prepare("SELECT count(*) AS n FROM native_task_history WHERE kind='recovery_outcome'").get().n,1);
    const env={DB:{prepare(sql){let args=[];return {bind(...values){args=values;return this;},async all(){return {results:db.prepare(sql).all(...args)};}};},async batch(statements){return Promise.all(statements.map(s=>s.all()));}}};
    assert.equal((await dashboardForIdentity('no@example.com',{},env)).status,403);
    assert.equal((await dashboardForIdentity('test@from-trees.com',{days:8},env)).status,400);
    const response=await dashboardForIdentity('test@from-trees.com',{days:7,repository:'one'},env);
    const data=await response.json();assert.equal(response.status,200);assert.equal(data.buckets.at(-1).completed,1);assert.equal(data.buckets.at(-1).recovery.n,1);assert.equal(data.backlog,0);assert.equal(data.lifecycle.deployed,0);
    db.exec("UPDATE standalone_tasks SET state='blocked' WHERE id='b'");
    const blocked=await (await dashboardForIdentity('test@from-trees.com',{repository:'one'},env)).json();assert.equal(blocked.backlog,1);
    const other=await (await dashboardForIdentity('test@from-trees.com',{repository:'two'},env)).json();assert.equal(other.backlog,0);
    assert.equal(allowedApiRequest('GET','/api/dashboard'),true);assert.equal(allowedApiRequest('POST','/api/dashboard'),false);
    const proxy=await proxyApi(new Request('https://metis/api/dashboard?days=7'),{CONTROL_PLANE:{async dashboard(email,options){assert.equal(options.days,'7');return {body:JSON.stringify(data),status:200};}}},{email:'test@from-trees.com'});
    assert.equal(proxy.status,200);
    assert.equal((await proxyApi(new Request('https://metis/api/dashboard?days=7&days=30'),{},{})).status,400);
  }finally{db.close();}
});

test('credential median and nearest-rank p95 use observed samples only; midnight places outcomes correctly',()=>{
  const attempts=[],events=[],history=[];
  for(let i=1;i<=20;i++){
    const id='a'+i;attempts.push(attempt(id,'t'+i,now-100));
    history.push({sequence:i,kind:'credential_wait',attempt_id:id,created_at:now-1,evidence_json:JSON.stringify({slice:0,startedAtMs:(now-i)*1000,endedAtMs:now*1000})});
  }
  history.push({sequence:21,kind:'credential_wait',attempt_id:'a1',created_at:now,evidence_json:JSON.stringify({slice:9,startedAtMs:2000,endedAtMs:1000})});
  events.push(event('a1','completed',time('2026-12-03T07:59:59Z')),event('a2','completed',time('2026-12-03T08:00:00Z')));
  const r=dashboardSeries({attempts,events,history,now});
  assert.equal(bucket(r,'2026-12-02').completed,1);assert.equal(bucket(r,'2026-12-03').completed,1);
  assert.deepEqual(r.buckets.at(-1).credential,{median:10.5,p95:19,n:20});
});
