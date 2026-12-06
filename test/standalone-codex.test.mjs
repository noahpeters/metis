import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {executeStandaloneCodex} from '../src/standalone-codex.mjs';
import {executeOnce,retireStoppedRunner} from '../runtime/cloud/execution-ledger.mjs';
import worker from '../src/index.mjs';

function fixture(t) {
  const sqlite=new DatabaseSync(':memory:');t.after(()=>sqlite.close());
  for(const file of ['0020_standalone_dispatch.sql','0021_standalone_d1_proof.sql','0022_standalone_codex_runner.sql','0023_native_tasks.sql','0024_repository_store.sql','0029_manual_task_unblock.sql','0030_force_immediate_run.sql','0031_native_scheduling.sql','0032_native_task_numbers.sql','0033_task_notes.sql','0034_task_archival.sql','0035_task_priority.sql','0036_queued_rework.sql','0038_deployment_archival.sql','0039_runtime_release_guard.sql','0040_recovered_native_reviews.sql','0041_native_child_diff_parents.sql','0042_native_task_planning.sql','0043_planning_references.sql','0045_manual_planning_start.sql','0046_verified_conflict_resolution.sql','0047_direct_planning_runs.sql'])sqlite.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
  let failCompletion=false;
  const DB={prepare(sql){let args=[];return {bind(...values){args=values;return this;},async first(){return sqlite.prepare(sql).get(...args)??null;},async run(){if(failCompletion&&sql.includes('result_json=?'))throw new Error('D1 unavailable');return {meta:{changes:Number(sqlite.prepare(sql).run(...args).changes)}};}};}};
  const result={operation:'codex_exec',taskId:'123',exitCode:0,turnCompleted:true,threadId:'actual-thread',commandCount:2,finalMessage:'Verified',billingMode:'included_subscription',artifacts:[],containerStopped:true};
  const receipts=[];
  const env={DB,PUBLIC_BASE_URL:'http://localhost',STANDALONE_DISPATCH_TOKEN:'submit-token',STANDALONE_CODEX_ENABLED:'true',CODEX_RUNTIME:{async execute(task){receipts.push(task);return {state:'completed',result};}},DISPATCH_QUEUE:{sent:[],async send(body){this.sent.push(body);}}};
  const insert=(id='123')=>sqlite.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor) VALUES (?,'Implement and verify a function','queued','codex')").run(id);
  const post=body=>worker.fetch(new Request('https://example.com/v1/standalone/tasks',{method:'POST',headers:{authorization:'Bearer submit-token'},body:JSON.stringify(body)}),env);
  return {sqlite,env,insert,result,receipts,post,setFailure(value){failCompletion=value;}};
}
test('real execution admission is explicit and disabled without cloud runtime',async t=>{
  const f=fixture(t);
  delete f.env.STANDALONE_CODEX_ENABLED;
  assert.equal((await f.post({instructions:'do work',executor:'codex'})).status,503);
  assert.equal(f.env.DISPATCH_QUEUE.sent.length,0);
  assert.equal((await f.post({instructions:'do work',executor:'other'})).status,400);
  assert.equal((await f.post({instructions:'proof unchanged'})).status,202);
  assert.equal(f.env.DISPATCH_QUEUE.sent[0].type,'standalone_proof');
});
test('Codex submission persists its executor and uses separate queue message',async t=>{
  const f=fixture(t);const r=await f.post({instructions:'do real work',executor:'codex'});assert.equal(r.status,202);
  const {id}=await r.json();assert.equal(f.sqlite.prepare('SELECT executor FROM standalone_tasks WHERE id=?').get(id).executor,'codex');
  assert.deepEqual(f.env.DISPATCH_QUEUE.sent,[{type:'standalone_codex',taskId:id}]);
  assert.equal((await f.post({instructions:'A second execution',executor:'codex'})).status,409);
  assert.equal(f.env.DISPATCH_QUEUE.sent.length,1);
});
test('cloud receipt is persisted independently in D1 and API exposes execution evidence',async t=>{
  const f=fixture(t);f.insert();await executeStandaloneCodex(f.env,'123');
  const row=f.sqlite.prepare('SELECT * FROM standalone_tasks WHERE id=?').get('123');assert.equal(row.state,'completed');assert.deepEqual(JSON.parse(row.result_json),f.result);
  assert.deepEqual(f.sqlite.prepare('SELECT state FROM standalone_task_events ORDER BY sequence').all().map(r=>r.state),['queued','running','completed']);
  const response=await worker.fetch(new Request('https://example.com/v1/standalone/tasks/123',{headers:{authorization:'Bearer submit-token'}}),f.env);
  assert.deepEqual((await response.json()).result,f.result);
  await executeStandaloneCodex(f.env,'123');assert.equal(f.receipts.length,1);
});
test('missing command evidence cannot be labeled completed',async t=>{
  const f=fixture(t);f.insert();f.result.commandCount=0;
  await assert.rejects(executeStandaloneCodex(f.env,'123',4));
  assert.equal(f.sqlite.prepare('SELECT state FROM standalone_tasks').get().state,'blocked');
});
test('a successful Codex turn without confirmed shutdown cannot be labeled completed',async t=>{
  const f=fixture(t);f.insert();delete f.result.containerStopped;
  await assert.rejects(executeStandaloneCodex(f.env,'123',4),/shutdown was not confirmed/);
  assert.equal(f.sqlite.prepare('SELECT state FROM standalone_tasks').get().state,'blocked');
});
test('runtime failures and lost D1 writes retry the same durable task identity',async t=>{
  const f=fixture(t);f.insert();f.setFailure(true);
  await assert.rejects(executeStandaloneCodex(f.env,'123'));f.setFailure(false);
  await executeStandaloneCodex(f.env,'123',2);assert.equal(f.receipts.length,2);assert.deepEqual(f.receipts[0],f.receipts[1]);
  assert.equal(f.sqlite.prepare('SELECT state FROM standalone_tasks').get().state,'completed');
});
test('runtime blocked state and disabled execution remain first class',async t=>{
  const f=fixture(t);f.insert();f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'subscription_auth_missing'});
  await executeStandaloneCodex(f.env,'123');assert.equal(f.sqlite.prepare('SELECT state FROM standalone_tasks').get().state,'blocked');
  f.insert('456');f.env.STANDALONE_CODEX_ENABLED='false';await executeStandaloneCodex(f.env,'456');assert.equal(f.sqlite.prepare('SELECT state FROM standalone_tasks WHERE id=?').get('456').state,'blocked');
});
test('durable runtime ledger never launches accepted work twice after restart',async()=>{
  const data=new Map();const storage={get:async k=>data.get(k),put:async(k,v)=>data.set(k,v)};
  const task={taskId:'123',instructions:'do real work'};let calls=0;
  const run=async()=>{calls++;return {state:'completed',result:{some:'evidence'}};};
  const result=await executeOnce(storage,task,run);assert.deepEqual(await executeOnce(storage,task,run),result);assert.equal(calls,1);
  assert.deepEqual(await executeOnce(storage,{...task,executionSlice:0},run),result);
  const next=await executeOnce(storage,{...task,executionSlice:1},run);
  assert.deepEqual(await executeOnce(storage,{...task,executionSlice:1},run),next);
  assert.equal(calls,2);
  assert.equal((await executeOnce(storage,{...task,instructions:'different'},run)).reason,'task_identity_conflict');
  data.set('task:123',{identity:JSON.stringify(task)});
  assert.equal((await executeOnce(storage,task,run)).reason,'execution_acceptance_ambiguous');assert.equal(calls,2);
});
test('ambiguous runtime transport does not trigger a second execution',async()=>{
  const data=new Map();const storage={get:async k=>data.get(k),put:async(k,v)=>data.set(k,v)};let calls=0;
  const task={taskId:'x',instructions:'work'};
  const run=async()=>{calls++;throw new Error('connection lost after spawn');};
  assert.equal((await executeOnce(storage,task,run)).state,'blocked');
  assert.equal((await executeOnce(storage,task,run)).state,'blocked');assert.equal(calls,1);
});

test('retirement refuses an active runner and prevents every later delivery from launching',async()=>{
  const rows=new Map();
  const storage={
    get:async key=>rows.get(key),
    put:async (key,value)=>rows.set(key,value),
    list:async ({prefix})=>new Map([...rows].filter(([key])=>key.startsWith(prefix))),
  };
  const task={taskId:'attempt',instructions:'work'};
  const key='task:'+task.taskId;
  rows.set(key,{acceptedAt:'now'});
  assert.equal(await retireStoppedRunner(storage,task.taskId,null,()=>false),null);
  assert.equal(rows.has('retired:'+task.taskId),false);
  assert.deepEqual(await retireStoppedRunner(storage,task.taskId,null,()=>true),{retrySafe:false});
  const shouldNotLaunch=()=>assert.fail('Retired attempt must never reach the runner');
  for(const executionSlice of [undefined,0,1,5]){
    const receipt=await executeOnce(storage,{...task,executionSlice},shouldNotLaunch);
    assert.equal(receipt.reason,'execution_retired');
  }
});

test('only a known matching terminal failure with no later slice confirms safe retry',async()=>{
  const rows=new Map();
  const storage={
    get:async key=>rows.get(key),
    put:async (key,value)=>rows.set(key,value),
    list:async ({prefix})=>new Map([...rows].filter(([key])=>key.startsWith(prefix))),
  };
  const reason='credential_broker_unavailable';
  rows.set('task:known',{receipt:{state:'blocked',reason}});
  rows.set('task:later',{receipt:{state:'blocked',reason}});
  rows.set('task:later:1',{acceptedAt:'now'});
  rows.set('task:ambiguous',{receipt:{state:'blocked',reason:'execution_transport_ambiguous'}});
  assert.deepEqual(await retireStoppedRunner(storage,'known',reason,()=>true),{retrySafe:true});
  assert.deepEqual(await retireStoppedRunner(storage,'later',reason,()=>true),{retrySafe:false});
  assert.deepEqual(await retireStoppedRunner(storage,'ambiguous','execution_transport_ambiguous',()=>true),{retrySafe:false});
});
