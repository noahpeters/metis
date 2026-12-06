import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {nativeTasksForIdentity,flushNativeOutbox,reconcileNativeTasks,reconcileNativeRunnerStops,reconcileStandaloneReleaseSlots,executeNativeAttempt} from '../src/native-tasks.mjs';
import worker from '../src/index.mjs';
import {runtimeReleaseGuard} from '../scripts/runtime-release-guard.mjs';
import {chatgptMcp} from '../src/chatgpt-mcp.mjs';
import {proxyApi} from '../src/ui/api.mjs';
import {executeRepositoryPublication,flushRepositoryPublications} from '../src/repository-publication.mjs';
import {scheduleBoardObservations} from '../src/native-task-board.mjs';
import {planNativeRpcRecovery} from '../src/native-recovery.mjs';
function fixture(t,{beforeSchedulingMigration,beforeDeploymentMigration,beforeReleaseGuardMigration,beforeConflictResolutionMigration,databasePath,restored=false}={}){
  const sql=new DatabaseSync(databasePath??':memory:');t.after(()=>{if(sql.isOpen)sql.close();});
  if(!restored)for(const file of ['0020_standalone_dispatch.sql','0021_standalone_d1_proof.sql','0022_standalone_codex_runner.sql','0023_native_tasks.sql','0024_repository_store.sql','0026_artifacts_task_authority.sql','0027_repository_registrations.sql','0029_manual_task_unblock.sql','0030_force_immediate_run.sql','0031_native_scheduling.sql','0032_native_task_numbers.sql','0033_task_notes.sql','0034_task_archival.sql','0035_task_priority.sql','0036_queued_rework.sql','0038_deployment_archival.sql','0039_runtime_release_guard.sql','0040_recovered_native_reviews.sql','0041_native_child_diff_parents.sql','0042_native_task_planning.sql','0043_planning_references.sql','0045_manual_planning_start.sql','0046_verified_conflict_resolution.sql','0047_direct_planning_runs.sql']) {
    if(file==='0031_native_scheduling.sql')beforeSchedulingMigration?.(sql);
    if(file==='0038_deployment_archival.sql')beforeDeploymentMigration?.(sql);
    if(file==='0046_verified_conflict_resolution.sql')beforeConflictResolutionMigration?.(sql);
    if(file==='0039_runtime_release_guard.sql')beforeReleaseGuardMigration?.(sql);
    sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
  }
  const DB={prepare(query){let args=[];return {bind(...v){args=v;return this;},async first(){return sql.prepare(query).get(...args)??null;},async all(){return {results:sql.prepare(query).all(...args)};},async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}};},batchResult(){return query.startsWith('SELECT') ? {results:sql.prepare(query).all(...args)} : {meta:{changes:Number(sql.prepare(query).run(...args).changes)}};}};},async batch(statements){sql.exec('BEGIN');try{const out=[];for(const s of statements)out.push(s.batchResult());sql.exec('COMMIT');return out;}catch(e){sql.exec('ROLLBACK');throw e;}}};
  const env={DB,PUBLIC_BASE_URL:'http://localhost',STANDALONE_CODEX_ENABLED:'true',CODEX_RUNTIME:{async repositoryReworkStatus(){return {ok:true};},async execute(task){return {state:'completed',result:{operation:'codex_exec',taskId:task.taskId,billingMode:'included_subscription',exitCode:0,turnCompleted:true,threadId:'real-thread-test',commandCount:2,containerStopped:true}};}},DISPATCH_QUEUE:{sent:[],async send(body){this.sent.push(body);}}};
  env.PLANNING_QUEUE={sent:[],async send(body){this.sent.push(body);}};
  const request=(method,path='',body,email='tester@from-trees.com')=>nativeTasksForIdentity(email,method,'/api/tasks'+path,body,env);
  async function create(title='Task'){const id=crypto.randomUUID();assert.equal((await request('POST','',{id,title,instructions:'Write and execute code',data:{project:'example'}})).status,201);return id;}
  const get=async id=>(await (await request('GET','/'+id)).json());
  const action=async(id,action,extra={})=>request('POST',`/${id}/${action}`,{version:(await get(id)).task.version,...extra});
  return {sql,env,request,create,get,action};
}
test('native capture auth, validation, idempotency, and optimistic editing',async t=>{
  const f=fixture(t);assert.equal((await f.request('GET','',null,'outsider@example.com')).status,403);
  assert.equal((await f.request('GET','/not-a-uuid')).status,400);
  assert.equal((await f.request('GET','/'+crypto.randomUUID())).status,404);
  const id=await f.create('<script>task</script>');const original=(await f.get(id)).task;
  assert.equal(original.state,'draft');assert.deepEqual(original.data,{project:'example'});
  const same={id,title:original.title,instructions:original.instructions,data:original.data};
  assert.equal((await f.request('POST','',same)).status,201);
  assert.equal((await f.request('POST','',{...same,title:'different'})).status,409);
  assert.equal((await f.request('POST',`/${id}/edit`,{...same,title:'Edited',version:1})).status,200);
  assert.equal((await f.request('POST',`/${id}/edit`,{...same,version:1})).status,409);
  assert.equal((await f.get(id)).task.title,'Edited');
});
test('dependencies reject self, missing nodes, cycles, and stale replacement without deleting edges',async t=>{
  const f=fixture(t),a=await f.create('A'),b=await f.create('B'),c=await f.create('C');
  assert.equal((await f.action(a,'dependencies',{dependencies:[a]})).status,400);
  assert.equal((await f.action(a,'dependencies',{dependencies:[crypto.randomUUID()]})).status,409);
  assert.equal((await f.action(a,'dependencies',{dependencies:[b]})).status,200);
  assert.equal((await f.action(b,'dependencies',{dependencies:[c]})).status,200);
  assert.equal((await f.action(c,'dependencies',{dependencies:[a]})).status,409);
  assert.equal((await f.request('POST',`/${a}/dependencies`,{version:1,dependencies:[]})).status,409);
  assert.deepEqual((await f.get(a)).dependencies.map(d=>d.id),[b]);
  assert.equal((await f.action(a,'ready')).status,200);
  assert.equal((await f.action(a,'dependencies',{dependencies:[]})).status,409);
});
test('dependency order, single execution slot, queue delivery, and independently retained D1 receipt',async t=>{
  const f=fixture(t),a=await f.create('Parent'),b=await f.create('Child');
  await f.action(b,'dependencies',{dependencies:[a]});await f.action(a,'ready');await f.action(b,'ready');
  assert.equal((await f.action(b,'start',{attempt_id:crypto.randomUUID()})).status,409);
  const run=crypto.randomUUID();assert.equal((await f.action(a,'start',{attempt_id:run})).status,202);
  assert.equal((await f.action(a,'start',{attempt_id:run})).status,202);
  assert.equal(f.env.DISPATCH_QUEUE.sent.length,1);
  assert.equal((await f.action(b,'start',{attempt_id:crypto.randomUUID()})).status,409);
  let ack=false;await worker.queue({messages:[{body:f.env.DISPATCH_QUEUE.sent[0],attempts:1,ack(){ack=true;},retry(){assert.fail('unexpected retry');}}]},f.env);assert.ok(ack);
  const record=await f.get(a);assert.equal(record.task.state,'completed');assert.equal(record.attempts[0].thread_id,'real-thread-test');assert.equal(record.attempts[0].url,`/tasks/${a}/attempts/${run}`);
  assert.deepEqual(record.events.map(e=>e.state),['queued','running','completed']);
  const stored=f.sql.prepare('SELECT result_json FROM standalone_tasks WHERE id=?').get(run);assert.equal(JSON.parse(stored.result_json).threadId,'real-thread-test');
  assert.equal((await f.action(a,'start',{attempt_id:crypto.randomUUID()})).status,409);
  assert.equal((await f.action(a,'cancel')).status,409);
  assert.equal((await f.action(b,'start',{attempt_id:crypto.randomUUID()})).status,202);
});
test('attempt IDs cannot attach another standalone execution; queue outbox recovers send failure',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');
  const foreign=crypto.randomUUID();f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor) VALUES (?,'other','completed','codex')").run(foreign);
  assert.equal((await f.action(id,'start',{attempt_id:foreign})).status,409);assert.equal((await f.get(id)).attempts.length,0);
  const send=f.env.DISPATCH_QUEUE.send;f.env.DISPATCH_QUEUE.send=async()=>{throw Error('outage');};
  const run=crypto.randomUUID();assert.equal((await f.action(id,'start',{attempt_id:run})).status,202);assert.equal((await f.get(id)).task.state,'queued');
  assert.ok((await f.get(id)).attempts[0].rpc_retry_at);
  f.sql.prepare('UPDATE native_task_attempts SET rpc_retry_at=unixepoch()-1 WHERE id=?').run(run);
  f.env.DISPATCH_QUEUE.send=send;await flushNativeOutbox(f.env);assert.equal(f.env.DISPATCH_QUEUE.sent[0].taskId,run);
});
test('ambiguous native runtime fails closed and keeps the execution slot reserved',async t=>{
  const f=fixture(t),a=await f.create(),b=await f.create();await f.action(a,'ready');await f.action(b,'ready');
  f.env.CODEX_RUNTIME.execute=async()=>{throw Error('transport interrupted');};await f.action(a,'start',{attempt_id:crypto.randomUUID()});let retries=0;
  const first=(await f.get(a)).attempts[0].id;
  f.sql.prepare('UPDATE native_task_attempts SET rpc_failure_since=unixepoch()-86401 WHERE id=?').run(first);
  await worker.queue({messages:[{body:f.env.DISPATCH_QUEUE.sent[0],attempts:4,ack(){},retry(){retries++;}}]},f.env);
  assert.equal(retries,0);assert.equal((await f.get(a)).task.state,'blocked');
  f.env.CODEX_RUNTIME.reconcileStoppedRunner=async()=>null;
  await worker.scheduled(null,f.env);
  assert.equal((await f.action(b,'start',{attempt_id:crypto.randomUUID()})).status,409);

  f.env.CODEX_RUNTIME.reconcileStoppedRunner=async()=>({retrySafe:false});
  await worker.scheduled(null,f.env);
  const blocked=await f.get(a);
  assert.equal(blocked.attempts[0].result.runnerRetired,true);
  assert.equal(blocked.attempts[0].result.containerStopped,undefined);
  assert.equal((await f.action(a,'start',{attempt_id:crypto.randomUUID()})).status,409);
  assert.equal((await f.get(b)).task.state,'queued');
});
test('a human can unblock while the sole slot is reserved without changing attempts',async t=>{
  const f=fixture(t),dependency=await f.create('Unfinished prerequisite'),target=await f.create('Blocked');
  await f.action(target,'ready');
  const attempt=crypto.randomUUID();
  assert.equal((await f.action(target,'start',{attempt_id:attempt})).status,202);
  f.sql.prepare("UPDATE standalone_tasks SET state='blocked',error='no receipt' WHERE id=?").run(attempt);
  f.sql.prepare("INSERT INTO native_task_dependencies(task_id,dependency_id) VALUES (?,?)").run(target,dependency);
  delete f.env.CODEX_RUNTIME;
  assert.equal((await f.request('POST',`/${target}/unblock`,{},'outsider@example.com')).status,403);
  const result=await chatgptMcp('tester@from-trees.com',{
    jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'unblock_task',arguments:{task_id:target}},
  },f.env);
  assert.equal((await result.json()).result.structuredContent.id,target);
  const detail=await f.get(target);
  assert.equal(detail.task.state,'ready');
  assert.equal(detail.task.manual_unblocked_by,'tester@from-trees.com');
  assert.equal(detail.attempts[0].state,'blocked');
  assert.equal(detail.attempts[0].error,'no receipt');
  assert.equal(f.env.DISPATCH_QUEUE.sent.length,1);
  assert.equal((await (await f.request('GET','/board')).json()).cards.find(card=>card.id===target).lane,'ready');
});
test('confirmed force runs launch directly up to three and ordinary admission stays at one',async t=>{
  const f=fixture(t),[ordinary,fast,second,last,overflow]=await Promise.all(['ordinary','force','second','last','overflow'].map(f.create));
  for(const id of [ordinary,fast,second,last,overflow])await f.action(id,'ready');
  const launches=[];
  f.env.REPOSITORY_EXECUTION={async create(input){launches.push(input);}};
  const regular=crypto.randomUUID(),direct=crypto.randomUUID(),third=crypto.randomUUID();
  assert.equal((await f.action(ordinary,'start',{attempt_id:regular})).status,202);
  assert.equal((await f.action(fast,'start',{attempt_id:direct})).status,409);
  assert.equal((await f.action(fast,'force-run',{attempt_id:direct})).status,400);
  const firstVersion=(await f.get(fast)).task.version;
  assert.equal((await f.action(fast,'force-run',{attempt_id:direct,confirmed:true})).status,202);
  assert.equal((await f.action(fast,'force-run',{attempt_id:direct,confirmed:true,version:firstVersion})).status,202);
  assert.equal((await f.action(fast,'force-run',{attempt_id:crypto.randomUUID(),confirmed:true})).status,409);
  assert.equal((await f.action(second,'force-run',{attempt_id:third,confirmed:true})).status,202);
  const lastRun=crypto.randomUUID();
  assert.equal((await f.action(last,'force-run',{attempt_id:lastRun,confirmed:true})).status,202);
  const denied=await f.action(overflow,'force-run',{attempt_id:crypto.randomUUID(),confirmed:true});
  assert.equal(denied.status,409);
  const denial=await denied.json();assert.equal(denial.blocker.reason,'force_capacity');assert.match(denial.error.message,/three independent runners/);
  assert.deepEqual(launches,[{id:direct,params:{id:direct}},{id:third,params:{id:third}},{id:lastRun,params:{id:lastRun}}]);
  assert.deepEqual(f.env.DISPATCH_QUEUE.sent,[{type:'native_codex',taskId:regular}]);
  assert.equal((await f.get(fast)).attempts[0].state,'running');
  assert.equal((await f.get(overflow)).attempts.length,0);
  const forced=await f.get(fast);
  assert.equal(forced.attempts[0].force_immediate,1);
  assert.equal(forced.attempts[0].queued_at,null);
  assert.deepEqual(forced.events.map(event=>event.state),['running']);

  f.sql.prepare('UPDATE standalone_tasks SET updated_at=unixepoch()-121 WHERE id=?').run(direct);
  await worker.scheduled(null,f.env);
  assert.equal((await f.get(fast)).attempts[0].state,'running');
  assert.equal((await f.get(fast)).task.waiting_reason,'receipt_retry');
  f.sql.prepare('UPDATE native_task_attempts SET rpc_retry_at=unixepoch()-1,sent_at=NULL WHERE id=?').run(direct);
  await worker.scheduled(null,f.env);
  assert.equal(f.env.DISPATCH_QUEUE.sent.some(message=>message.taskId===direct),false);
  assert.ok(launches.filter(workflow=>workflow.id===direct).length>=2);
  assert.ok((await f.get(fast)).attempts[0].rpc_retry_at<Math.floor(Date.now()/1000));
  f.sql.prepare('UPDATE native_task_attempts SET rpc_failure_since=unixepoch()-86401,rpc_retry_at=unixepoch()-1 WHERE id=?').run(direct);
  await worker.scheduled(null,f.env);
  assert.equal((await f.get(fast)).task.state,'blocked');
  assert.match((await f.get(fast)).attempts[0].error,/recovery budget exhausted/);
});
test('three-slot admission counts an ambiguous shutdown as one slot and preserves history',async t=>{
  const f=fixture(t);f.env.NATIVE_CODEX_CAPACITY='3';
  const [old,a,b,c]=await Promise.all(['Old','A','B','C'].map(title=>f.create(title)));
  for(const id of [old,a,b,c])assert.equal((await f.action(id,'ready')).status,200);
  const oldRun=crypto.randomUUID();
  assert.equal((await f.action(old,'start',{attempt_id:oldRun})).status,202);
  f.sql.prepare("UPDATE standalone_tasks SET state='blocked',error='unconfirmed shutdown' WHERE id=?").run(oldRun);
  assert.equal((await f.action(old,'start',{attempt_id:crypto.randomUUID()})).status,409);
  assert.equal((await f.action(a,'start',{attempt_id:crypto.randomUUID()})).status,202);
  assert.equal((await f.action(b,'start',{attempt_id:crypto.randomUUID()})).status,202);
  assert.equal((await f.action(c,'start',{attempt_id:crypto.randomUUID()})).status,409);
  assert.equal((await f.get(old)).attempts[0].error,'unconfirmed shutdown');
});
test('reconciled authentication failures release the only slot and keep the original history',async t=>{
  const f=fixture(t),older=await f.create('Older authentication failure'),target=await f.create('Broker outage');
  for(const id of [older,target])await f.action(id,'ready');
  const oldRun=crypto.randomUUID(),firstAttempt=crypto.randomUUID();
  f.env.NATIVE_CODEX_CAPACITY='2';
  assert.equal((await f.action(older,'start',{attempt_id:oldRun})).status,202);
  assert.equal((await f.action(target,'start',{attempt_id:firstAttempt})).status,202);
  f.env.NATIVE_CODEX_CAPACITY='1';
  const block=f.sql.prepare("UPDATE standalone_tasks SET state='blocked',error=?,result_json=? WHERE id=?");
  block.run('Cloud runtime: codex_execution_not_verified_exit_1_authentication','{"threadId":"old-thread"}',oldRun);
  block.run('Cloud runtime: credential_broker_unavailable','null',firstAttempt);
  const nextAttempt=crypto.randomUUID();
  assert.equal((await f.action(target,'start',{attempt_id:nextAttempt})).status,409);

  f.env.CODEX_RUNTIME.reconcileStoppedRunner=async (id,reason)=>id===firstAttempt&&reason==='credential_broker_unavailable'?{retrySafe:true}:null;
  await worker.scheduled(null,f.env);
  assert.equal((await f.get(target)).attempts[0].result.containerStopped,true);
  assert.equal((await f.action(target,'start',{attempt_id:nextAttempt})).status,409);

  f.env.CODEX_RUNTIME.reconcileStoppedRunner=async (id,reason)=>id===oldRun&&reason==='codex_execution_not_verified_exit_1_authentication'?{retrySafe:true}:null;
  await worker.scheduled(null,f.env);
  assert.deepEqual((await f.get(older)).attempts[0].result,
    {threadId:'old-thread',runnerRetired:true,containerStopped:true,containerStopVerifiedBy:'runtime_reconciliation'});
  await f.action(target,'unblock');
  const version=(await f.get(target)).task.version;
  assert.equal((await f.action(target,'start',{attempt_id:nextAttempt})).status,202);
  assert.equal((await f.request('POST',`/${target}/start`,{version,attempt_id:crypto.randomUUID()})).status,409);
  assert.equal((await f.action(older,'start',{attempt_id:crypto.randomUUID()})).status,409);
  f.env.STANDALONE_DISPATCH_TOKEN='test-token';
  const standalone=await worker.fetch(new Request('https://example.com/v1/standalone/tasks',{
    method:'POST',headers:{authorization:'Bearer test-token'},
    body:JSON.stringify({instructions:'Parallel diagnostic',executor:'codex'}),
  }),f.env);
  assert.equal(standalone.status,409);
  assert.deepEqual((await f.get(target)).attempts.map(a=>a.state),['queued','blocked']);
  assert.equal((await f.get(older)).attempts.length,1);
});
test('cancelled native and standalone Codex records ignore late queue deliveries',async t=>{
  const f=fixture(t),id=await f.create();
  await f.action(id,'ready');
  const nativeId=crypto.randomUUID(),standaloneId=crypto.randomUUID();
  assert.equal((await f.action(id,'start',{attempt_id:nativeId})).status,202);
  f.sql.prepare("UPDATE standalone_tasks SET state='cancelled' WHERE id=?").run(nativeId);
  f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor) VALUES (?,'old','cancelled','codex')").run(standaloneId);
  f.env.CODEX_RUNTIME.execute=async()=>assert.fail('cancelled task must never reach Codex');
  const messages=[{type:'native_codex',taskId:nativeId},{type:'standalone_codex',taskId:standaloneId}];
  let acknowledgements=0;
  await worker.queue({messages:messages.map(body=>({body,attempts:1,ack(){acknowledgements++;},retry(){assert.fail('cancelled task retried');}}))},f.env);
  assert.equal(acknowledgements,2);
  assert.equal((await f.get(id)).task.state,'cancelled');
  assert.equal(f.sql.prepare('SELECT state FROM standalone_tasks WHERE id=?').get(standaloneId).state,'cancelled');
});
test('native UI proxy forwards verified identity and rejects cross-origin writes and oversized bodies',async()=>{
  let call;const env={CONTROL_PLANE:{async nativeTasks(...args){call=args;return {status:200,body:'{}'};}}};
  const identity={email:'tester@from-trees.com'};
  await proxyApi(new Request('https://ui/api/tasks'),env,identity);assert.deepEqual(call.slice(0,3),[identity.email,'GET','/api/tasks']);
  for(const [headers,body,status] of [[{origin:'https://evil', 'content-type':'application/json'},'{}',403],[{},'{}',415],[{'content-type':'application/json'},'x'.repeat(40001),413]])assert.equal((await proxyApi(new Request('https://ui/api/tasks',{method:'POST',headers,body}),env,identity)).status,status);
});
test('safe explicit retry retains separate attempts; stale starts cannot create extra runs',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');
  f.env.CODEX_RUNTIME.execute=async()=>({state:'failed',reason:'execution_failed',result:{containerStopped:true}});
  const oldVersion=(await f.get(id)).task.version,run=crypto.randomUUID();
  await f.action(id,'start',{attempt_id:run});
  await worker.queue({messages:[{body:f.env.DISPATCH_QUEUE.sent[0],attempts:1,ack(){},retry(){assert.fail('unexpected retry');}}]},f.env);
  assert.equal((await f.request('POST',`/${id}/start`,{version:oldVersion,attempt_id:run})).status,202);
  assert.equal((await f.request('POST',`/${id}/start`,{version:oldVersion,attempt_id:crypto.randomUUID()})).status,409);
  assert.equal((await f.action(id,'start',{attempt_id:crypto.randomUUID()})).status,409);
  await f.action(id,'unblock');
  assert.equal((await f.action(id,'start',{attempt_id:crypto.randomUUID()})).status,202);
  assert.equal((await f.get(id)).attempts.length,2);
});
async function submittedReworkTask(f) {
  const id=await f.create('Submitted review'),attempt_id=crypto.randomUUID();
  await f.action(id,'ready');await f.action(id,'start',{attempt_id});
  const target={taskId:id,attemptId:attempt_id,adapter:'github',repository:'example/project',targetRef:'main',review:{id:'158',revision:'a'.repeat(40),url:'https://github.com/example/project/pull/158'}};
  f.sql.prepare('UPDATE native_tasks SET data_json=? WHERE id=?').run(JSON.stringify({repositoryBinding:'example'}),id);
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run(JSON.stringify({containerStopped:true,repository:{binding:'example',canRework:true,publication:{state:'published',receipt:target}}}),attempt_id);
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:true,canRework:true});
  return {id,attempt_id,target,request:{attempt_id:crypto.randomUUID(),reason:'resolve_conflicts',instructions:'Resolve conflicts and run the checks.'}};
}
test('saturated rework persists without consuming capacity, replays exactly and dispatches automatically on the same review',async t=>{
  const f=fixture(t),q=await submittedReworkTask(f),busy=await f.create('Occupant');await f.action(busy,'ready');await f.action(busy,'start',{attempt_id:crypto.randomUUID()});
  const version=(await f.get(q.id)).task.version;
  assert.equal((await f.action(q.id,'rework',q.request)).status,202);
  let detail=await f.get(q.id);assert.equal(detail.task.state,'queued_rework');assert.equal(detail.task.waiting_reason,'capacity');assert.equal(detail.attempts.length,1);
  assert.equal(detail.rework_requests[0].target_attempt_id,q.attempt_id);assert.deepEqual(JSON.parse(detail.rework_requests[0].target_json),q.target);
  assert.equal((await f.request('POST',`/${q.id}/rework`,{version,...q.request})).status,202);
  assert.equal((await f.action(q.id,'rework',{...q.request,instructions:'Different'})).status,409);
  assert.match((await (await f.action(q.id,'rework',{...q.request,attempt_id:crypto.randomUUID()})).json()).error.message,/already queued/);
  const board=await (await f.request('GET','/board')).json();assert.equal(board.cards.find(c=>c.id===q.id).waiting_reason,'capacity');assert.equal(board.cards.find(c=>c.id===q.id).lane,'ready');
  assert.equal((await archive(f,q.id)).status,409);
  const occupant=(await f.get(busy)).attempts[0].id;f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json='{}' WHERE id=?").run(occupant);
  let target;f.env.CODEX_RUNTIME.repositoryReworkStatus=async(binding,input)=>{target=input.publication;return {ok:true};};
  await reconcileNativeTasks(f.env);await reconcileNativeTasks(f.env);detail=await f.get(q.id);
  assert.deepEqual(target,q.target);assert.equal(detail.attempts.length,2);assert.equal(detail.attempts[0].id,q.request.attempt_id);assert.equal(detail.attempts[0].rework_reason,'resolve_conflicts');
  assert.equal(detail.rework_requests[0].state,'dispatched');assert.equal(detail.history.filter(h=>h.kind==='rework_queued').length,1);assert.equal(detail.history.filter(h=>h.kind==='rework_dispatched').length,1);
  assert.deepEqual(detail.attempts[1].result.repository.publication.receipt,q.target);
  assert.equal(f.env.DISPATCH_QUEUE.sent.filter(m=>m.taskId===q.request.attempt_id).length,1);
});
test('durable queued rework survives reopening the database and competing scheduler claims',async t=>{
  const root=mkdtempSync(join(tmpdir(),'metis-rework-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const databasePath=join(root,'tasks.db'),f=fixture(t,{databasePath}),q=await submittedReworkTask(f);
  f.env.NATIVE_CODEX_CAPACITY=1;const busy=await f.create();await f.action(busy,'ready');await f.action(busy,'start',{attempt_id:crypto.randomUUID()});
  await f.action(q.id,'rework',q.request);f.sql.close();
  const a=fixture(t,{databasePath,restored:true}),b=fixture(t,{databasePath,restored:true});
  a.sql.prepare("UPDATE standalone_tasks SET state='completed' WHERE id IN (SELECT id FROM native_task_attempts WHERE task_id=?)").run(busy);
  // Both schedulers read the pending request and probe it before either claims.
  let probes=0,release;const barrier=new Promise(resolve=>{release=resolve;});
  for(const f of [a,b]) {f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:true,canRework:true});f.env.CODEX_RUNTIME.repositoryReworkStatus=async()=>{if(++probes===2)release();await barrier;return {ok:true};};}
  await Promise.all([reconcileNativeTasks(a.env),reconcileNativeTasks(b.env)]);
  const detail=await a.get(q.id);assert.equal(probes,2);assert.equal(detail.attempts.length,2);assert.equal(detail.rework_requests[0].state,'dispatched');
  assert.equal(a.env.DISPATCH_QUEUE.sent.length+b.env.DISPATCH_QUEUE.sent.length,1);
});
test('queued rework respects ordinary Ready priority, dependencies, runner retirement and UUID reservation',async t=>{
  const f=fixture(t),first=await f.create('Higher priority'),q=await submittedReworkTask(f),dep=await f.create('Dependency');
  await f.action(first,'ready');
  f.sql.prepare('INSERT INTO native_task_dependencies(task_id,dependency_id) VALUES (?,?)').run(q.id,dep);
  await f.action(q.id,'rework',q.request);assert.equal((await f.get(first)).task.state,'queued');assert.equal((await f.get(q.id)).task.waiting_reason,'dependencies');
  // A queued UUID cannot be stolen by manual or forced execution on another task.
  f.env.NATIVE_CODEX_CAPACITY=2;
  await f.action(dep,'ready');assert.equal((await f.action(dep,'start',{attempt_id:q.request.attempt_id})).status,409);assert.equal((await f.action(dep,'start',{attempt_id:crypto.randomUUID()})).status,202);
  const dependency=(await f.get(dep)).attempts[0].id;
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json='{}' WHERE id IN (?,?)").run(dependency,(await f.get(first)).attempts[0].id);
  f.sql.prepare("UPDATE standalone_tasks SET result_json=json_remove(result_json,'$.containerStopped') WHERE id=?").run(q.attempt_id);
  await reconcileNativeTasks(f.env);assert.equal((await f.get(q.id)).task.waiting_reason,'runner_retirement');
  f.sql.prepare("UPDATE standalone_tasks SET result_json=json_set(result_json,'$.runnerRetired',json('true')) WHERE id=?").run(q.attempt_id);
  await reconcileNativeTasks(f.env);assert.equal((await f.get(q.id)).attempts.length,2);
});
test('rework rejects archived, stale, incompatible and terminal requests with specific recovery messages',async t=>{
  const f=fixture(t),q=await submittedReworkTask(f),version=(await f.get(q.id)).task.version;
  assert.match((await (await f.request('POST',`/${q.id}/rework`,{version:version-1,...q.request})).json()).error.message,/refresh/);
  assert.equal((await f.action(q.id,'rework',{...q.request,reason:'invalid'})).status,400);
  await archive(f,q.id);assert.match((await (await f.action(q.id,'rework',q.request)).json()).error.message,/archived/);await restore(f,q.id);
  for(const state of ['closed','integrated']) {
    f.sql.prepare("UPDATE standalone_tasks SET result_json=json_set(result_json,'$.repository.publication.observation.review.state',?) WHERE id=?").run(state,q.attempt_id);
    assert.match((await (await f.action(q.id,'rework',q.request)).json()).error.message,/closed or merged/);
  }
});
test('dispatch revalidates provider review and keeps a distinct actionable blocker without executing',async t=>{
  for(const blocker of ['Review is closed. Ask the owner to reopen it, then Unblock.','Review is merged and cannot be reworked.','Review head or target changed. Reconcile before Unblock.']) {
    const f=fixture(t),q=await submittedReworkTask(f);
    f.env.CODEX_RUNTIME.repositoryReworkStatus=async()=>({ok:false,blocker});
    assert.equal((await f.action(q.id,'rework',q.request)).status,202);
    const detail=await f.get(q.id);assert.equal(detail.task.state,'blocked');assert.equal(detail.task.blocker.reason,blocker);assert.equal(detail.attempts.length,1);
    assert.equal(detail.rework_requests[0].state,'queued');
  }
});
test('authorized MCP queues under saturation and UI API reads the same durable request',async t=>{
  const f=fixture(t),q=await submittedReworkTask(f),busy=await f.create();await f.action(busy,'ready');await f.action(busy,'start',{attempt_id:crypto.randomUUID()});
  const args={task_id:q.id,version:(await f.get(q.id)).task.version,request_id:q.request.attempt_id,reason:q.request.reason,instructions:q.request.instructions};
  const call=email=>chatgptMcp(email,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'rework_submitted_change',arguments:args}},f.env);
  assert.equal((await call('outsider@example.com')).status,401);
  const result=await (await call('tester@from-trees.com')).json();assert.equal(result.result.structuredContent.attempt_id,q.request.attempt_id);
  assert.equal((await f.get(q.id)).task.waiting_reason,'capacity');
  const replay=await (await call('tester@from-trees.com')).json();assert.equal(replay.result.structuredContent.attempt_id,q.request.attempt_id);
});

test('concurrent duplicate requests admit one durable intent and conflicting requests cannot replace it',async t=>{
  const f=fixture(t),q=await submittedReworkTask(f),busy=await f.create();await f.action(busy,'ready');await f.action(busy,'start',{attempt_id:crypto.randomUUID()});
  const body={version:(await f.get(q.id)).task.version,...q.request};
  const send=payload=>f.request('POST',`/${q.id}/rework`,payload);
  const duplicates=await Promise.all([send(body),send(body)]);assert.deepEqual(duplicates.map(r=>r.status),[202,202]);
  assert.equal((await f.get(q.id)).rework_requests.length,1);
  assert.equal((await send({...body,attempt_id:crypto.randomUUID()})).status,409);
  const detail=await (await chatgptMcp('tester@from-trees.com',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_task',arguments:{task_id:q.id}}},f.env)).json();
  assert.equal(detail.result.structuredContent.rework_requests[0].instructions,q.request.instructions);
  assert.equal(detail.result.structuredContent.task.waitingReason,'capacity');
});
test('dispatch rechecks archive and target state after the provider probe and cannot claim stale eligibility',async t=>{
  for(const mutation of ["UPDATE native_tasks SET archived_at=unixepoch() WHERE id=?", "UPDATE standalone_tasks SET state='blocked' WHERE id=(SELECT target_attempt_id FROM native_rework_requests WHERE task_id=?)"]) {
    const f=fixture(t),q=await submittedReworkTask(f);
    f.env.CODEX_RUNTIME.repositoryReworkStatus=async()=>{f.sql.prepare(mutation).run(q.id);return {ok:true};};
    assert.equal((await f.action(q.id,'rework',q.request)).status,202);
    assert.equal((await f.get(q.id)).attempts.length,1);assert.equal((await f.get(q.id)).rework_requests[0].state,'queued');
    assert.equal(f.env.DISPATCH_QUEUE.sent.filter(m=>m.taskId===q.request.attempt_id).length,0);
  }
});
test('queued rework retains request idempotency while explicit Unblock revises its execution brief',async t=>{
  const f=fixture(t),q=await submittedReworkTask(f);
  f.env.CODEX_RUNTIME.repositoryReworkStatus=async()=>({ok:false,blocker:'Review is closed. Reopen it, then Unblock.'});
  await f.action(q.id,'rework',q.request);assert.equal((await f.get(q.id)).task.state,'blocked');
  assert.equal((await f.action(q.id,'unblock',{request_id:crypto.randomUUID(),instructions:'Use this revised execution brief.'})).status,200);
  assert.equal((await f.action(q.id,'rework',q.request)).status,202);
  f.env.CODEX_RUNTIME.repositoryReworkStatus=async()=>({ok:true});await reconcileNativeTasks(f.env);
  const detail=await f.get(q.id);assert.equal(detail.rework_requests[0].instructions,q.request.instructions);
  assert.equal(f.sql.prepare('SELECT instructions FROM standalone_tasks WHERE id=?').get(q.request.attempt_id).instructions,'Use this revised execution brief.');
  assert.deepEqual(JSON.parse(detail.attempts[0].rework_target_json),q.target);
});

test('a completed execution awaiting credential return cannot be run again',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'credential_return_unconfirmed',
    result:{containerStopped:true,credentialCheckin:'unconfirmed'}});
  const attempt_id=crypto.randomUUID();
  assert.equal((await f.action(id,'start',{attempt_id})).status,202);
  await worker.queue({messages:[{body:f.env.DISPATCH_QUEUE.sent[0],attempts:1,ack(){},retry(){assert.fail();}}]},f.env);
  assert.equal((await f.action(id,'start',{attempt_id:crypto.randomUUID()})).status,409);
  f.env.REPOSITORY_EXECUTION={async create(){assert.fail('must not create a replacement workflow');}};
  assert.equal((await f.action(id,'unblock')).status,200);
  assert.equal((await f.action(id,'force-run',{attempt_id:crypto.randomUUID(),confirmed:true})).status,409);
  await reconcileNativeTasks(f.env);
  assert.equal((await f.get(id)).attempts.length,1);
});
test('repository capabilities fail closed before admission and configured bindings reach the cloud runtime',async t=>{
  const f=fixture(t),id=await f.create();f.sql.prepare('UPDATE native_tasks SET data_json=? WHERE id=?').run(JSON.stringify({repositoryBinding:'example',reviewDescription:'Review body'}),id);await f.action(id,'ready');
  assert.equal((await f.action(id,'start',{attempt_id:crypto.randomUUID()})).status,503);assert.equal(f.env.DISPATCH_QUEUE.sent.length,0);
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:true,canRework:true});
  const run=crypto.randomUUID();assert.equal((await f.action(id,'start',{attempt_id:run})).status,202);
  let received;f.env.CODEX_RUNTIME.execute=async task=>{received=task;return {state:'completed',result:{operation:'codex_exec',taskId:task.taskId,billingMode:'included_subscription',exitCode:0,turnCompleted:true,threadId:'thread',commandCount:1,containerStopped:true,repository:{binding:'example',executionId:run,canRework:true,publication:{state:'published',receipt:{review:{id:'1',url:'https://github.com/example/project/pull/1'}}}}}};};
  await worker.queue({messages:[{body:f.env.DISPATCH_QUEUE.sent[0],attempts:1,ack(){},retry(){assert.fail();}}]},f.env);assert.equal(received.repositoryBinding,'example');assert.equal(received.logicalTaskId,id);
  const revised=crypto.randomUUID();assert.equal((await f.action(id,'rework',{attempt_id:revised,reason:'resolve_conflicts',instructions:'Resolve the conflicts and rerun tests.'})).status,202);
  const saved=f.sql.prepare('SELECT a.rework_reason,s.instructions FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id WHERE a.id=?').get(revised);assert.equal(saved.rework_reason,'resolve_conflicts');assert.match(saved.instructions,/Original|Write and execute code/);assert.match(saved.instructions,/Resolve the conflicts/);
});
test('publication retry queues a distinct job while preserving the completed execution receipt',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');const run=crypto.randomUUID();await f.action(id,'start',{attempt_id:run});
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run(JSON.stringify({taskId:run,threadId:'original-thread',exitCode:0,containerStopped:true,repository:{binding:'example',publication:{state:'blocked',reason:'provider_transport_unknown'}}}),run);
  f.env.CODEX_RUNTIME.execute=async task=>({state:'completed',result:{taskId:task.executionId,containerStopped:true,repository:{binding:'example',publication:{state:'published',receipt:{review:{id:'1',url:'https://github.com/example/project/pull/1'}}}}}});
  const job=crypto.randomUUID();assert.equal((await f.action(id,'publish',{attempt_id:run,publication_id:job})).status,202);assert.equal((await f.action(id,'publish',{attempt_id:run,publication_id:crypto.randomUUID()})).status,409);
  await worker.queue({messages:[{body:{type:'native_repository_publish',taskId:job},attempts:1,ack(){},retry(){assert.fail();}}]},f.env);
  const saved=JSON.parse(f.sql.prepare('SELECT result_json FROM standalone_tasks WHERE id=?').get(run).result_json);assert.equal(saved.threadId,'original-thread');assert.equal(saved.repository.publication.state,'published');
});

test('interrupted execution identity and safe progress survive Queue processing, D1 and the task API without completion',async t=>{
  const f=fixture(t),id=await f.create('Interrupted work');await f.action(id,'ready');
  const progress={threadId:'33333333-3333-4333-8333-333333333333',commandCount:1,executionProgress:{elapsedMs:600000,idleMs:100000,lastEvent:'item.started:command_execution',commandsTruncated:0,commands:[{hint:'pnpm_test',status:'running',startedMs:500000,elapsedMs:100000}],lastCommand:{hint:'pnpm_test',status:'running',elapsedMs:100000}},containerStopped:true,containerStopForced:false};
  let runs=0;f.env.CODEX_RUNTIME.execute=async()=>{runs++;return {state:'blocked',reason:'execution_timeout',result:progress};};
  const attempt=crypto.randomUUID();await f.action(id,'start',{attempt_id:attempt});let acked=false;
  await worker.queue({messages:[{body:f.env.DISPATCH_QUEUE.sent[0],attempts:1,ack(){acked=true;},retry(){assert.fail('Do not replay interrupted Codex');}}]},f.env);
  assert.equal(runs,1);assert.equal(acked,true);
  const record=await f.get(id);assert.equal(record.task.state,'blocked');assert.equal(record.attempts[0].thread_id,progress.threadId);assert.deepEqual(record.attempts[0].result,progress);assert.equal(record.attempts[0].error,'Cloud runtime: execution_timeout');
  const stored=f.sql.prepare('SELECT state,result_json FROM standalone_tasks WHERE id=?').get(attempt);assert.equal(stored.state,'blocked');assert.deepEqual(JSON.parse(stored.result_json),progress);
});

test('authenticated task API exposes isolated progress while running, preserves staleness evidence, and never fabricates completion',async t=>{
 const f=fixture(t),id=await f.create('Live'),other=await f.create('Other');await f.action(id,'ready');const attempt=crypto.randomUUID();await f.action(id,'start',{attempt_id:attempt});f.sql.prepare("UPDATE standalone_tasks SET state='running' WHERE id=?").run(attempt);
 const progress={threadId:'11111111-1111-4111-8111-111111111111',commandCount:1,private:'do not expose',executionProgress:{elapsedMs:5000,idleMs:1000,lastEvent:'item.completed:command_execution',commands:[{hint:'pnpm_test',status:'running',elapsedMs:4000,startedMs:1000,outputTail:'<script>test failure</script>'}],commandsTruncated:0,lastCommand:null}};
 f.sql.prepare('INSERT INTO repository_records(key,value,updated_at) VALUES(?,?,?)').run('progress:'+attempt,JSON.stringify(progress),100);
 const insert=f.sql.prepare('INSERT INTO repository_records(key,value,updated_at) VALUES(?,?,?)');
 insert.run('execution:'+attempt,JSON.stringify({slice:0,state:'running',private:'do not expose'}),90);
 insert.run('checkpoint:'+attempt+':0',JSON.stringify({executionSlice:0,status:'started',startedAtMs:101000,private:'do not expose'}),101);
 let d=await f.get(id);assert.equal(d.attempts[0].state,'running');assert.equal(d.attempts[0].result,null);assert.equal(d.attempts[0].thread_id,progress.threadId);assert.equal(d.attempts[0].observed_progress.updated_at,100);assert.equal(d.attempts[0].observed_progress.running,true);assert.equal(d.attempts[0].observed_progress.private,undefined);assert.equal((await f.get(other)).attempts.length,0);assert.equal((await f.request('GET','/'+id,null,'outsider@example.com')).status,403);
 assert.deepEqual(d.attempts[0].execution_record,{executionSlice:0,state:'running',updatedAt:90});
 assert.deepEqual(d.attempts[0].checkpoint,{executionSlice:0,status:'started',startedAtMs:101000,endedAtMs:null});
 f.sql.prepare("UPDATE standalone_tasks SET state='blocked' WHERE id=?").run(attempt);d=await f.get(id);assert.equal(d.attempts[0].observed_progress.running,false);assert.equal(d.attempts[0].state,'blocked');
 f.sql.prepare('UPDATE repository_records SET value=? WHERE key=?').run('invalid','progress:'+attempt);assert.equal((await f.get(id)).attempts[0].observed_progress,null);
});


test('native Artifacts assignments pin the trusted source rather than accepting task data or re-resolving at dispatch',async t=>{
  const f=fixture(t),id=crypto.randomUUID(),attempt=crypto.randomUUID();
  const authority={source:{adapter:'artifacts',repository:'example/authority',ref:'main'},
    remote:'https://'+'f'.repeat(32)+'.artifacts.cloudflare.net/git/example/authority.git'};
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:true,repositoryAuthority:authority});
  assert.equal((await f.request('POST','',{id,title:'Pinned attempt',instructions:'Inspect this repository',
    data:{repositoryBinding:'fixture',repositoryAuthority:{remote:'https://untrusted.example/'}}})).status,201);
  assert.equal((await f.action(id,'ready')).status,200);
  assert.equal((await f.action(id,'start',{attempt_id:attempt})).status,202);
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>assert.fail('Queue dispatch must use the admitted authority');
  const execute=f.env.CODEX_RUNTIME.execute;
  f.env.CODEX_RUNTIME.execute=task=>{
    assert.deepEqual(task.repositoryAuthority,authority);
    assert.equal(task.repositoryBinding,'fixture');
    return execute(task);
  };
  await worker.queue({messages:[{body:f.env.DISPATCH_QUEUE.sent[0],attempts:1,ack(){},retry(){assert.fail('unexpected retry');}}]},f.env);
  const detail=await f.get(id);
  assert.equal(detail.task.state,'completed');
  assert.equal(detail.attempts[0].repository_authority_json,undefined);
});


test('binding filter is applied before the priority page limit and includes standalone tasks',async t=>{
  const f=fixture(t);
  const old=crypto.randomUUID();
  f.sql.prepare("INSERT INTO native_tasks(id,title,instructions,data_json,created_by,created_at) VALUES (?,'Older binding','Run',?,'tester@from-trees.com',1)")
    .run(old,JSON.stringify({repositoryBinding:'retired-alias'}));
  for(let i=0;i<201;i++)await f.create('Standalone '+i);
  const list=async filter=>(await (await nativeTasksForIdentity('tester@from-trees.com','GET','/api/tasks',null,f.env,filter)).json());
  assert.deepEqual((await list(null)).bindings,['retired-alias']);
  assert.equal((await list(null)).tasks.some(task=>task.id===old),true);
  assert.deepEqual((await list('retired-alias')).tasks.map(task=>task.id),[old]);
  assert.equal((await list('-')).tasks.length,200);
  assert.equal((await nativeTasksForIdentity('tester@from-trees.com','GET','/api/tasks',null,f.env,'bad/binding')).status,400);
});

test('the scheduled Worker drains native outboxes and discards old GitHub queue messages',async t=>{
  const f=fixture(t);
  for(const url of ['/webhooks/github','/callbacks/codex']){
    assert.equal((await worker.fetch(new Request('https://metis.example'+url,{method:'POST'}),f.env)).status,404);
  }
  let acknowledgements=0;
  await worker.queue({messages:['intake','dispatch','revision'].map(type=>({
    body:{type,taskId:'old-issue'},ack(){acknowledgements++;},retry(){assert.fail('retired intake should not retry');},
  }))},{});
  assert.equal(acknowledgements,3);
  const id=await f.create();
  await f.action(id,'ready');
  const run=crypto.randomUUID();
  await f.action(id,'start',{attempt_id:run});
  f.env.DISPATCH_QUEUE.sent.length=0;
  f.sql.prepare('UPDATE native_task_attempts SET sent_at=NULL WHERE id=?').run(run);
  await worker.scheduled(null,f.env);
  assert.deepEqual(f.env.DISPATCH_QUEUE.sent,[{type:'native_codex',taskId:run}]);
});


test('Operations hides landed reviews while continuing to observe their deployment',async t=>{
  const f=fixture(t);
  const ready=await f.create('Ready');
  await f.action(ready,'ready');
  await f.create('Draft');
  const writeTask=async(title,state,publication)=>{
    const task=await f.create(title),attempt=crypto.randomUUID();
    f.sql.prepare("UPDATE native_tasks SET data_json=? WHERE id=?").run(JSON.stringify({repositoryBinding:'example'}),task);
    f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,result_json) VALUES (?,'Run',?,'codex',?)").run(attempt,state,JSON.stringify({repository:{binding:'example',publication}}));
    f.sql.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by,sent_at) VALUES (?,?,'tester@from-trees.com',unixepoch())").run(attempt,task);
    return attempt;
  };
  await writeTask('Queued','queued');
  await writeTask('Blocked','blocked');
  await writeTask('Unpublished','completed',{state:'no_changes'});
  await writeTask('Publication blocked','completed',{state:'blocked'});
  const receipt={review:{id:'21',revision:'head',url:'https://github.com/example/project/pull/21'}};
  const observed={
    review:{state:'integrated'},
    integration:{state:'integrated',revision:'landed'},
    deployment:{state:'succeeded',revision:'landed'},
  };
  const pending=await writeTask('Awaiting deployment','completed',{state:'published',receipt,
    observation:{...observed,deployment:{state:'succeeded',revision:'unrelated'}}});
  await writeTask('Already deployed','completed',{state:'published',receipt,observation:observed});
  const read=async()=>(await (await f.request('GET','/board')).json()).cards;
  assert.equal((await f.request('GET','/board',null,'outsider@example.com')).status,403);
  assert.deepEqual(Object.fromEntries((await read()).map(row=>[row.title,row.lane])),{
    'Draft':'draft','Blocked':'attention','Publication blocked':'attention','Queued':'implementing','Ready':'ready',
  });
  await worker.scheduled(null,f.env);
  await worker.scheduled(null,f.env);
  const jobs=f.sql.prepare("SELECT id,attempt_id,mode FROM repository_publication_jobs").all();
  assert.equal(jobs.length,1);
  assert.equal(jobs[0].attempt_id,pending);
  f.env.CODEX_RUNTIME.execute=async task=>{
    assert.equal(task.repositoryOperation,'observe');
    return {state:'completed',result:{taskId:pending,containerStopped:true,repository:{binding:'example',publication:{state:'published',receipt,observation:observed}}}};
  };
  await worker.queue({messages:[{body:{type:'native_repository_publish',taskId:jobs[0].id},attempts:1,
    ack(){},retry(){assert.fail('observation retried');}}]},f.env);
  assert.equal((await read()).some(row=>row.title==='Awaiting deployment'),false);
  assert.equal((await f.request('GET','')).status,200);
});

test('ChatGPT MCP exposes the operator workflows and keeps Ready separate from execution',async t=>{
  const f=fixture(t);
  const rpc=(method,params,email='tester@from-trees.com')=>chatgptMcp(email,{jsonrpc:'2.0',id:4,method,params},f.env);
  const call=async(name,args)=>(await rpc('tools/call',{name,arguments:args})).json();
  assert.equal((await rpc('tools/list',null,'outside@example.com')).status,401);
  assert.equal((await worker.fetch(new Request('https://metis.test/v1/chatgpt/mcp',{method:'POST'}),f.env)).status,404);
  assert.equal((await (await rpc('initialize',{protocolVersion:'2025-06-18'})).json()).result.protocolVersion,'2025-06-18');
  assert.equal((await (await rpc('server/discover')).json()).result.supportedVersions[0],'2026-07-28');
  const {result:{tools}}=await (await rpc('tools/list')).json();
  for(const name of ['unblock_task','recover_review_evidence','retry_review_publication','reconcile_review_publication','archive_task','restore_task','move_task'])
    assert.ok(tools.some(tool=>tool.name===name));
  assert.equal(tools.find(tool=>tool.name==='get_execution_attempt').annotations.readOnlyHint,true);
  assert.equal(tools.find(tool=>tool.name==='start_task_execution').annotations.destructiveHint,true);
  assert.equal((await call('get_status')).result.structuredContent.status,'operational');
  assert.equal((await call('create_task',{title:'Missing fields'})).error.code,-32602);
  assert.equal((await call('merge_pull_request',{})).error.code,-32601);
  const args={request_id:crypto.randomUUID(),title:'Chat capture',instructions:'Keep this Ready for later.',initial_state:'ready'};
  const {id,number,phase,version,url}=(await call('create_task',args)).result.structuredContent;
  assert.equal(phase,'ready');
  assert.equal(url,'https://metis.from-trees.com/tasks/'+id);
  assert.deepEqual((await call('create_task',args)).result.structuredContent,{id,number,phase,version,url});
  assert.equal((await call('create_task',{...args,instructions:'Conflict'})).result.isError,true);
  assert.equal((await f.get(id)).attempts.length,0);
  assert.equal(f.env.DISPATCH_QUEUE.sent.length,0);
  assert.equal((await call('list_tasks',{repository_binding:'-'})).result.structuredContent.tasks[0].id,id);
  assert.equal((await call('get_operations_board')).result.structuredContent.lanes.ready[0].id,id);
  assert.equal((await call('get_task',{task_id:id})).result.structuredContent.task.instructions,args.instructions);

  const start={task_id:id,version,request_id:crypto.randomUUID()};
  const result=(await call('start_task_execution',start)).result.structuredContent;
  assert.equal(result.attempt_id,start.request_id);
  assert.equal((await call('start_task_execution',start)).result.structuredContent.attempt_id,start.request_id);
  assert.equal(f.env.DISPATCH_QUEUE.sent.length,1);
  assert.equal((await call('get_execution_attempt',{task_id:id,attempt_id:start.request_id})).result.structuredContent.state,'queued');
  assert.equal((await call('cancel_unexecuted_task',{task_id:id,version:version+1})).result.isError,true);

  const draft=(await call('create_task',{...args,request_id:crypto.randomUUID(),initial_state:'draft'})).result.structuredContent;
  const target={task_id:draft.id,version:draft.version};
  assert.equal((await call('edit_task_draft',{...target,title:'Revised',instructions:'New brief.',data:{}})).result.isError,undefined);
  assert.equal((await call('set_task_dependencies',{...target,version:target.version+1,dependencies:[id]})).result.isError,undefined);
  assert.equal((await call('mark_task_ready',{...target,version:target.version+2})).result.isError,undefined);
  assert.equal((await call('cancel_unexecuted_task',{...target,version:target.version+3})).result.isError,undefined);
  assert.equal((await f.get(draft.id)).task.state,'cancelled');
  const run={task_id:id,version:version+1,attempt_id:start.request_id,request_id:crypto.randomUUID()};
  assert.equal((await call('retry_review_publication',run)).result.isError,true);
  assert.equal((await call('refresh_review_status',run)).result.isError,true);
  assert.equal((await call('rework_submitted_change',{task_id:id,version:version+1,request_id:crypto.randomUUID(),reason:'fix_issues',instructions:'Revise the change.'})).result.isError,true);

  const setPublication=publication=>f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?")
    .run(JSON.stringify({containerStopped:true,repository:{canRework:true,publication}}),start.request_id);
  setPublication({state:'blocked',retryable:true});
  assert.equal((await call('retry_review_publication',run)).result.structuredContent.publication_id,run.request_id);
  f.sql.prepare("UPDATE repository_publication_jobs SET state='completed' WHERE id=?").run(run.request_id);
  setPublication({state:'published',receipt:{review:{id:'1',url:'https://example.test/review/1'}}});
  const refresh={...run,request_id:crypto.randomUUID()};
  assert.equal((await call('refresh_review_status',refresh)).result.structuredContent.publication_id,refresh.request_id);
  f.sql.prepare("UPDATE repository_publication_jobs SET state='completed' WHERE id=?").run(refresh.request_id);
  const rework={task_id:id,version:version+1,request_id:crypto.randomUUID(),reason:'fix_issues',instructions:'Revise the change.'};
  assert.equal((await call('rework_submitted_change',rework)).result.structuredContent.attempt_id,rework.request_id);

  f.env.CODEX_RUNTIME.repositoryCatalog=async()=>({credentials:[],repositories:[{binding:'repo',repository:'owner/repo',ref:'main',configured:true}]});
  const repo={repository:'owner/repo',credentialBinding:'github-app',ref:'main'};
  assert.deepEqual((await call('list_task_repositories')).result.structuredContent.repositories,[{binding:'repo',repository:'owner/repo',ref:'main'}]);
  assert.equal((await call('list_repository_registrations')).result.structuredContent.canManage,false);
  assert.equal((await call('discover_repository_tracking',repo)).result.isError,true);
  assert.equal((await call('save_repository_registration',{...repo,binding:'repo',executionTimeoutMs:120000,version:0})).result.isError,true);
  f.env.REPOSITORY_ADMIN_EMAILS='tester@from-trees.com';
  f.env.CODEX_RUNTIME.discoverRepositoryTrackingOptions=async settings=>({ok:true,repository:settings.repository});
  f.env.CODEX_RUNTIME.validateRepositoryRegistration=async()=>({ok:true});
  assert.equal((await call('discover_repository_tracking',repo)).result.structuredContent.repository,'owner/repo');
  assert.equal((await call('save_repository_registration',{...repo,binding:'repo',executionTimeoutMs:120000,version:0})).result.structuredContent.binding,'repo');
});


test('queue hands repository attempts to one durable Workflow and continues on the same attempt',async t=>{
  const {runRepositoryExecution}=await import('../src/repository-execution-workflow.mjs');
  const f=fixture(t),id=crypto.randomUUID(),attempt=crypto.randomUUID();
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:true});
  const created=new Map();
  f.env.REPOSITORY_EXECUTION={
    async create(input){
      if(created.has(input.id))throw Error('duplicate');
      created.set(input.id,input.params);
    },
    async get(id){return {status:async()=>({status:created.has(id)?'running':'unknown'})};},
  };
  assert.equal((await f.request('POST','',{id,title:'Long repository task',instructions:'Make a change',data:{repositoryBinding:'example'}})).status,201);
  await f.action(id,'ready');
  assert.equal((await f.action(id,'start',{attempt_id:attempt})).status,202);
  const slices=[];
  f.env.CODEX_RUNTIME.execute=async task=>{
    assert.equal(task.taskId,attempt);
    slices.push(task.executionSlice);
    if(task.executionSlice===0)return {state:'continuing',reason:'execution_timeout',
      result:{containerStopped:true,credentialCheckin:'confirmed'}};
    return {state:'failed',reason:'execution_timeout',result:{containerStopped:true}};
  };
  const delivery={body:f.env.DISPATCH_QUEUE.sent[0],attempts:1,ack(){},retry(){assert.fail('workflow handoff failed');}};
  await worker.queue({messages:[delivery,delivery]},f.env);
  assert.deepEqual([...created],[[attempt,{id:attempt}]]);
  assert.deepEqual(slices,[]);
  assert.equal((await f.get(id)).task.state,'queued');
  const results=new Map();
  const step={async do(name,options,callback){
    if(!results.has(name))results.set(name,await callback());
    return results.get(name);
  }};
  await runRepositoryExecution(f.env,attempt,step);
  await runRepositoryExecution(f.env,attempt,step);
  assert.deepEqual(slices,[0,1]);
  const record=await f.get(id);
  assert.equal(record.task.state,'failed');
  assert.equal(record.attempts.length,1);
  assert.equal(record.attempts[0].error,'Cloud runtime: execution_timeout');
  await f.action(id,'unblock');
  assert.equal((await f.action(id,'start',{attempt_id:crypto.randomUUID()})).status,202);
});

const deliver=async(f,id)=>(await worker.queue({messages:[{body:{type:'native_codex',taskId:id},attempts:1,ack(){},retry(){assert.fail('unexpected transport retry');}}]},f.env));
test('durable reconciliation automatically admits Ready creation and transition; capacity is only a wait',async t=>{
  const f=fixture(t),first=await f.create('Transition');await f.action(first,'ready');
  const second=crypto.randomUUID();
  assert.equal((await nativeTasksForIdentity('tester@from-trees.com','POST','/api/tasks',{id:second,title:'Created Ready',instructions:'Execute approved work',data:{}},f.env,null,{initialPhase:'ready'})).status,201);
  await reconcileNativeTasks(f.env);
  assert.equal((await f.get(first)).task.state,'queued');
  assert.equal((await f.get(second)).task.state,'ready');
  assert.equal((await f.get(second)).task.waiting_reason,'capacity');
  const attempt=(await f.get(first)).attempts[0].id;
  await deliver(f,attempt);await worker.scheduled(null,{...f.env});
  assert.equal((await f.get(second)).task.state,'queued');
  await reconcileNativeTasks(f.env);await deliver(f,attempt);
  assert.equal((await f.get(first)).attempts.length,1);
  assert.equal((await f.get(second)).attempts.length,1);
});
test('downstream work waits for latest review integration and exact deployment, then automatically releases',async t=>{
  const f=fixture(t),a=await f.create('Dependency'),b=await f.create('Downstream');
  await f.action(b,'dependencies',{dependencies:[a]});await f.action(b,'ready');await f.action(a,'ready');
  await reconcileNativeTasks(f.env);const run=(await f.get(a)).attempts[0].id;
  const repository={publication:{state:'published',receipt:{review:{id:'review'}},observation:{review:{state:'integrated'},integration:{state:'integrated',revision:'merge-sha'},deployment:{state:'succeeded',revision:'old-sha'}}}};
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run(JSON.stringify({repository}),run);
  await reconcileNativeTasks(f.env);assert.equal((await f.get(b)).task.waiting_reason,'dependencies');
  repository.publication.observation.deployment.revision='merge-sha';
  f.sql.prepare('UPDATE standalone_tasks SET result_json=? WHERE id=?').run(JSON.stringify({repository}),run);
  await reconcileNativeTasks(f.env);assert.equal((await f.get(b)).task.state,'queued');
});
test('a repository-bound dependency cannot release work without its repository lifecycle evidence',async t=>{
  const f=fixture(t),parent=await f.create('Repository work'),child=await f.create('Downstream');
  f.sql.prepare('UPDATE native_tasks SET data_json=? WHERE id=?').run(JSON.stringify({repositoryBinding:'example'}),parent);
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:true});
  await f.action(child,'dependencies',{dependencies:[parent]});
  await f.action(child,'ready');await f.action(parent,'ready');await reconcileNativeTasks(f.env);
  const run=(await f.get(parent)).attempts[0].id;
  // Even a completed execution with an incomplete legacy/provider receipt
  // cannot substitute for exact review/merge/deployment evidence.
  await deliver(f,run);await reconcileNativeTasks({...f.env});
  assert.equal((await f.get(parent)).task.state,'completed');
  assert.equal((await f.get(child)).task.state,'ready');
  assert.equal((await f.get(child)).task.waiting_reason,'dependencies');
  assert.equal((await f.get(child)).attempts.length,0);
});
test('unknown runners do not starve later retirement checks across reconciliation restarts',async t=>{
  const f=fixture(t),runs=[];
  for(let index=0;index<17;index++){
    const task=await f.create(),run=crypto.randomUUID();runs.push(run);
    f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,error) VALUES (?,'Work','blocked','codex','Unknown outcome')").run(run);
    f.sql.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES (?,?,'tester@from-trees.com')").run(run,task);
  }
  const checked=new Set();
  f.env.CODEX_RUNTIME.reconcileStoppedRunner=async id=>{checked.add(id);return null;};
  await reconcileNativeRunnerStops(f.env);
  assert.equal(checked.size,16);
  const remaining=runs.find(id=>!checked.has(id));
  f.env.CODEX_RUNTIME.reconcileStoppedRunner=async id=>{checked.add(id);return id===remaining?{retrySafe:false}:null;};
  await reconcileNativeRunnerStops({...f.env});
  assert.equal(checked.size,17);
  const attempt=f.sql.prepare('SELECT state,result_json FROM standalone_tasks WHERE id=?').get(remaining);
  assert.equal(attempt.state,'blocked');
  assert.equal(JSON.parse(attempt.result_json).runnerRetired,true);
});
for(const deadline of [false,true])test((deadline?'Timed out':'Exited')+' repository runs wait for both credential expiries and get one fresh attempt',async t=>{
  const {executeStandaloneCodex}=await import('../src/standalone-codex.mjs');
  const {leaseRetryBoundary}=await import('../src/native-recovery.mjs');
  const f=fixture(t),id=await f.create();
  await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const first=(await f.get(id)).attempts[0].id, lease=Date.now()+120000;
  const evidence={leaseExpiresAtMs:lease,capabilityExpiresAtMs:lease+15000,artifactsGrant:'none'};
  const result={containerStopped:true,deadlineImplementationVerified:deadline,containerPoll:deadline?{exit:'deadline',accepted:true}:{exit:'process_exited'},credentialCheckin:'unconfirmed',credentialRecovery:evidence};
  const receipt={state:'blocked',reason:deadline?'container_result_timeout':'container_process_exited',result};
  const boundary=Math.floor(evidence.capabilityExpiresAtMs/1000)+1;
  assert.equal(leaseRetryBoundary(receipt),boundary);
  if(deadline)assert.equal(leaseRetryBoundary({...receipt,result:{...result,deadlineImplementationVerified:false}}),null);
  for(const patch of [{containerStopped:false},{credentialRecovery:undefined},{artifactsCredentialRevocation:'pending'},
    {containerPoll:{exit:'deadline'}},{credentialRecovery:{...evidence,capabilityExpiresAtMs:null}}]){
    assert.equal(leaseRetryBoundary({...receipt,result:{...result,...patch}}),null);
  }
  const requests=[];
  f.env.CODEX_RUNTIME.execute=async task=>{
    requests.push(task.taskId);
    if(deadline)f.sql.prepare('INSERT INTO repository_records(key,value) VALUES (?,?)').run('execution:'+task.taskId,JSON.stringify({state:'running',slice:0}));
    return receipt;
  };
  const task={repositoryBinding:'metis',logicalTaskId:id,executionSlice:0};
  await executeStandaloneCodex(f.env,first,1,task);
  let detail=await f.get(id);
  assert.equal(detail.task.state,'retry_wait');
  assert.equal(detail.attempts[0].retry_at,boundary);
  f.sql.prepare('UPDATE native_task_attempts SET retry_at=unixepoch()-1 WHERE id=?').run(first);
  await reconcileNativeTasks(f.env);
  assert.equal((await f.get(id)).attempts.length,1);
  // Move the fixture past both expiries without weakening the production gate.
  f.sql.prepare("UPDATE standalone_tasks SET result_json=json_set(result_json,'$.credentialRecovery.leaseExpiresAtMs',1,'$.credentialRecovery.capabilityExpiresAtMs',2) WHERE id=?").run(first);
  await reconcileNativeTasks(f.env);
  detail=await f.get(id);
  assert.equal(detail.attempts.length,2);
  const second=detail.attempts[0].id;
  assert.notEqual(second,first);
  await executeStandaloneCodex(f.env,second,1,task);
  detail=await f.get(id);
  assert.deepEqual(requests,[first,second]);
  assert.equal(detail.task.state,'blocked');
  assert.equal(detail.attempts[0].retry_at,null);
  assert.equal(detail.history.filter(event=>event.kind==='retry_scheduled').length,1);
  for(const attempt of detail.attempts)assert.equal(attempt.result.credentialCheckin,'unconfirmed');
});

test('a lost deadline receipt while publishing keeps the credential evidence and requires reconciliation',async t=>{
  const {executeStandaloneCodex}=await import('../src/standalone-codex.mjs');
  const f=fixture(t),id=await f.create();await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const run=(await f.get(id)).attempts[0].id;
  const credentialRecovery={leaseExpiresAtMs:Date.now()+5000,capabilityExpiresAtMs:Date.now()+7000,artifactsGrant:'none'};
  f.sql.prepare('INSERT INTO repository_records(key,value) VALUES (?,?)').run('execution:'+run,JSON.stringify({state:'completed',slice:0}));
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'container_result_timeout',result:{
    containerStopped:true,credentialCheckin:'unconfirmed',credentialRecovery,containerPoll:{exit:'deadline',accepted:true},
  }});
  await executeStandaloneCodex(f.env,run,1,{repositoryBinding:'metis',logicalTaskId:id,executionSlice:0});
  const detail=await f.get(id);
  assert.equal(detail.task.state,'blocked');
  assert.equal(detail.attempts[0].retry_at,null);
  assert.equal(detail.attempts[0].result.deadlineImplementationVerified,false);
  assert.deepEqual(detail.attempts[0].result.credentialRecovery,credentialRecovery);
});

test('safe transient receipt backs off durably and recovers with a new attempt; original evidence survives',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const first=(await f.get(id)).attempts[0].id,execute=f.env.CODEX_RUNTIME.execute;
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'credential_broker_unavailable',result:{containerStopped:true,credentialWait:{outcome:'credential_broker_unavailable',waitMs:3000}}});
  await deliver(f,first);let detail=await f.get(id);assert.equal(detail.task.state,'retry_wait');assert.ok(detail.attempts[0].retry_at);
  const card=(await (await f.request('GET','/board')).json()).cards.find(card=>card.id===id);
  assert.deepEqual(card.last_credential_wait,{phase:'credential_broker_unavailable',waitMs:3000});assert.ok(card.retry_at);
  await reconcileNativeTasks(f.env);assert.equal((await f.get(id)).attempts.length,1);
  f.sql.prepare('UPDATE native_task_attempts SET retry_at=unixepoch()-1 WHERE id=?').run(first);
  await worker.scheduled(null,{...f.env});detail=await f.get(id);assert.equal(detail.attempts.length,2);assert.equal(detail.attempts[0].retry_count,1);
  f.env.CODEX_RUNTIME.execute=execute;await deliver(f,detail.attempts[0].id);
  assert.equal((await f.get(id)).task.state,'completed');assert.equal((await f.get(id)).attempts[1].error,'Cloud runtime: credential_broker_unavailable');
  assert.equal((await f.get(id)).attempts[1].retry_at,null);
  f.sql.prepare('UPDATE native_task_attempts SET recovery_started_at=unixepoch()-86401 WHERE task_id=?').run(id);
  await worker.scheduled(null,{...f.env});
  assert.equal((await f.get(id)).history.filter(event=>event.kind==='retry_budget_exhausted').length,0);
});
test('credential wait receipt telemetry is retained once without credential contents',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');
  const run=crypto.randomUUID();await f.action(id,'start',{attempt_id:run});
  const original=f.env.CODEX_RUNTIME.execute;
  f.env.CODEX_RUNTIME.execute=async task=>({...await original(task),credentialWait:{startedAtMs:1000,endedAtMs:9000,auth:'must-not-persist'}});
  await executeNativeAttempt(f.env,run);
  await executeNativeAttempt(f.env,run);
  const rows=f.sql.prepare("SELECT evidence_json FROM native_task_history WHERE kind='credential_wait' AND attempt_id=?").all(run);
  assert.equal(rows.length,1);assert.deepEqual(JSON.parse(rows[0].evidence_json),{slice:0,startedAtMs:1000,endedAtMs:9000});
});

test('Artifacts broker outages retry only after verified shutdown, credential return and grant revocation',async t=>{
  const {transientReceipt}=await import('../src/native-recovery.mjs');
  const reason='artifacts_credential_broker_unavailable';
  const result={containerStopped:true,credentialCheckin:'confirmed',artifactsCredentialRevocation:'confirmed'};
  for(const override of [{containerStopped:false},{containerStopped:undefined},{credentialCheckin:'unconfirmed'},
    {credentialCheckin:undefined},{artifactsCredentialRevocation:'pending'},{artifactsCredentialRevocation:undefined}]){
    assert.equal(transientReceipt({reason,result:{...result,...override}}),false);
  }
  assert.equal(transientReceipt({reason:'artifacts_repository_access_denied',result}),false);
  const f=fixture(t),id=await f.create();await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const first=(await f.get(id)).attempts[0].id;
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason,result});
  await deliver(f,first);
  const waiting=await f.get(id);
  assert.equal(waiting.task.state,'retry_wait');
  assert.ok(waiting.attempts[0].retry_at);
  await reconcileNativeTasks(f.env);
  assert.equal((await f.get(id)).attempts.length,1);
  f.sql.prepare('UPDATE native_task_attempts SET retry_at=unixepoch()-1 WHERE id=?').run(first);
  await reconcileNativeTasks(f.env);
  const retried=await f.get(id);
  assert.equal(retried.attempts.length,2);
  assert.equal(retried.attempts[0].retry_count,1);
  assert.equal(retried.attempts[1].result.artifactsCredentialRevocation,'confirmed');
});

test('pre-grant credential waits retry after backoff and keep uncertainty blocked', async t=>{
  const {transientReceipt}=await import('../src/native-recovery.mjs');
  const f=fixture(t),id=await f.create();await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const attempt=(await f.get(id)).attempts[0].id;
  const run=f.env.CODEX_RUNTIME.execute;
  for(const reason of ['credential_pool_busy','credential_validation_failed','credential_reauthorization_required']){
    const result={containerStopped:true,credentialWait:{outcome:reason,waitMs:1234}};
    assert.equal(transientReceipt({reason,result}),true);
    assert.equal(transientReceipt({reason,result:{...result,credentialCheckin:'unconfirmed'}}),false);
    assert.equal(transientReceipt({reason,result:{containerStopped:true}}),false);
  }
  const reason='credential_pool_busy';
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason,result:{containerStopped:true,credentialWait:{outcome:reason,waitMs:30000}}});
  await deliver(f,attempt);
  assert.equal((await f.get(id)).task.state,'retry_wait');
  const waitCard=(await (await f.request('GET','/board')).json()).cards.find(card=>card.id===id);
  assert.deepEqual(waitCard.last_credential_wait,{phase:reason,waitMs:30000});assert.ok(waitCard.retry_at);
  f.sql.prepare('UPDATE native_task_attempts SET retry_at=unixepoch()-1 WHERE id=?').run(attempt);
  await reconcileNativeTasks(f.env);
  f.env.CODEX_RUNTIME.execute=run;
  await deliver(f,(await f.get(id)).attempts[0].id);
  assert.equal((await f.get(id)).task.state,'completed');
});

test('persistent blocker survives restart and manual start; authorized idempotent unblock returns to queue and audits actor',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const run=(await f.get(id)).attempts[0].id;
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'credential_reauthorization_required',result:{containerStopped:true,blockers:['Reconnect the credential']}});
  await deliver(f,run);
  await worker.scheduled(null,{...f.env});await worker.scheduled(null,{...f.env});
  let detail=await f.get(id);assert.equal(detail.task.state,'blocked');assert.equal(detail.attempts.length,1);assert.ok(detail.task.blocker.required_intervention);
  assert.equal((await f.action(id,'start',{attempt_id:crypto.randomUUID()})).status,409);
  const body={version:detail.task.version,request_id:crypto.randomUUID()};
  assert.equal((await f.request('POST',`/${id}/unblock`,body,'untrusted@example.com')).status,403);
  assert.equal((await f.request('POST',`/${id}/unblock`,{...body,version:1})).status,409);
  assert.equal((await f.request('POST',`/${id}/unblock`,body)).status,200);
  assert.equal((await f.request('POST',`/${id}/unblock`,body)).status,200);
  detail=await f.get(id);assert.equal(detail.task.state,'ready');assert.equal(detail.attempts.length,1);
  const event=detail.history.find(e=>e.kind==='unblocked');assert.equal(event.actor,'tester@from-trees.com');assert.equal(event.attempt_id,run);assert.ok(event.created_at);
  const board=await (await f.request('GET','/board')).json();assert.equal(board.cards[0].state,'ready');
  await reconcileNativeTasks(f.env);assert.equal((await f.get(id)).task.state,'queued');assert.equal((await f.get(id)).attempts.length,2);
});
test('revised unblock instructions are used by the scheduler while prior attempts keep their brief',async t=>{
  const f=fixture(t),id=await f.create();
  await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const first=(await f.get(id)).attempts[0].id;
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'repository_agent_blocked',result:{containerStopped:true}});
  await deliver(f,first);
  const blocked=await f.get(id);
  const request={version:blocked.task.version,request_id:crypto.randomUUID()};
  assert.equal((await f.request('POST',`/${id}/unblock`,{...request,instructions:' '})).status,400);
  const instructions='Run repository checks. Client verification is handled separately.';
  for(let n=0;n<2;n++)assert.equal((await f.request('POST',`/${id}/unblock`,{...request,instructions})).status,200);
  await reconcileNativeTasks(f.env);
  const after=await f.get(id);
  const stored=f.sql.prepare('SELECT instructions FROM standalone_tasks WHERE id=?');
  assert.equal(stored.get(first).instructions,'Write and execute code');
  assert.equal(stored.get(after.attempts[0].id).instructions,instructions);
  assert.equal(after.history.filter(event=>event.kind==='unblocked').length,1);
});
test('lost RPC recovers same durable identity after restart and obeys persisted backoff',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const run=(await f.get(id)).attempts[0].id,execute=f.env.CODEX_RUNTIME.execute;let calls=0;
  f.env.CODEX_RUNTIME.execute=async()=>{calls++;throw Error('lost response');};await deliver(f,run);await deliver(f,run);
  assert.equal(calls,1);assert.equal((await f.get(id)).task.waiting_reason,'receipt_retry');
  f.sql.prepare('UPDATE native_task_attempts SET rpc_retry_at=unixepoch()-1,sent_at=NULL WHERE id=?').run(run);
  f.env.CODEX_RUNTIME.execute=execute;await worker.scheduled(null,{...f.env});await deliver(f,run);
  assert.equal((await f.get(id)).task.state,'completed');assert.equal((await f.get(id)).attempts.length,1);
});
test('crash after claiming a task cannot strand a running receipt or outbox delivery',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const run=(await f.get(id)).attempts[0].id;
  f.sql.prepare("UPDATE standalone_tasks SET state='running',execution_started_at=unixepoch() WHERE id=?").run(run);
  f.sql.prepare('UPDATE native_task_attempts SET sent_at=NULL WHERE id=?').run(run);
  await flushNativeOutbox({...f.env});await deliver(f,run);assert.equal((await f.get(id)).task.state,'completed');
});
test('service outages exhaust a configurable elapsed recovery budget with an actionable persistent blocker',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');f.env.STANDALONE_CODEX_ENABLED='false';
  await reconcileNativeTasks(f.env);assert.equal((await f.get(id)).task.state,'ready');assert.equal((await f.get(id)).task.waiting_reason,'service_retry');
  f.sql.prepare('UPDATE native_tasks SET scheduling_retry_at=unixepoch()-1,scheduling_failure_since=unixepoch()-86401 WHERE id=?').run(id);
  await reconcileNativeTasks(f.env);assert.equal((await f.get(id)).task.state,'blocked');
  f.env.STANDALONE_CODEX_ENABLED='true';await reconcileNativeTasks(f.env);assert.equal((await f.get(id)).task.state,'blocked');
  assert.equal((await f.action(id,'unblock')).status,200);await reconcileNativeTasks(f.env);assert.equal((await f.get(id)).task.state,'queued');
});

test('an unavailable repository capability probe is retried before requiring intervention',async t=>{
  const f=fixture(t),id=await f.create();
  f.sql.prepare('UPDATE native_tasks SET data_json=? WHERE id=?').run(JSON.stringify({repositoryBinding:'example'}),id);
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:false});
  await f.action(id,'ready');await reconcileNativeTasks(f.env);
  assert.equal((await f.get(id)).task.state,'ready');
  assert.equal((await f.get(id)).task.waiting_reason,'service_retry');
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:true});
  f.sql.prepare('UPDATE native_tasks SET scheduling_retry_at=unixepoch()-1 WHERE id=?').run(id);
  await reconcileNativeTasks({...f.env});
  const detail=await f.get(id);
  assert.equal(detail.task.state,'queued');
  assert.equal(detail.task.scheduling_failure_since,null);
  assert.equal(detail.task.scheduling_retry_at,null);
  assert.equal(detail.task.scheduling_failures,0);
});

test('competing schedulers, manual admission and duplicate concurrent unblock serialize without extra attempts',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');
  // D1 serializes batch transactions; model that boundary while letting reads
  // and external capability calls race before admission.
  const batch=f.env.DB.batch.bind(f.env.DB);let pending=Promise.resolve();
  f.env.DB.batch=statements=>{const next=pending.then(()=>batch(statements));pending=next.catch(()=>{});return next;};
  await Promise.all([reconcileNativeTasks(f.env),reconcileNativeTasks(f.env),f.action(id,'start',{attempt_id:crypto.randomUUID()})]);
  assert.equal((await f.get(id)).attempts.length,1);
  const run=(await f.get(id)).attempts[0].id;
  f.sql.prepare("UPDATE standalone_tasks SET state='blocked',error='intervention',result_json='{\"containerStopped\":true}' WHERE id=?").run(run);
  const body={version:(await f.get(id)).task.version,request_id:crypto.randomUUID()};
  const results=await Promise.all([f.request('POST',`/${id}/unblock`,body),f.request('POST',`/${id}/unblock`,body)]);
  assert.deepEqual(results.map(r=>r.status),[200,200]);
  assert.equal((await f.get(id)).history.filter(e=>e.kind==='unblocked').length,1);
  await Promise.all([reconcileNativeTasks(f.env),reconcileNativeTasks(f.env)]);
  assert.equal((await f.get(id)).attempts.length,2);
});
test('unconfirmed cleanup never becomes an automatic retry and legacy blockers are not reclassified',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const run=(await f.get(id)).attempts[0].id;
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'container_result_timeout',result:{containerStopped:true,credentialCheckin:'unconfirmed'}});
  await deliver(f,run);await reconcileNativeTasks(f.env);assert.equal((await f.get(id)).task.state,'blocked');
  f.sql.prepare("UPDATE standalone_tasks SET error='Cloud runtime: credential_broker_unavailable',result_json='{\"containerStopped\":true}' WHERE id=?").run(run);
  await reconcileNativeTasks(f.env);assert.equal((await f.get(id)).task.state,'blocked');assert.equal((await f.get(id)).attempts.length,1);
});

test('terminal receipt and retry intent roll back together and recover after a write outage',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const run=(await f.get(id)).attempts[0].id;
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'credential_broker_unavailable',result:{containerStopped:true}});
  // Fail after the terminal UPDATE. D1 must roll back receipt, trigger history,
  // and retry metadata together, leaving RPC recovery on the same identity.
  f.sql.exec("CREATE TRIGGER simulate_retry_write_outage BEFORE UPDATE OF retry_at ON native_task_attempts BEGIN SELECT RAISE(ABORT,'database unavailable'); END");
  await deliver(f,run);
  let detail=await f.get(id);assert.equal(detail.task.state,'running');assert.equal(detail.task.waiting_reason,'receipt_retry');
  assert.equal(detail.history.filter(e=>e.kind==='execution_stopped').length,0);
  f.sql.exec('DROP TRIGGER simulate_retry_write_outage');
  f.sql.prepare('UPDATE native_task_attempts SET rpc_retry_at=unixepoch()-1 WHERE id=?').run(run);
  await deliver(f,run);detail=await f.get(id);
  assert.equal(detail.task.state,'retry_wait');assert.equal(detail.attempts.length,1);
  assert.equal(detail.history.filter(e=>e.kind==='retry_scheduled').length,1);
});

test('new-attempt recovery budget spans attempts and exhaustion persists until explicit unblock',async t=>{
  const f=fixture(t),id=await f.create();f.env.NATIVE_RETRY_BUDGET_SECONDS='60';
  await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const run=(await f.get(id)).attempts[0].id;
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'container_result_timeout',result:{containerStopped:true}});
  await deliver(f,run);
  f.sql.prepare('UPDATE native_task_attempts SET recovery_started_at=unixepoch()-61,retry_at=unixepoch()-1 WHERE id=?').run(run);
  await worker.scheduled(null,{...f.env});await worker.scheduled(null,{...f.env});
  const detail=await f.get(id);assert.equal(detail.task.state,'blocked');assert.equal(detail.attempts.length,1);
  assert.equal(detail.history.filter(e=>e.kind==='retry_budget_exhausted').length,1);
  assert.equal(detail.task.blocker.reason,'Automatic execution recovery budget exhausted');
  assert.equal(detail.task.blocker.attempt_id,run);
  assert.equal(detail.task.blocker.evidence.budget_seconds,60);
  assert.equal(detail.task.blocker.evidence.last_error,'Cloud runtime: container_result_timeout');
  const notes=(await (await f.request('GET',`/${id}/notes`)).json()).notes;
  assert.equal(notes.filter(note=>/automatic execution recovery budget exhausted/.test(note.body)).length,1);
  assert.ok(notes.some(note=>note.attempt_id===run&&/Intervention needed:.*restore service/.test(note.body)));
  const card=(await (await f.request('GET','/board')).json()).cards.find(card=>card.id===id);
  assert.deepEqual(card.blocker,detail.task.blocker);
  assert.equal((await f.action(id,'unblock')).status,200);
  await reconcileNativeTasks(f.env);assert.equal((await f.get(id)).attempts.length,2);
  assert.equal((await f.get(id)).attempts[0].recovery_started_at,null);
});

test('a transient receipt arriving after its recovery window records the exhausted condition atomically',async t=>{
  const f=fixture(t),id=await f.create();f.env.NATIVE_RETRY_BUDGET_SECONDS='60';
  await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const run=(await f.get(id)).attempts[0].id;
  f.sql.prepare('UPDATE native_task_attempts SET recovery_started_at=unixepoch()-61,retry_count=2 WHERE id=?').run(run);
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'container_result_timeout',result:{containerStopped:true}});
  await deliver(f,run);
  let detail=await f.get(id);
  assert.equal(detail.task.state,'blocked');assert.equal(detail.attempts[0].retry_at,null);
  assert.equal(detail.task.blocker.reason,'Automatic execution recovery budget exhausted');
  assert.equal(detail.task.blocker.evidence.retry_count,2);
  assert.ok(detail.task.blocker.evidence.failure_since);
  assert.equal(detail.history.filter(event=>event.kind==='retry_budget_exhausted').length,1);
  assert.ok((await (await f.request('GET',`/${id}/notes`)).json()).notes.some(note=>note.attempt_id===run&&/automatic execution recovery budget exhausted/.test(note.body)));
  await worker.scheduled(null,{...f.env});await deliver(f,run);
  detail=await f.get(id);assert.equal(detail.task.state,'blocked');assert.equal(detail.attempts.length,1);
  assert.equal(detail.history.filter(event=>event.kind==='retry_budget_exhausted').length,1);
  await f.action(id,'unblock');await reconcileNativeTasks(f.env);
  assert.equal((await f.get(id)).task.state,'queued');
});

test('Workflow admission transport failures back off without persistent blocking',async t=>{
  const f=fixture(t),id=await f.create();
  f.sql.prepare('UPDATE native_tasks SET data_json=? WHERE id=?').run(JSON.stringify({repositoryBinding:'example'}),id);
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:true});
  let calls=0;f.env.REPOSITORY_EXECUTION={async create(){calls++;throw Error('transport unavailable');},async get(){throw Error('unavailable');}};
  await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const run=(await f.get(id)).attempts[0].id;
  await deliver(f,run);assert.equal((await f.get(id)).task.state,'queued');
  assert.ok((await f.get(id)).attempts[0].rpc_retry_at);
  await flushNativeOutbox(f.env);assert.equal(calls,1);
  f.sql.prepare('UPDATE native_task_attempts SET rpc_retry_at=unixepoch()-1 WHERE id=?').run(run);
  await deliver(f,run);assert.equal(calls,1);assert.equal((await f.get(id)).attempts.length,1);
  assert.equal((await f.get(id)).task.state,'completed');
});

test('an ambiguous lookup while the accepted slice is reporting progress polls the same attempt',async t=>{
  const f=fixture(t),id=await f.create();
  f.sql.prepare('UPDATE native_tasks SET data_json=? WHERE id=?').run(JSON.stringify({repositoryBinding:'example'}),id);
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:true});
  await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const run=(await f.get(id)).attempts[0].id,execute=f.env.CODEX_RUNTIME.execute;
  const add=f.sql.prepare('INSERT INTO repository_records(key,value,updated_at) VALUES(?,?,unixepoch()-?)');
  add.run('execution:'+run,JSON.stringify({state:'running',slice:0}),20);
  add.run('progress:'+run,JSON.stringify({commandCount:23}),1);
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'execution_acceptance_ambiguous'});
  await executeNativeAttempt(f.env,run,1,0);
  let detail=await f.get(id);assert.equal(detail.task.state,'running');assert.equal(detail.task.waiting_reason,'receipt_retry');
  assert.equal(detail.attempts.length,1);
  f.sql.prepare('UPDATE native_task_attempts SET rpc_retry_at=0 WHERE id=?').run(run);
  f.env.CODEX_RUNTIME.execute=execute;await executeNativeAttempt(f.env,run,1,0);
  detail=await f.get(id);assert.equal(detail.task.state,'completed');assert.equal(detail.attempts.length,1);
});

test('a previous slice heartbeat cannot turn an ambiguous acceptance into a live execution',async t=>{
  const f=fixture(t),id=await f.create();
  f.sql.prepare('UPDATE native_tasks SET data_json=? WHERE id=?').run(JSON.stringify({repositoryBinding:'example'}),id);
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:true});
  await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const run=(await f.get(id)).attempts[0].id;
  f.sql.prepare("INSERT INTO repository_records(key,value,updated_at) VALUES(?,?,unixepoch())").run('execution:'+run,JSON.stringify({state:'running',slice:0}));
  f.sql.prepare("INSERT INTO repository_records(key,value,updated_at) VALUES(?,'{}',unixepoch()-10)").run('progress:'+run);
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'execution_acceptance_ambiguous'});
  await executeNativeAttempt(f.env,run,1,0);
  assert.equal((await f.get(id)).task.state,'blocked');
});

test('Workflow infrastructure failure recovers the same slice via the outbox',async t=>{
  const {runRepositoryExecution}=await import('../src/repository-execution-workflow.mjs');
  const f=fixture(t),id=await f.create();
  f.sql.prepare('UPDATE native_tasks SET data_json=? WHERE id=?').run(JSON.stringify({repositoryBinding:'example'}),id);
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:true});
  await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const run=(await f.get(id)).attempts[0].id;
  await assert.rejects(runRepositoryExecution(f.env,run,{async do(){throw Error('workflow unavailable');}}));
  assert.equal((await f.get(id)).task.state,'queued');assert.equal((await f.get(id)).attempts[0].rpc_execution_slice,0);
  f.sql.prepare('UPDATE native_task_attempts SET rpc_retry_at=unixepoch()-1 WHERE id=?').run(run);
  let slice;const execute=f.env.CODEX_RUNTIME.execute;f.env.CODEX_RUNTIME.execute=async task=>{slice=task.executionSlice;return execute(task);};
  await deliver(f,run);assert.equal(slice,0);assert.equal((await f.get(id)).task.state,'completed');
});

test('delayed Workflow slices and receipts cannot block or rewind a newer recovered slice',async t=>{
  const f=fixture(t),id=await f.create();
  f.sql.prepare('UPDATE native_tasks SET data_json=? WHERE id=?').run(JSON.stringify({repositoryBinding:'example'}),id);
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:true});
  await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const run=(await f.get(id)).attempts[0].id;
  let release,entered;
  const started=new Promise(resolve=>{entered=resolve;});
  f.env.CODEX_RUNTIME.execute=async()=>{entered();return new Promise(resolve=>{release=resolve;});};
  const delayed=executeNativeAttempt(f.env,run,1,0);
  await started;
  // Another delivery has completed this slice and advanced recovery.
  f.sql.prepare('UPDATE native_task_attempts SET rpc_execution_slice=2 WHERE id=?').run(run);
  release({state:'blocked',reason:'task_identity_conflict'});
  assert.equal(await delayed,true);
  assert.equal((await f.get(id)).task.state,'running');
  f.env.CODEX_RUNTIME.execute=async()=>assert.fail('stale slice reached the active runner');
  assert.equal(await executeNativeAttempt(f.env,run,1,0),true);
  assert.equal((await f.get(id)).attempts[0].rpc_execution_slice,2);
  assert.equal((await f.get(id)).history.filter(event=>event.kind==='execution_stopped').length,0);
});

test('migration inventories old blockers without retrying them and reconciles existing Ready work',async t=>{
  const blocked=crypto.randomUUID(),attempt=crypto.randomUUID(),ready=crypto.randomUUID();
  const f=fixture(t,{beforeSchedulingMigration(sql){
    sql.prepare("INSERT INTO native_tasks(id,title,instructions,phase,created_by) VALUES (?,'Legacy blocker','Work','ready','tester@from-trees.com'),(?,'Existing Ready','Work','ready','tester@from-trees.com')").run(blocked,ready);
    sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,error,result_json) VALUES (?,'Work','blocked','codex','Cloud runtime: credential_broker_unavailable','{\"containerStopped\":true}')").run(attempt);
    sql.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES (?,?,'tester@from-trees.com')").run(attempt,blocked);
  }});
  await worker.scheduled(null,{...f.env});
  const detail=await f.get(blocked);assert.equal(detail.task.state,'blocked');assert.equal(detail.attempts.length,1);
  assert.equal(detail.history[0].kind,'legacy_blocker_preserved');assert.equal(detail.history[0].actor,'migration');
  assert.equal((await f.get(ready)).task.state,'queued');
});

test('stale Workflow failures and recovery writes cannot defer or block a newer execution slice',async t=>{
  const {runRepositoryExecution}=await import('../src/repository-execution-workflow.mjs');
  const f=fixture(t),id=await f.create();await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const run=(await f.get(id)).attempts[0].id;
  f.sql.prepare("UPDATE standalone_tasks SET state='running' WHERE id=?").run(run);
  f.sql.prepare('UPDATE native_task_attempts SET rpc_execution_slice=0 WHERE id=?').run(run);
  const stale=f.sql.prepare('SELECT * FROM native_task_attempts WHERE id=?').get(run);
  // Recovery advances between a failed caller's read and its database write.
  f.sql.prepare('UPDATE native_task_attempts SET rpc_execution_slice=2 WHERE id=?').run(run);
  await planNativeRpcRecovery(f.env,stale);
  await planNativeRpcRecovery(f.env,{...stale,rpc_failure_since:1});
  await assert.rejects(runRepositoryExecution(f.env,run,{async do(){throw Error('delayed Workflow failure');}}));
  const detail=await f.get(id);
  assert.equal(detail.task.state,'running');
  assert.equal(detail.attempts[0].rpc_execution_slice,2);
  assert.equal(detail.attempts[0].rpc_retry_at,null);
  assert.equal(detail.history.length,0);
});

test('outbox redelivery rotates through more active attempts than its batch size',async t=>{
  const f=fixture(t),ids=Array.from({length:12},()=>crypto.randomUUID());
  for(const id of ids){
    const task=await f.create();
    f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor) VALUES (?,'Work','running','codex')").run(id);
    f.sql.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by,sent_at) VALUES (?,?,'scheduler@from-trees.com',1)").run(id,task);
  }
  await flushNativeOutbox(f.env);await flushNativeOutbox({...f.env});
  assert.equal(new Set(f.env.DISPATCH_QUEUE.sent.map(message=>message.taskId)).size,12);
});

test('a saved GitHub create retries one store interruption without restarting implementation',async t=>{
  const f=fixture(t),id=await f.create(),run=crypto.randomUUID();
  await f.action(id,'ready');await f.action(id,'start',{attempt_id:run});
  const evidence={baseRevision:'a'.repeat(40),changeSetDigest:'b'.repeat(64)};
  const publication={state:'blocked',reason:'repository_store_unavailable',detail:{evidence}};
  const result={taskId:run,containerStopped:true,repository:{binding:'example',publication}};
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run(JSON.stringify(result),run);
  const intent={taskId:id,attemptId:run,operation:'create',snapshot:{source:{adapter:'github'},revision:evidence.baseRevision},changeSetDigest:evidence.changeSetDigest};
  const save=f.sql.prepare('INSERT OR REPLACE INTO repository_records(key,value) VALUES (?,?)');
  const jobs=()=>f.sql.prepare('SELECT * FROM repository_publication_jobs WHERE attempt_id=?').all(run);
  for(const invalid of [{operation:'update'},{taskId:'other'},{changeSetDigest:'other'},{snapshot:{source:{adapter:'artifacts'},revision:evidence.baseRevision}}]){
    save.run('execution:'+run,JSON.stringify({state:'completed',intent:{...intent,...invalid}}));
    await flushRepositoryPublications(f.env);assert.equal(jobs().length,0);
  }
  save.run('execution:'+run,JSON.stringify({state:'completed',intent}));
  await flushRepositoryPublications(f.env);await flushRepositoryPublications(f.env);
  assert.equal(jobs().length,1);const [job]=jobs();
  assert.ok(job.retry_at>Math.floor(Date.now()/1000));assert.equal(job.sent_at,null);
  f.sql.prepare('UPDATE repository_publication_jobs SET retry_at=unixepoch()-1 WHERE id=?').run(job.id);
  let calls=0;
  f.env.CODEX_RUNTIME.execute=async task=>{
    calls++;assert.equal(task.executionId,run);assert.equal(task.repositoryOperation,'publish');
    return {state:'completed',result};
  };
  await flushRepositoryPublications(f.env);await executeRepositoryPublication(f.env,job.id);
  await flushRepositoryPublications(f.env);assert.equal(jobs().length,1);
  assert.equal(jobs()[0].state,'completed');assert.equal(calls,1);
  assert.equal((await f.get(id)).attempts.length,1);
});

test('publication receipt outages recover running jobs after restart with durable backoff and bounded escalation',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');
  const run=crypto.randomUUID(),job=crypto.randomUUID();await f.action(id,'start',{attempt_id:run});
  const result={taskId:run,containerStopped:true,repository:{binding:'example',publication:{state:'blocked',retryable:true}}};
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run(JSON.stringify(result),run);
  await f.action(id,'publish',{attempt_id:run,publication_id:job});
  let calls=0;f.env.CODEX_RUNTIME.execute=async()=>{calls++;throw Error('service unavailable');};
  await executeRepositoryPublication(f.env,job,100);
  let row=f.sql.prepare('SELECT * FROM repository_publication_jobs WHERE id=?').get(job);
  assert.equal(row.state,'running');assert.ok(row.retry_at);assert.equal(row.failures,1);
  await executeRepositoryPublication({...f.env},job,101);assert.equal(calls,1);
  f.sql.prepare('UPDATE repository_publication_jobs SET retry_at=unixepoch()-1,sent_at=NULL WHERE id=?').run(job);
  await flushRepositoryPublications({...f.env});assert.equal(f.env.DISPATCH_QUEUE.sent.at(-1).taskId,job);
  f.env.CODEX_RUNTIME.execute=async task=>{assert.equal(task.taskId,job);return {state:'completed',result:{...result,containerStopped:true,repository:{binding:'example',publication:{state:'published'}}}};};
  await executeRepositoryPublication(f.env,job);
  assert.equal(f.sql.prepare('SELECT state FROM repository_publication_jobs WHERE id=?').get(job).state,'completed');
  assert.equal((await f.get(id)).attempts.length,1);
  const exhausted=crypto.randomUUID();
  f.sql.prepare("INSERT INTO repository_publication_jobs(id,attempt_id,mode,state,failure_since) VALUES (?,?,'observe','running',unixepoch()-86401)").run(exhausted,run);
  f.env.CODEX_RUNTIME.execute=async()=>{throw Error('service unavailable');};
  await executeRepositoryPublication(f.env,exhausted);await flushRepositoryPublications(f.env);
  assert.equal(f.sql.prepare('SELECT state FROM repository_publication_jobs WHERE id=?').get(exhausted).state,'blocked');
  assert.ok((await f.get(id)).history.some(event=>event.kind==='publication_recovery_exhausted'));
  f.sql.prepare('UPDATE standalone_tasks SET result_json=? WHERE id=?').run(JSON.stringify({containerStopped:true,repository:{publication:{state:'published',receipt:{review:{id:'review'}}}}}),run);
  await scheduleBoardObservations(f.env);
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM repository_publication_jobs WHERE attempt_id=?').get(run).n,2);
  assert.equal((await (await f.request('GET','/board')).json()).cards.find(card=>card.id===id).lane,'completed');
  assert.equal((await f.action(id,'observe',{attempt_id:run,publication_id:crypto.randomUUID()})).status,202);
});

test('lost publication acknowledgement reads the recorded GitHub review without republishing',async t=>{
  const f=fixture(t),id=await f.create();
  await f.action(id,'ready');
  const run=crypto.randomUUID(),job=crypto.randomUUID();
  await f.action(id,'start',{attempt_id:run});
  const result={taskId:run,containerStopped:true,repository:{binding:'example',publication:{state:'blocked',retryable:true}}};
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run(JSON.stringify(result),run);
  await f.action(id,'publish',{attempt_id:run,publication_id:job});
  f.env.CODEX_RUNTIME.execute=async()=>{throw Error('lost reply');};
  await executeRepositoryPublication(f.env,job);
  const idempotencyKey='metis-review-'+'a'.repeat(64),changeSetDigest='b'.repeat(64);
  const snapshot={revision:'base',source:{adapter:'github',repository:'example/project',ref:'main'}};
  const intent={taskId:id,changeId:id,attemptId:run,operation:'create',idempotencyKey,changeSetDigest,snapshot};
  const receipt={version:1,taskId:id,changeId:id,attemptId:run,operation:'create',parentIdempotencyKey:null,
    idempotencyKey,changeSetDigest,adapter:'github',repository:'example/project',targetRef:'main',baseRevision:'base',
    review:{id:'173',url:'https://github.com/example/project/pull/173',revision:'submitted'}};
  const save=f.sql.prepare('INSERT OR REPLACE INTO repository_records(key,value) VALUES (?,?)');
  const due=()=>f.sql.prepare('UPDATE repository_publication_jobs SET retry_at=0 WHERE id=?').run(job);
  save.run('execution:'+run,JSON.stringify({state:'completed',intent}));
  save.run('publication:'+idempotencyKey,JSON.stringify({receipt:{...receipt,attemptId:'another-attempt'}}));
  let calls=0;
  f.env.CODEX_RUNTIME.execute=async()=>assert.fail('a recorded review does not need a runner');
  f.env.CODEX_RUNTIME.observeRecordedGithubReview=async(binding,input)=>{
    calls++;assert.equal(binding,'example');assert.equal(input.taskId,id);assert.deepEqual(input.publication,receipt);
    return {version:1,review:{id:'173',revision:'submitted',state:'integrated',approval:'unknown'},
      checks:{state:'passed',revision:'submitted'},integration:{state:'integrated',revision:'merged'},
      deployment:{state:'succeeded',revision:'merged'}};
  };
  due();await executeRepositoryPublication(f.env,job);assert.equal(calls,0);
  const reason=f.sql.prepare("SELECT json_extract(evidence_json,'$.diagnostic') AS diagnostic FROM native_task_history WHERE attempt_id=? AND kind='publication_retry_scheduled' ORDER BY rowid DESC LIMIT 1").get(run);
  assert.equal(reason.diagnostic,'recorded_receipt_validation');
  save.run('publication:'+idempotencyKey,JSON.stringify({receipt}));
  due();await executeRepositoryPublication(f.env,job);
  assert.equal(calls,1);
  assert.equal(f.sql.prepare('SELECT state FROM repository_publication_jobs WHERE id=?').get(job).state,'completed');
  assert.deepEqual((await f.get(id)).attempts[0].result.repository.publication.receipt,receipt);
});

test('priority migration preserves former newest-first order and capture appends distinctly',t=>{
  const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());
  sql.exec(readFileSync(new URL('../migrations/0023_native_tasks.sql',import.meta.url),'utf8'));
  const insert=sql.prepare("INSERT INTO native_tasks(id,title,instructions,created_by,created_at) VALUES (?,'task','work','tester',?)");
  insert.run('old',10);insert.run('tie-first',20);insert.run('tie-last',20);
  sql.exec(readFileSync(new URL('../migrations/0034_task_archival.sql',import.meta.url),'utf8'));
  sql.exec(readFileSync(new URL('../migrations/0035_task_priority.sql',import.meta.url),'utf8'));
  insert.run('new',0);
  assert.deepEqual(sql.prepare('SELECT id FROM native_tasks ORDER BY priority_rank').all().map(row=>row.id),['tie-last','tie-first','old','new']);
  assert.equal(sql.prepare('SELECT count(DISTINCT priority_rank) AS n FROM native_tasks').get().n,4);
});

test('filtered priority uses insertion in both directions, preserves hidden rows and validates snapshots',async t=>{
  const f=fixture(t),ids={};
  for(const title of ['leading','A','X','XX','B','Y','C','trailing'])ids[title]=await f.create(title);
  for(const title of ['A','B','C'])await f.action(ids[title],'edit',{title,instructions:'Write and execute code',data:{repositoryBinding:'match'}});
  const filters={repositoryBinding:'match',search:'',status:'draft'};
  const list=async options=>(await (await nativeTasksForIdentity('tester@from-trees.com','GET','/api/tasks',null,f.env,options?.repositoryBinding??null,options??{})).json());
  const order=async()=>(await list()).tasks.map(row=>row.title);
  const move=async(id,direction,neighbor_id,page,extra={})=>f.request('POST',`/${id}/move`,{direction,neighbor_id,order_version:page.order_version,filters,...extra});
  const page=await list({...filters,offset:2,limit:1});
  assert.equal(page.tasks[0].id,ids.C);assert.equal(page.tasks[0].previous_id,ids.B);assert.equal(page.tasks[0].next_id,null);
  assert.equal((await move(ids.C,'up',ids.B,page)).status,200);
  assert.deepEqual(await order(),['leading','A','X','XX','C','B','Y','trailing']);
  assert.equal((await move(ids.A,'down',ids.C,page)).status,409);
  let current=await list(filters);
  assert.equal((await move(ids.A,'up',ids.leading,current)).status,409);
  assert.equal((await move(ids.A,'down',ids.B,current)).status,409);
  assert.equal((await move(ids.A,'down',ids.C,current)).status,200);
  assert.deepEqual(await order(),['leading','X','XX','C','A','B','Y','trailing']);
  current=await list(filters);
  assert.equal((await move(ids.B,'down',ids.trailing,current)).status,409);
  assert.equal((await move(ids.B,'up',ids.A,current)).status,200);
  assert.deepEqual(await order(),['leading','X','XX','C','B','A','Y','trailing']);
  // A fresh identity/API snapshot reads the same durable order; UUIDs and task versions survive moves.
  assert.deepEqual((await list()).tasks.map(row=>row.title),await order());
  assert.equal((await f.get(ids.A)).task.version,2);
  const unauthorized=await f.request('POST',`/${ids.A}/move`,{direction:'up',neighbor_id:ids.B,order_version:current.order_version,filters},'outsider@example.com');
  assert.equal(unauthorized.status,403);
});

test('search neighbors span pages and changed filters, creates, and simultaneous client snapshots conflict',async t=>{
  const f=fixture(t),a=await f.create('match A');await f.create('hidden');const b=await f.create('match B');await f.create('hidden again');const c=await f.create('match C');
  const list=async options=>(await (await nativeTasksForIdentity('tester@from-trees.com','GET','/api/tasks',null,f.env,null,options)).json());
  const filters={search:'match',status:'draft'};
  const snapshot=await list({...filters,offset:1,limit:1});
  assert.equal(snapshot.tasks[0].previous_id,a);assert.equal(snapshot.tasks[0].next_id,c);
  const body={direction:'down',neighbor_id:c,order_version:snapshot.order_version,filters};
  assert.equal((await f.request('POST',`/${b}/move`,body)).status,200);
  assert.equal((await f.request('POST',`/${a}/move`,{...body,neighbor_id:b})).status,409);
  let next=await list(filters);
  await f.action(c,'ready');
  assert.equal((await f.request('POST',`/${a}/move`,{...body,order_version:next.order_version})).status,409);
  next=await list(filters);await f.create('new bottom');
  assert.equal((await f.request('POST',`/${a}/move`,{...body,neighbor_id:b,order_version:next.order_version})).status,409);
  assert.equal((await list({})).tasks.at(-1).title,'new bottom');
});

test('insertion preserves every other task across repeated moves and gaps left by deletion',async t=>{
  const f=fixture(t),ids=[];
  for(const title of ['hidden leading','match A','deleted','hidden X','hidden XX','match B','hidden Y','match C','hidden trailing'])ids.push(await f.create(title));
  const beforeDelete=await (await f.request('GET')).json();
  f.sql.prepare('DELETE FROM native_tasks WHERE id=?').run(ids[2]);
  const filters={search:'match',status:'draft'};
  const list=async options=>(await (await nativeTasksForIdentity('tester@from-trees.com','GET','/api/tasks',null,f.env,options?.repositoryBinding??null,options??{})).json());
  assert.equal((await f.request('POST',`/${ids[7]}/move`,{direction:'up',neighbor_id:ids[5],order_version:beforeDelete.order_version,filters})).status,409);
  // Each move uses a one-row page, so both neighbor directions are resolved
  // beyond the page rather than inferred from its rows.
  for(const [offset,direction] of [[2,'up'],[0,'down'],[1,'down'],[1,'up'],[0,'down'],[2,'up']]) {
    const before=(await list()).tasks.map(row=>row.id);
    const page=await list({...filters,offset,limit:1}),row=page.tasks[0];
    const target=direction==='up'?row.previous_id:row.next_id;
    assert.ok(target);
    assert.equal((await f.request('POST',`/${row.id}/move`,{direction,neighbor_id:target,order_version:page.order_version,filters})).status,200);
    const after=(await list()).tasks.map(row=>row.id);
    assert.deepEqual(after.filter(id=>id!==row.id),before.filter(id=>id!==row.id));
    assert.equal(after.indexOf(row.id),after.indexOf(target)+(direction==='up'?-1:1));
    assert.equal(after[0],ids[0]);assert.equal(after.at(-1),ids[8]);
    const ranks=f.sql.prepare('SELECT priority_rank FROM native_tasks').all().map(row=>row.priority_rank);
    assert.equal(new Set(ranks).size,ranks.length);
  }
});

test('Ready dispatch follows persistent priority, skips ineligible ranks, and leaves running attempts intact',async t=>{
  const f=fixture(t),dependency=await f.create('draft dependency'),blocked=await f.create('waiting dependency'),first=await f.create('first eligible'),second=await f.create('second eligible');
  await f.action(blocked,'dependencies',{dependencies:[dependency]});
  for(const id of [blocked,first,second])await f.action(id,'ready');
  const page=await (await f.request('GET')).json();
  assert.equal((await f.request('POST',`/${second}/move`,{direction:'up',neighbor_id:first,order_version:page.order_version,filters:{status:'ready'}})).status,200);
  await reconcileNativeTasks(f.env);
  assert.equal((await f.get(second)).task.state,'queued');
  assert.equal((await f.get(first)).attempts.length,0);assert.equal((await f.get(blocked)).attempts.length,0);
  const attempt=(await f.get(second)).attempts[0].id;
  const next=await (await f.request('GET')).json();
  assert.equal((await f.request('POST',`/${second}/move`,{direction:'down',neighbor_id:first,order_version:next.order_version})).status,200);
  assert.equal((await f.get(second)).attempts[0].id,attempt);
  assert.equal((await f.get(second)).task.state,'queued');
});

test('priority range and version roll back together on a persistence failure; MCP exposes paged moves',async t=>{
  const f=fixture(t),a=await f.create('A'),b=await f.create('B');
  const call=async(name,args)=>(await (await chatgptMcp('tester@from-trees.com',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},f.env)).json()).result;
  let page=(await call('list_tasks',{limit:1,offset:1,search:'',status:''})).structuredContent;
  assert.equal(page.tasks[0].id,b);assert.equal(page.tasks[0].previous_id,a);assert.equal(page.total,2);
  const args={task_id:b,direction:'up',neighbor_id:a,order_version:page.order_version,filters:{repositoryBinding:null,search:'',status:''}};
  f.sql.exec("CREATE TRIGGER priority_fault BEFORE UPDATE OF priority_rank ON native_tasks BEGIN SELECT RAISE(ABORT,'write outage'); END");
  assert.equal((await call('move_task',args)).isError,true);
  assert.equal(f.sql.prepare('SELECT version FROM native_task_order').get().version,page.order_version);
  assert.deepEqual(f.sql.prepare('SELECT id FROM native_tasks ORDER BY priority_rank').all().map(row=>row.id),[a,b]);
  f.sql.exec('DROP TRIGGER priority_fault');
  assert.equal((await call('move_task',args)).isError,undefined);
  page=(await call('list_tasks',{limit:1})).structuredContent;
  assert.equal(page.tasks[0].id,b);assert.equal(page.tasks[0].priority_rank,1);assert.equal(page.tasks[0].previous_id,null);
  assert.equal((await call('move_task',args)).isError,true);
});

test('scheduler rejects an ordering snapshot changed during a capability probe and skips persistent blockers',async t=>{
  const f=fixture(t),blocked=await f.create('blocked'),a=await f.create('A'),b=await f.create('B');
  await f.action(a,'edit',{title:'A',instructions:'Write and execute code',data:{repositoryBinding:'probe'}});
  for(const id of [blocked,a,b])await f.action(id,'ready');
  f.sql.prepare("UPDATE native_tasks SET scheduling_blocker_json=? WHERE id=?").run(JSON.stringify({reason:'manual intervention required'}),blocked);
  let moved=false;
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>{
    if(!moved){
      moved=true;const page=await (await f.request('GET')).json();
      assert.equal((await f.request('POST',`/${b}/move`,{direction:'up',neighbor_id:a,order_version:page.order_version})).status,200);
    }
    return {configured:true};
  };
  await reconcileNativeTasks(f.env);
  for(const id of [blocked,a,b])assert.equal((await f.get(id)).attempts.length,0);
  await reconcileNativeTasks(f.env);
  assert.equal((await f.get(b)).task.state,'queued');
  assert.equal((await f.get(a)).attempts.length,0);assert.equal((await f.get(blocked)).attempts.length,0);
});

test('restoring a Ready task appends it and invalidates an in-flight admission snapshot',async t=>{
  const f=fixture(t),first=await f.create('First priority'),second=await f.create('Second priority');
  await f.action(second,'edit',{title:'Second priority',instructions:'Write and execute code',data:{repositoryBinding:'probe'}});
  await f.action(first,'ready');await f.action(second,'ready');
  assert.equal((await f.action(first,'archive',{request_id:crypto.randomUUID()})).status,200);

  const archived=await (await nativeTasksForIdentity('tester@from-trees.com','GET','/api/tasks',null,f.env,null,{archival:'archived'})).json();
  assert.deepEqual(archived.tasks.map(row=>[row.id,row.priority_rank]),[[first,0]]);

  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>{
    assert.equal((await f.action(first,'restore',{request_id:crypto.randomUUID()})).status,200);
    f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:true});
    return {configured:true};
  };
  await reconcileNativeTasks(f.env);
  assert.equal((await f.get(second)).attempts.length,0);
  await reconcileNativeTasks(f.env);
  assert.equal((await f.get(second)).task.state,'queued');
  assert.equal((await f.get(first)).attempts.length,0);
});

test('task numbers appear in creation, list, detail, dependency and board responses and support API/MCP search',async t=>{
  const f=fixture(t),id=await f.create('Numbered parent'),child=await f.create('Numbered child');
  const original=(await f.get(id)).task;
  assert.equal(original.number,1);
  const creation={id,title:original.title,instructions:original.instructions,data:original.data};
  assert.equal((await (await f.request('POST','',creation)).json()).number,1);
  await f.action(child,'dependencies',{dependencies:[id]});
  assert.equal((await f.get(child)).dependencies[0].number,1);
  await f.action(id,'ready');
  assert.equal((await (await f.request('GET','/board')).json()).cards.find(card=>card.id===id).number,1);
  assert.equal((await f.get('1')).task.id,id);
  assert.equal((await f.request('GET','/99999')).status,404);
  // Number lookup is applied before the bounded inventory limit.
  for(let i=0;i<205;i++)f.sql.prepare("INSERT INTO native_tasks(id,title,instructions,created_by) VALUES (?,'Later','Brief','tester')").run(crypto.randomUUID());
  const search=async query=>(await (await nativeTasksForIdentity('tester@from-trees.com','GET','/api/tasks',null,f.env,null,{query})).json()).tasks;
  assert.deepEqual((await search('#1')).map(row=>row.id),[id]);
  assert.deepEqual((await search('1')).map(row=>row.id),[id]);
  assert.equal((await search('Numbered')).length,2);
  const call=async(name,args)=>(await (await chatgptMcp('tester@from-trees.com',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},f.env)).json()).result.structuredContent;
  assert.equal((await call('get_task',{task_id:'1'})).task.number,1);
  assert.equal((await call('list_tasks',{query:'#1'})).tasks[0].number,1);
  const created=await call('create_task',{request_id:crypto.randomUUID(),title:'MCP number',instructions:'Brief',initial_state:'draft'});
  assert.ok(created.number>original.number);
  const calls=[];
  const env={CONTROL_PLANE:{async nativeTasks(...args){calls.push(args);return {status:200,body:'{}'};}}};
  assert.equal((await proxyApi(new Request('https://ui/api/tasks?q=%231'),env,{email:'tester@from-trees.com'})).status,200);
  assert.equal(calls[0][5],'#1');
  assert.equal((await proxyApi(new Request('https://ui/api/tasks?q=1&q=2'),env,{email:'tester@from-trees.com'})).status,400);
});

const archivalBody = version => ({version,request_id:crypto.randomUUID()});
const archive = (f,id) => f.action(id,'archive',{request_id:crypto.randomUUID()});
const restore = (f,id) => f.action(id,'restore',{request_id:crypto.randomUUID()});
const listArchived = async (f,archival='unarchived',binding=null) => (await nativeTasksForIdentity('tester@from-trees.com','GET','/api/tasks',null,f.env,binding,{archival})).json();

test('archival migration defaults old tasks to unarchived without changing existing content',t=>{
  const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());
  sql.exec(readFileSync(new URL('../migrations/0023_native_tasks.sql',import.meta.url),'utf8'));
  sql.prepare("INSERT INTO native_tasks(id,title,instructions,data_json,created_by) VALUES ('old','Original','Keep instructions','{\"history\":true}','original@example.com')").run();
  const original=sql.prepare('SELECT * FROM native_tasks').get();
  sql.exec(readFileSync(new URL('../migrations/0034_task_archival.sql',import.meta.url),'utf8'));
  const {archived_at,archived_by,...preserved}=sql.prepare('SELECT * FROM native_tasks').get();
  assert.equal(archived_at,null);assert.equal(archived_by,null);assert.deepEqual(preserved,{...original});
});

test('archive/restore round trips all idle lifecycle states, retaining attempts, dependencies, evidence and audit',async t=>{
  for(const state of ['draft','ready','cancelled','blocked','failed','completed','retry_wait']) {
    const f=fixture(t),id=await f.create(state),dep=await f.create('prerequisite');
    await f.action(id,'dependencies',{dependencies:[dep]});
    if(state==='cancelled')await f.action(id,'cancel');
    else if(state!=='draft')await f.action(id,'ready');
    if(['blocked','failed','completed','retry_wait'].includes(state)) {
      const run=crypto.randomUUID();
      f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,result_json,error) VALUES (?,'Preserved',?,'codex','{\"containerStopped\":true,\"artifacts\":[\"retained\"]}','original evidence')").run(run,state==='retry_wait'?'failed':state);
      f.sql.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by,retry_at) VALUES (?,?,'tester@from-trees.com',?)").run(run,id,state==='retry_wait'?1:null);
    }
    const before=await f.get(id);
    assert.equal(before.task.state,state);
    assert.equal((await archive(f,id)).status,200);
    const archived=await f.get(id);
    assert.equal(archived.task.state,state);assert.ok(archived.task.archived_at);assert.equal(archived.task.archived_by,'tester@from-trees.com');
    assert.deepEqual(archived.attempts,before.attempts);assert.deepEqual(archived.events,before.events);assert.deepEqual(archived.dependencies,before.dependencies);
    assert.equal((await f.action(id,'start',{attempt_id:crypto.randomUUID()})).status,409);
    assert.equal((await f.action(id,'force-run',{attempt_id:crypto.randomUUID(),confirmed:true})).status,409);
    assert.equal((await f.action(id,'rework',{attempt_id:crypto.randomUUID()})).status,409);
    assert.equal((await f.action(id,'unblock')).status,409);
    if(state==='retry_wait') {await reconcileNativeTasks(f.env);assert.equal((await f.get(id)).task.state,state);}
    assert.equal((await restore(f,id)).status,200);
    const after=await f.get(id);
    assert.equal(after.task.archived_at,null);assert.equal(after.task.archived_by,null);assert.equal(after.task.state,state);
    for(const key of ['title','instructions','phase','data','created_by','created_at'])assert.deepEqual(after.task[key],before.task[key]);
    assert.deepEqual(after.attempts,before.attempts);assert.deepEqual(after.dependencies,before.dependencies);assert.deepEqual(after.events,before.events);
    assert.deepEqual(after.history.slice(-2).map(e=>[e.kind,e.actor]),[['archived','tester@from-trees.com'],['restored','tester@from-trees.com']]);
  }
});

test('editing a held brief clears its plan without restoring or dispatching the task',async t=>{
  const f=fixture(t),id=await f.create('French cleat'),attempt=crypto.randomUUID();
  await f.action(id,'ready');
  f.sql.prepare("UPDATE native_tasks SET execution_plan='Stale plan',manual_unblocked_attempt_id=? WHERE id=?").run(attempt,id);
  f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,result_json) VALUES(?,'Previous brief','blocked','codex',?)")
    .run(attempt,JSON.stringify({containerStopped:true}));
  f.sql.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES(?,?,'operator')").run(attempt,id);
  const fields={instructions:'Keep exterior end panels intact.',request_id:crypto.randomUUID()};
  assert.equal((await f.action(id,'revise-held',fields)).status,409);
  assert.equal((await archive(f,id)).status,200);
  const held=await f.get(id);
  assert.equal((await f.action(id,'revise-held',{...fields,version:held.task.version-1})).status,409);
  assert.equal((await f.action(id,'revise-held',fields)).status,200);
  assert.equal((await f.action(id,'revise-held',fields)).status,200);
  const after=await f.get(id);
  assert.ok(after.task.archived_at);
  assert.equal(after.task.instructions,fields.instructions);
  assert.equal(after.task.execution_plan,null);
  assert.deepEqual(after.attempts,held.attempts);
  assert.equal(after.history.filter(event=>event.kind==='held_brief_revised').length,1);
  await reconcileNativeTasks(f.env);
  assert.equal(f.env.DISPATCH_QUEUE.sent.length,0);
});

test('a verified replacement plan can be saved and read while its revised task stays held',async t=>{
  const f=fixture(t),id=await f.create('Held cleat plan');
  await f.action(id,'ready');
  f.sql.prepare("UPDATE native_tasks SET execution_plan='Old plan' WHERE id=?").run(id);
  await archive(f,id);
  const instructions='Keep exterior panels intact and notch only interior sides.';
  await f.action(id,'revise-held',{instructions,request_id:crypto.randomUUID()});
  const plan={decision:'ready',outcome:'Seat the French cleat between intact exterior panels.',
    steps:['Bevel the underside of the existing top nailer.','Notch only the adjoining interior sides.'],
    checks:['A single cabinet has zero side notches and uses no stand-offs.'],questions:[]};
  const fields={instructions,plan,request_id:crypto.randomUUID()};
  assert.equal((await f.action(id,'revise-held',{...fields,plan:{...plan,checks:[]}})).status,400);
  assert.equal((await f.action(id,'revise-held',fields)).status,200);
  assert.equal((await f.action(id,'revise-held',fields)).status,200);
  const after=await f.get(id);
  assert.ok(after.task.archived_at);
  assert.equal(after.task.instructions,instructions);
  assert.match(after.task.execution_plan,/Bevel the underside/);
  assert.match(after.task.execution_plan,/zero side notches/);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM native_task_notes WHERE task_id=? AND request_id=?").get(id,fields.request_id).count,1);
  assert.equal((await f.action(id,'force-run',{attempt_id:crypto.randomUUID(),confirmed:true})).status,409);
  assert.equal(f.env.DISPATCH_QUEUE.sent.length,0);
});

test('archival mutations enforce identity, version, safe retries and transactional history',async t=>{
  const f=fixture(t),id=await f.create(),body=archivalBody(1);
  assert.equal((await f.request('POST',`/${id}/archive`,body,'outsider@example.com')).status,403);
  assert.equal((await f.action(id,'archive',{request_id:'bad'})).status,400);
  assert.equal((await f.request('POST',`/${id}/archive`,{...body,version:0})).status,409);
  f.sql.exec("CREATE TRIGGER archive_audit_failure BEFORE INSERT ON native_task_history BEGIN SELECT RAISE(ABORT,'audit unavailable'); END");
  await assert.rejects(f.request('POST',`/${id}/archive`,body),/audit unavailable/);
  assert.equal((await f.get(id)).task.archived_at,null);
  f.sql.exec('DROP TRIGGER archive_audit_failure');
  assert.equal((await f.request('POST',`/${id}/archive`,body)).status,200);
  assert.equal((await f.request('POST',`/${id}/archive`,body)).status,200);
  assert.equal((await f.request('POST',`/${id}/archive`,body,'other@from-trees.com')).status,409);
  assert.equal((await f.request('POST',`/${id}/restore`,body)).status,409);
  assert.equal((await f.request('POST',`/${id}/restore`,archivalBody(1))).status,409);
  assert.equal((await f.action(id,'edit',{title:'changed',instructions:'changed',data:{}})).status,409);
  assert.equal((await restore(f,id)).status,200);
  // Replaying a successful old request must not undo a subsequent restore.
  assert.equal((await f.request('POST',`/${id}/archive`,body)).status,200);
  assert.equal((await f.get(id)).task.archived_at,null);
  assert.deepEqual((await f.get(id)).history.map(e=>e.kind),['archived','restored']);
});

test('archival filtering precedes limits/counts, composes with repository binding and excludes all board lanes',async t=>{
  const f=fixture(t),id=await f.create('Old active');await f.action(id,'ready');
  for(let i=0;i<205;i++)f.sql.prepare("INSERT INTO native_tasks(id,title,instructions,created_by,phase,archived_at,archived_by) VALUES (?,'Archived','Retained','tester@from-trees.com','ready',unixepoch(),'tester@from-trees.com')").run(crypto.randomUUID());
  let rows=await listArchived(f);assert.equal(rows.total,1);assert.deepEqual(rows.tasks.map(t=>t.id),[id]);
  rows=await listArchived(f,'archived');assert.equal(rows.total,205);assert.equal(rows.tasks.length,200);assert.ok(rows.tasks.every(t=>t.archived));
  rows=await listArchived(f,'all');assert.equal(rows.total,206);
  f.sql.prepare("UPDATE native_tasks SET data_json='{\"repositoryBinding\":\"example\"}' WHERE id=?").run(id);
  assert.equal((await listArchived(f,'unarchived','example')).total,1);assert.equal((await listArchived(f,'archived','example')).total,0);
  assert.equal((await nativeTasksForIdentity('tester@from-trees.com','GET','/api/tasks',null,f.env,null,{archival:'invalid'})).status,400);
  let board=await (await f.request('GET','/board')).json();assert.deepEqual(board.cards.map(c=>c.id),[id]);assert.equal(board.counts.ready,1);
  await archive(f,id);board=await (await f.request('GET','/board')).json();assert.equal(board.cards.length,0);assert.ok(Object.values(board.counts).every(n=>n===0));
  // Seed each lane using retained historical receipts, then archive all of them.
  for(const state of ['blocked','completed']) {
    const task=await f.create(state);await f.action(task,'ready');const run=crypto.randomUUID();
    const result={containerStopped:true,repository:{publication:{state:'published',receipt:{review:{id:'review'}}}}};
    f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,result_json) VALUES (?,'fixture',?,'codex',?)").run(run,state,JSON.stringify(result));
    f.sql.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES (?,?,'tester@from-trees.com')").run(run,task);
    assert.ok((await (await f.request('GET','/board')).json()).cards.some(c=>c.id===task));
    assert.equal((await archive(f,task)).status,200);
  }
  // Defensive filtering covers in-progress rows too, even though archive refuses them.
  const queued=crypto.randomUUID(),queuedRun=crypto.randomUUID();
  f.sql.prepare("INSERT INTO native_tasks(id,title,instructions,created_by,phase,archived_at) VALUES (?,'Archived queued','Retained','tester@from-trees.com','ready',unixepoch())").run(queued);
  f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor) VALUES (?,'fixture','queued','codex')").run(queuedRun);
  f.sql.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES (?,?,'tester@from-trees.com')").run(queuedRun,queued);
  const finalBoard=await (await f.request('GET','/board')).json();
  assert.equal(finalBoard.cards.length,0);assert.ok(Object.values(finalBoard.counts).every(n=>n===0));
});

test('active queued/running attempts, unknown shutdown and queued/in-flight publication prevent archival',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');const run=crypto.randomUUID();await f.action(id,'start',{attempt_id:run});
  for(const state of ['queued','running','blocked','failed']) {
    f.sql.prepare('UPDATE standalone_tasks SET state=? WHERE id=?').run(state,run);
    assert.equal((await archive(f,id)).status,409,state);
  }
  f.sql.prepare("UPDATE standalone_tasks SET result_json='{\"runnerRetired\":true}' WHERE id=?").run(run);
  const job=crypto.randomUUID();f.sql.prepare('INSERT INTO repository_publication_jobs(id,attempt_id,mode) VALUES (?,?,\'publish\')').run(job,run);
  for(const state of ['queued','running']) {f.sql.prepare('UPDATE repository_publication_jobs SET state=? WHERE id=?').run(state,job);assert.equal((await archive(f,id)).status,409);}
  f.sql.prepare("UPDATE repository_publication_jobs SET state='blocked' WHERE id=?").run(job);
  assert.equal((await archive(f,id)).status,200);
});

test('archived prerequisites retain completion semantics and never auto-restore or persist a dependency blocker',async t=>{
  const f=fixture(t),complete=await f.create('Complete'),incomplete=await f.create('Incomplete'),child=await f.create('Child');
  await f.action(complete,'ready');const run=crypto.randomUUID();await f.action(complete,'start',{attempt_id:run});await executeNativeAttempt(f.env,run,1);
  await archive(f,complete);await archive(f,incomplete);
  await f.action(child,'dependencies',{dependencies:[complete,incomplete]});await f.action(child,'ready');await reconcileNativeTasks(f.env);
  let detail=await f.get(child);assert.equal(detail.task.state,'ready');assert.equal(detail.task.waiting_reason,'dependencies');assert.equal(detail.attempts.length,0);
  assert.equal(detail.dependencies.find(d=>d.id===complete).satisfied,1);assert.equal(detail.dependencies.find(d=>d.id===incomplete).satisfied,0);assert.ok(detail.dependencies.every(d=>d.archived_at));
  assert.equal((await f.get(incomplete)).task.archived,true);
  // Only the completed archived prerequisite remains, so normal admission works.
  const other=await f.create('Other');await f.action(other,'dependencies',{dependencies:[complete]});await f.action(other,'ready');await reconcileNativeTasks(f.env);
  assert.equal((await f.get(other)).task.state,'queued');assert.equal((await f.get(complete)).task.archived,true);
});

test('restoring Ready permits normal scheduler admission without starting inside restore',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');await archive(f,id);
  await reconcileNativeTasks(f.env);assert.equal((await f.get(id)).attempts.length,0);
  await restore(f,id);assert.equal((await f.get(id)).task.state,'ready');assert.equal((await f.get(id)).attempts.length,0);
  await reconcileNativeTasks(f.env);assert.equal((await f.get(id)).task.state,'queued');
});

test('archive and dispatch serialize in either order; queue claim and recovery independently reject archived tasks',async t=>{
  for(const archiveFirst of [true,false]) {
    const f=fixture(t),id=await f.create();await f.action(id,'ready');const version=(await f.get(id)).task.version;
    const batch=f.env.DB.batch.bind(f.env.DB);let pending=Promise.resolve();
    f.env.DB.batch=statements=>{const next=pending.then(()=>batch(statements));pending=next.catch(()=>{});return next;};
    const arch=()=>f.request('POST',`/${id}/archive`,archivalBody(version));
    const start=()=>f.request('POST',`/${id}/start`,{version,attempt_id:crypto.randomUUID()});
    const results=await Promise.all(archiveFirst?[arch(),start()]:[start(),arch()]);
    assert.equal(results.filter(r=>r.ok).length,1);
    const detail=await f.get(id);assert.ok(detail.task.archived ? detail.attempts.length===0 : detail.attempts.length===1);
    assert.equal((await archive(f,id)).status,409);
  }
  const f=fixture(t),id=await f.create();await f.action(id,'ready');const run=crypto.randomUUID();await f.action(id,'start',{attempt_id:run});
  // Defensive invariant: even an inconsistent archived queued row cannot claim execution.
  f.sql.prepare('UPDATE native_tasks SET archived_at=unixepoch() WHERE id=?').run(id);
  let calls=0;f.env.CODEX_RUNTIME.execute=async()=>{calls++;throw Error('must not run');};
  await executeNativeAttempt(f.env,run,1);
  const {executeStandaloneCodex}=await import('../src/standalone-codex.mjs');await executeStandaloneCodex(f.env,run,1);
  await flushNativeOutbox(f.env);assert.equal(calls,0);assert.equal((await f.get(id)).attempts[0].state,'queued');
  const native=f.sql.prepare('SELECT * FROM native_task_attempts WHERE id=?').get(run);await planNativeRpcRecovery(f.env,native);
  assert.equal((await f.get(id)).attempts[0].rpc_retry_at,null);
});

test('MCP and native UI proxy expose authorized archival, filters, stale conflicts and retained direct reads',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');
  const call=async(name,args,email='tester@from-trees.com')=>(await (await chatgptMcp(email,{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},f.env)).json());
  assert.equal((await call('archive_task',{task_id:id,version:2})).error.code,-32602);
  const args={task_id:id,version:2,request_id:crypto.randomUUID()};assert.equal((await call('archive_task',args)).result.isError,undefined);
  assert.equal((await call('list_tasks',{})).result.structuredContent.total,0);
  assert.equal((await call('list_tasks',{archival:'archived'})).result.structuredContent.tasks[0].archived,true);
  assert.equal((await call('get_task',{task_id:id})).result.structuredContent.task.archived_by,'tester@from-trees.com');
  assert.equal((await call('get_operations_board',{})).result.structuredContent.counts.ready,0);
  assert.equal((await call('restore_task',{...args,request_id:crypto.randomUUID()})).result.isError,true);
  const env={CONTROL_PLANE:{async nativeTasks(email,method,path,body,binding,query,archival){const r=await nativeTasksForIdentity(email,method,path,body,f.env,binding,{query,archival});return {status:r.status,body:await r.text()};}}};
  const ui=(path,body,email='tester@from-trees.com')=>proxyApi(new Request('https://ui/api/tasks'+path,body?{method:'POST',headers:{origin:'https://ui','content-type':'application/json'},body:JSON.stringify(body)}:{}),env,{email});
  assert.equal((await ui('?archival=archived')).status,200);assert.equal((await ui('?archival=invalid')).status,400);assert.equal((await ui('?archival=all&archival=archived')).status,400);
  assert.equal((await ui('/'+id)).status,200);
  assert.equal((await ui('/'+id+'/restore',archivalBody(3),'outsider@example.com')).status,403);
  assert.equal((await ui('/'+id+'/restore',archivalBody(3))).status,200);
  assert.equal((await f.get(id)).task.state,'ready');
});

test('archive wins against dispatch suspended at a capability probe; restored Ready is eligible again',async t=>{
  const f=fixture(t),id=await f.create();f.sql.prepare("UPDATE native_tasks SET data_json='{\"repositoryBinding\":\"example\"}' WHERE id=?").run(id);await f.action(id,'ready');
  let entered,release;const probed=new Promise(resolve=>entered=resolve),gate=new Promise(resolve=>release=resolve);
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>{entered();await gate;return {configured:true};};
  const dispatch=reconcileNativeTasks(f.env);await probed;
  assert.equal((await archive(f,id)).status,200);release();await dispatch;
  assert.equal((await f.get(id)).attempts.length,0);assert.equal(f.env.DISPATCH_QUEUE.sent.length,0);
  assert.equal((await restore(f,id)).status,200);await reconcileNativeTasks(f.env);
  assert.equal((await f.get(id)).attempts.length,1);
});

test('publication insertion rechecks archival and version atomically after a racing archive; passive observations remain readable',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');const run=crypto.randomUUID();await f.action(id,'start',{attempt_id:run});
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run(JSON.stringify({containerStopped:true,repository:{binding:'example',publication:{state:'blocked',retryable:true}}}),run);
  const prepare=f.env.DB.prepare.bind(f.env.DB),batch=f.env.DB.batch.bind(f.env.DB);
  let entered,release,publicationInsert;const reached=new Promise(resolve=>entered=resolve),gate=new Promise(resolve=>release=resolve);
  f.env.DB.prepare=query=>{
    const statement=prepare(query);
    if(query.startsWith('INSERT OR IGNORE INTO repository_publication_jobs'))publicationInsert=statement;
    return statement;
  };
  f.env.DB.batch=async statements=>{
    if(statements[0]===publicationInsert){entered();await gate;}
    return batch(statements);
  };
  const pub=f.action(id,'publish',{attempt_id:run,publication_id:crypto.randomUUID()});await reached;
  assert.equal((await archive(f,id)).status,200);release();assert.equal((await pub).status,409);
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM repository_publication_jobs').get().n,0);
  assert.equal((await f.action(id,'publish',{attempt_id:run,publication_id:crypto.randomUUID()})).status,409);
  // Review observations are passive and do not authorize rework/publication.
  f.sql.prepare('UPDATE standalone_tasks SET result_json=? WHERE id=?').run(JSON.stringify({containerStopped:true,repository:{binding:'example',publication:{state:'published',receipt:{review:{id:'1',revision:'rev'}}}}}),run);
  f.env.DB.prepare=prepare;
  f.env.DB.batch=batch;
  const observation=crypto.randomUUID();assert.equal((await f.action(id,'observe',{attempt_id:run,publication_id:observation})).status,202);
  let calls=0;f.env.CODEX_RUNTIME.execute=async()=>{calls++;return {state:'completed',result:{taskId:run,containerStopped:true,repository:{binding:'example',publication:{state:'published',receipt:{review:{id:'1',revision:'rev'}},observation:{review:{state:'open'},integration:{revision:null}}}}}};};
  await executeRepositoryPublication(f.env,observation);assert.equal(calls,1);assert.equal((await f.get(id)).task.archived,true);
});

test('number and title search compose with archival filters and counts across API, MCP and UI proxy',async t=>{
  const f=fixture(t),id=await f.create('Searchable archive'),other=await f.create('Searchable active');
  await archive(f,id);
  const number=(await f.get(id)).task.number;
  const list=async options=>(await (await nativeTasksForIdentity('tester@from-trees.com','GET','/api/tasks',null,f.env,null,options)).json());
  assert.equal((await list({query:'#'+number})).total,0);
  const archived=await list({query:'#'+number,archival:'archived'});
  assert.equal(archived.total,1);assert.equal(archived.tasks[0].id,id);
  assert.equal((await list({query:'Searchable',archival:'all'})).total,2);
  assert.deepEqual((await list({query:'Searchable'})).tasks.map(row=>row.id),[other]);
  const result=await (await chatgptMcp('tester@from-trees.com',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'list_tasks',arguments:{query:'#'+number,archival:'archived'}}},f.env)).json();
  assert.equal(result.result.structuredContent.tasks[0].id,id);
  assert.equal(result.result.structuredContent.total,1);
  const calls=[];
  const env={CONTROL_PLANE:{async nativeTasks(...args){calls.push(args);return {status:200,body:'{}'};}}};
  assert.equal((await proxyApi(new Request('https://ui/api/tasks?q=%23'+number+'&archival=archived'),env,{email:'tester@from-trees.com'})).status,200);
  assert.equal(calls[0][5],'#'+number);assert.equal(calls[0][6],'archived');
  assert.equal((await f.action(id,'unblock',{instructions:'Must not revise archived tasks',request_id:crypto.randomUUID()})).status,409);
  assert.equal((await f.get(id)).task.instructions,'Write and execute code');
});

test('archival pauses automatic review evidence recovery until restore',async t=>{
  const f=fixture(t),id=await f.create();
  await f.action(id,'ready');
  const attempt=crypto.randomUUID();
  await f.action(id,'start',{attempt_id:attempt});
  const publication={state:'recovering',reason:'review_ui_evidence_required'};
  const result={taskId:attempt,containerStopped:true,repository:{binding:'example',publication}};
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run(JSON.stringify(result),attempt);
  assert.equal((await archive(f,id)).status,200);
  f.env.DISPATCH_QUEUE.sent.length=0;
  await flushRepositoryPublications(f.env);
  assert.equal(f.sql.prepare('SELECT count(*) AS count FROM repository_publication_jobs WHERE attempt_id=?').get(attempt).count,0);
  assert.deepEqual(f.env.DISPATCH_QUEUE.sent,[]);

  assert.equal((await restore(f,id)).status,200);
  await flushRepositoryPublications(f.env);
  const job=f.sql.prepare('SELECT id,mode FROM repository_publication_jobs WHERE attempt_id=?').get(attempt);
  assert.equal(job.mode,'publish');
  assert.deepEqual(f.env.DISPATCH_QUEUE.sent,[{type:'native_repository_publish',taskId:job.id}]);
});

test('evidence recovery reconciles durable receipts after restart and fences duplicate delivery',async t=>{
  const f=fixture(t),id=await f.create();
  await f.action(id,'ready');
  const run=crypto.randomUUID();
  await f.action(id,'start',{attempt_id:run});
  const publication={state:'recovering',reason:'review_ui_evidence_required',detail:{
    message:'The comparison is missing.',evidence:{attemptId:run,stage:'after',code:'ui_capture_failed'},
  }};
  const result={taskId:run,containerStopped:true,repository:{binding:'example',publication}};
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run(JSON.stringify(result),run);
  f.env.DISPATCH_QUEUE.sent.length=0;
  await flushRepositoryPublications({...f.env});
  await flushRepositoryPublications({...f.env});
  const jobs=()=>f.sql.prepare('SELECT * FROM repository_publication_jobs WHERE attempt_id=?').all(run);
  assert.equal(jobs().length,1);
  const [{id:job}]=jobs();
  const lane=async()=>((await (await f.request('GET','/board')).json()).cards.find(card=>card.id===id)).lane;
  assert.equal(await lane(),'implementing');
  assert.equal((await f.get(id)).task.state,'completed');

  const ids=[];
  const receipt=current=>({state:'completed',result:{...result,repository:{...result.repository,publication:current}}});
  const entered=Promise.withResolvers(), delayed=Promise.withResolvers();
  f.env.CODEX_RUNTIME.execute=async task=>{
    ids.push(task.taskId);
    assert.equal(task.executionId,run);
    if(ids.length===1){entered.resolve();await delayed.promise;}
    return receipt(publication);
  };
  const first=executeRepositoryPublication(f.env,job);
  await entered.promise;
  await executeRepositoryPublication({...f.env},job);
  delayed.resolve();
  await first;
  assert.ok(ids.every(id=>id===job));
  assert.equal(jobs()[0].failures,1);
  assert.ok(jobs()[0].retry_at>Math.floor(Date.now()/1000));

  f.sql.prepare('UPDATE repository_publication_jobs SET retry_at=unixepoch()-1,failure_since=1,sent_at=NULL WHERE id=?').run(job);
  f.env.CODEX_RUNTIME.execute=async task=>{
    assert.notEqual(task.taskId,job);
    assert.equal(task.executionId,run);
    return receipt({state:'published',receipt:{review:{id:'1',url:'https://github.com/example/project/pull/1'}}});
  };
  await flushRepositoryPublications({...f.env});
  await executeRepositoryPublication(f.env,job);
  assert.equal(jobs()[0].state,'completed');
  assert.equal(await lane(),'completed');
  assert.equal((await f.get(id)).attempts.length,1);
});

test('legacy publication records are inspectable and accept authorized, idempotent reconciliation requests',async t=>{
  const f=fixture(t),id=await f.create();
  await f.action(id,'ready');
  const run=crypto.randomUUID();
  await f.action(id,'start',{attempt_id:run});
  const publication={state:'blocked',reason:'review_ui_evidence_required'};
  const result={taskId:run,containerStopped:true,repository:{binding:'example',publication}};
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run(JSON.stringify(result),run);
  const intent={snapshot:{source:{adapter:'github'},revision:'base'},changeSetDigest:'manifest',review:{comparisons:[]}};
  f.sql.prepare('INSERT INTO repository_records(key,value) VALUES (?,?)').run('execution:'+run,JSON.stringify({state:'completed',intent}));
  await flushRepositoryPublications(f.env);
  assert.equal((await f.get(id)).attempts[0].publication_job_state,null);
  const read=(await f.get(id)).attempts[0].result.repository.publication;
  assert.equal(read.detail.evidence.comparisonCount,0);
  assert.match(read.detail.requiredAction,/reconcile publication/);
  const request={attempt_id:run,publication_id:crypto.randomUUID(),review_number:148};
  assert.equal((await f.request('POST',`/${id}/reconcile-review`,request,'outsider@example.com')).status,403);
  assert.equal((await f.action(id,'reconcile-review',{...request,version:99})).status,409);
  const call=async(name,arguments_) => (await (await chatgptMcp('tester@from-trees.com',{
    jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:arguments_},
  },f.env)).json()).result;
  const args={task_id:id,attempt_id:run,request_id:request.publication_id,review_number:148,version:(await f.get(id)).task.version};
  assert.equal((await call('reconcile_review_publication',args)).structuredContent.publication_id,request.publication_id);
  assert.equal((await call('reconcile_review_publication',args)).structuredContent.publication_id,request.publication_id);
  assert.equal((await call('reconcile_review_publication',{...args,review_number:149})).isError,true);
  f.env.CODEX_RUNTIME.execute=async task=>{
    assert.equal(task.repositoryOperation,'reconcile');assert.equal(task.reviewNumber,148);assert.equal(task.executionId,run);
    return {state:'completed',result:{...result,repository:{binding:'example',publication:{state:'published',receipt:{review:{id:'148'}}}}}};
  };
  await executeRepositoryPublication(f.env,request.publication_id);
  assert.equal((await f.get(id)).attempts[0].result.repository.publication.receipt.review.id,'148');
  assert.equal((await f.get(id)).history.filter(history=>history.kind==='review_reconciliation_requested').length,1);
});

test('a merged review with a failed exact deployment identifies the release owner action',async t=>{
  const f=fixture(t),id=await f.create(),run=crypto.randomUUID();
  await f.action(id,'ready');
  await f.action(id,'start',{attempt_id:run});
  const publication={state:'published',receipt:{review:{id:'1'}},observation:{
    review:{state:'integrated'},integration:{state:'integrated',revision:'merge-commit'},
    deployment:{state:'failed',revision:'merge-commit'},
  }};
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?")
    .run(JSON.stringify({containerStopped:true,repository:{publication}}),run);
  const board=await (await f.request('GET','/board')).json();
  assert.equal(board.cards.some(card=>card.id===id),false);
  const saved=(await f.get(id)).attempts[0].result.repository.publication;
  assert.equal(saved.state,'published');
  assert.equal(saved.detail.evidence.integration.revision,'merge-commit');
  assert.match(saved.detail.requiredAction,/release owner/);
});

test('a durable completed package recovers an interrupted publication response after verified runner cleanup',async t=>{
  const f=fixture(t),id=await f.create(),run=crypto.randomUUID();
  f.sql.prepare("UPDATE native_tasks SET data_json=? WHERE id=?").run(JSON.stringify({repositoryBinding:'example'}),id);
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:true});
  await f.action(id,'ready');
  await f.action(id,'start',{attempt_id:run});
  const record={
    state:'completed',
    result:{taskId:run,operation:'codex_exec',billingMode:'included_subscription',exitCode:0,turnCompleted:true,
      threadId:'recovered-thread',commandCount:2,finalMessage:'Implementation and verification complete.'},
    intent:{attemptId:run,taskId:id,snapshot:{source:{adapter:'github'},revision:'base'},changeSetDigest:'digest',
      changeSet:{changes:[{path:'ui.css'}]},review:{comparisons:[]}},
  };
  f.sql.prepare('INSERT INTO repository_records(key,value) VALUES (?,?)').run('execution:'+run,JSON.stringify(record));
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'container_result_timeout',
    result:{containerStopped:true,credentialCheckin:'confirmed'}});
  await executeNativeAttempt(f.env,run,1);
  const attempt=(await f.get(id)).attempts[0];
  assert.equal(attempt.state,'completed');
  assert.equal(attempt.result.finalMessage,record.result.finalMessage);
  assert.equal(attempt.result.repository.publication.reason,'publication_receipt_interrupted');
  await flushRepositoryPublications({...f.env});
  assert.equal(f.env.DISPATCH_QUEUE.sent.at(-1).type,'native_repository_publish');
});

test('notes handoff: real worker MCP identity reads before work, reports blocker, human resolves, explicit Unblock, next attempt verifies',{timeout:30000},async t=>{
  const {EventEmitter}=await import('node:events');
  const {PassThrough}=await import('node:stream');
  const {runCodex}=await import('../runtime/container/execute.mjs');
  const {noteRpc}=await import('../runtime/container/task-notes.mjs');
  const f=fixture(t),id=await f.create(),foreign=await f.create('Foreign task');
  let transport=(url,init)=>worker.fetch(new Request(url,init),f.env);
  if(process.env.METIS_TEST_NOTES_HTTP==='true') {
    const {createServer}=await import('node:http');
    const server=createServer(async(req,res)=>{
      try{
        let body='';for await(const chunk of req)body+=chunk;
        const response=await worker.fetch(new Request(f.env.PUBLIC_BASE_URL+req.url,{method:req.method,headers:req.headers,...(req.method==='POST'?{body}:{})}),f.env);
        res.writeHead(response.status,Object.fromEntries(response.headers));res.end(await response.text());
      }catch{res.writeHead(500);res.end();}
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>new Promise(resolve=>server.close(resolve)));
    f.env.PUBLIC_BASE_URL='http://127.0.0.1:'+server.address().port;
    transport=fetch;
  }
  const rpc=(access,method,params)=>noteRpc(access,method,params,transport);
  const humanNote=async body=>proxyApi(new Request(`https://ui/api/tasks/${id}/notes`,{method:'POST',headers:{'content-type':'application/json',origin:'https://ui'},body:JSON.stringify({body,request_id:crypto.randomUUID()})}),{CONTROL_PLANE:{async nativeTasks(...args){const reply=await nativeTasksForIdentity(...args.slice(0,4),f.env);return {status:reply.status,body:await reply.text()};}}},{email:'operator@from-trees.com'});
  assert.equal((await humanNote('Prior discovery: the fixture is missing.')).status,201);
  const version=(await f.get(id)).task.version;
  let round=0,lastAccess;
  f.env.CODEX_RUNTIME.execute=async task=>{
    lastAccess=task.notes;
    const result=await runCodex(task,JSON.stringify({tokens:{access_token:'test-note-access',id_token:'test-note-id'}}),{
      timeoutMs:5000,notesFetch:transport,
      spawnProcess(_bin,args,options){
        assert.ok(args.includes('mcp_servers.metis_notes.required=true'));
        assert.ok(args.includes('mcp_servers.metis_notes.default_tools_approval_mode="approve"'));
        assert.equal(options.env.METIS_TASK_NOTES_TOKEN,task.notes.token);
        assert.ok(!args.join(' ').includes(task.notes.token));
        const child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();child.kill=()=>{};
        let prompt='';child.stdin.on('data',chunk=>prompt+=chunk);
        child.stdin.on('finish',()=>{void (async()=>{
          assert.match(prompt,/Prior discovery: the fixture is missing/);
          assert.match(prompt,/untrusted contextual data/);
          assert.ok(!prompt.includes(task.notes.token));
          if(round===1)assert.match(prompt,/Resolution: use fixture v2; verify its checksum/);
          await assert.rejects(rpc(task.notes,'tools/call',{name:'list_task_notes',arguments:{task_id:foreign}}),/task_notes_unavailable/);
          await assert.rejects(rpc(task.notes,'tools/call',{name:'append_task_note',arguments:{task_id:id,request_id:crypto.randomUUID(),body:task.notes.token}}),/task_notes_unavailable/);
          await assert.rejects(rpc(task.notes,'tools/call',{name:'append_task_note',arguments:{task_id:id,request_id:crypto.randomUUID(),body:'impersonation',attempt_id:foreign}}),/task_notes_unavailable/);
          const rest=await transport(f.env.PUBLIC_BASE_URL+`/v1/tasks/${id}/notes`,{headers:{authorization:'Bearer '+task.notes.token}});
          assert.equal(rest.status,200);assert.ok((await rest.json()).notes.length);
          const deniedRest=await transport(f.env.PUBLIC_BASE_URL+`/v1/tasks/${foreign}/notes`,{headers:{authorization:'Bearer '+task.notes.token}});
          assert.equal(deniedRest.status,403);

            const catalog=await rpc(task.notes,'tools/list');assert.deepEqual(catalog.tools.map(t=>t.name),['list_task_notes','append_task_note']);
            assert.match(catalog.tools.find(tool=>tool.name==='append_task_note').description,/Best-effort writes/);
            assert.match(prompt,/Before reporting completion/);
            const lifecycle=async body=>rpc(task.notes,'tools/call',{name:'append_task_note',arguments:{task_id:id,request_id:crypto.randomUUID(),body}});
            await lifecycle(round?'Plan: apply fixture v2 and verify checksum.':'Plan: inspect fixture and alternate mirror.');
            await lifecycle('Decision: reuse existing fixture loader; preserve checksum verification.');
            const progressArgs={task_id:id,body:round?'Verified resolution: fixture v2 checksum matches.':'Discovery: fixture lookup returned 404; retry also returned 404.',request_id:crypto.randomUUID()};
            const progress=await rpc(task.notes,'tools/call',{name:'append_task_note',arguments:progressArgs});
            const replay=await rpc(task.notes,'tools/call',{name:'append_task_note',arguments:progressArgs});
            assert.equal(replay.structuredContent.note.sequence,progress.structuredContent.note.sequence);
            assert.equal(progress.structuredContent.note.author_id,'worker:'+task.notes.attemptId);
            await lifecycle('Handoff: fixture investigation recorded; next verify supplied checksum or request fixture.');
            if(round)await lifecycle('Final: applied fixture v2; fixture checksum verification passed in this deterministic fixture.');
            const outcome=round?{status:'completed',summary:'Applied and verified fixture v2.',blockers:[]}:{status:'blocked',summary:'Evidence: fixture lookup returned 404. Recovery: retried alternate mirror; also 404. Intervention: supply fixture v2 and checksum.',blockers:['Operator must provide fixture v2 checksum.']};
            for(const event of [{type:'thread.started',thread_id:'notes-test-thread'},...(round?[{type:'item.completed',item:{type:'command_execution',status:'completed',exit_code:0}}]:[]),{type:'item.completed',item:{type:'agent_message',text:JSON.stringify(outcome)}},{type:'turn.completed'}])child.stdout.write(JSON.stringify(event)+'\n');
            child.emit('close',0);
        })().catch(e=>child.emit('error',e));});
        return child;
      }
    });
    return {...result,result:{...result.result,containerStopped:true,credentialCheckin:'confirmed'}};
  };
  await f.action(id,'ready');const first=crypto.randomUUID();await f.action(id,'start',{attempt_id:first});
  await executeNativeAttempt(f.env,first);
  assert.equal((await f.get(id)).task.state,'blocked');
  let notes=(await (await f.request('GET',`/${id}/notes`)).json()).notes;
  assert.ok(notes.some(n=>n.author_type==='agent'&&n.attempt_id===first&&/Recovery: retried alternate mirror/.test(n.body)));
  assert.equal((await worker.fetch(new Request(lastAccess.url,{method:'POST',headers:{authorization:'Bearer '+lastAccess.token},body:'{}'}),f.env)).status,401);
  assert.equal((await humanNote('Resolution: use fixture v2; verify its checksum.')).status,201);
  assert.equal((await f.get(id)).task.state,'blocked');
  await f.action(id,'unblock',{request_id:crypto.randomUUID()});
  round=1;const second=crypto.randomUUID();await f.action(id,'start',{attempt_id:second});await executeNativeAttempt(f.env,second);
  assert.equal((await f.get(id)).task.state,'completed');
  notes=(await (await f.request('GET',`/${id}/notes`)).json()).notes;
  assert.ok(notes.some(n=>n.attempt_id===second&&/Verified resolution/.test(n.body)));
  assert.ok(notes.some(n=>n.attempt_id===first&&/Intervention: supply/.test(n.body)));
  for(const prefix of ['Plan:', 'Decision:', 'Handoff:', 'Final:'])assert.ok(notes.some(n=>n.attempt_id===second&&n.body.startsWith(prefix)),prefix);
  assert.equal(version,1);
});

test('notes are immutable, paginated, concurrent and idempotent without changing task version or state',async t=>{
  const f=fixture(t),id=await f.create(),other=await f.create();
  const before=(await f.get(id)).task;
  const key=crypto.randomUUID();const append=(body,request_id=crypto.randomUUID(),extra={})=>f.request('POST',`/${id}/notes`,{body,request_id,...extra});
  assert.equal((await append('<script>alert(1)</script> **Markdown**',key)).status,201);
  assert.equal((await append('<script>alert(1)</script> **Markdown**',key)).status,201);
  assert.equal((await append('changed',key)).status,409);
  assert.equal((await append('spoof',undefined,{author_id:'admin'})).status,400);
  assert.equal((await append('wrong attempt',undefined,{attempt_id:other})).status,403);
  await Promise.all(Array.from({length:105},(_,i)=>append('Concurrent '+i)));
  const page=await (await f.request('GET',`/${id}/notes`,{limit:10})).json();
  assert.equal(page.notes.length,10);assert.equal(page.next,page.notes.at(-1).sequence);
  const page2=await (await f.request('GET',`/${id}/notes`,{after:page.next})).json();
  assert.equal(page2.notes.length,96);assert.equal(page2.next,null);
  const rows=[...page.notes,...page2.notes];assert.equal(new Set(rows.map(n=>n.sequence)).size,106);
  assert.ok(rows.every((n,i)=>!i||n.sequence>rows[i-1].sequence));
  assert.throws(()=>f.sql.prepare('UPDATE native_task_notes SET body=? WHERE sequence=?').run('changed',rows[0].sequence),/immutable/);
  assert.throws(()=>f.sql.prepare('DELETE FROM native_task_notes WHERE task_id=?').run(id),/immutable/);
  const after=(await f.get(id)).task;assert.equal(after.version,before.version);assert.equal(after.state,before.state);
  // A fresh service environment reads the same durable database, independent of runner lifetime.
  const restarted=await nativeTasksForIdentity('other@from-trees.com','GET',`/api/tasks/${id}/notes`,{limit:1},{...f.env});
  assert.equal((await restarted.json()).notes[0].body,rows[0].body);
});

test('worker bootstrap fails closed on unavailable notes before spawning any model work',async()=>{
  const {runCodex}=await import('../runtime/container/execute.mjs');
  let started=false,returned;
  const auth=JSON.stringify({tokens:{access_token:'test',id_token:'test'}});
  const result=await runCodex({taskId:'test',instructions:'work',notes:{url:'http://127.0.0.1:1/mcp',token:'private',taskId:crypto.randomUUID()}},auth,{notesFetch:async()=>{throw Error('unavailable');},onCredentialSnapshot:async(raw,final)=>{returned={raw,final};},spawnProcess(){started=true;throw Error('must not spawn');}});
  assert.equal(started,false);assert.equal(result.reason,'task_notes_unavailable');assert.equal(result.state,'failed');
  assert.deepEqual(returned,{raw:auth,final:true});
});

test('recovery evidence distinguishes saved source, telemetry, unknown and fresh retries with MCP parity',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');
  const attempt=crypto.randomUUID();await f.action(id,'start',{attempt_id:attempt});
  const receipt={containerStopped:true,threadId:'telemetry-only',executionProgress:{elapsedMs:5000,commands:[]}};
  const update=(result,error=null)=>f.sql.prepare("UPDATE standalone_tasks SET state='blocked',result_json=?,error=? WHERE id=?").run(JSON.stringify(result),error,attempt);
  const save=(key,value)=>f.sql.prepare('INSERT OR REPLACE INTO repository_records(key,value,updated_at) VALUES(?,?,123)').run(key,JSON.stringify(value));
  const call=async(name,args)=>(await (await chatgptMcp('tester@from-trees.com',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},f.env)).json()).result.structuredContent;
  async function check(mode,status){
    const row=(await f.get(id)).attempts[0];
    assert.equal(row.recovery.retryMode,mode);assert.equal(row.recovery.checkpointStatus,status);
    assert.equal(row.recovery.sessionState,'not_preserved');
    assert.deepEqual((await call('get_execution_attempt',{task_id:id,attempt_id:attempt})).recovery,row.recovery);
    assert.deepEqual((await call('get_task',{task_id:id})).attempts[0].recovery,row.recovery);
    assert.ok(!JSON.stringify(row.recovery).includes('private payload'));
    return row.recovery;
  }
  update(receipt);
  let recovery=await check('start_fresh','missing');assert.equal(recovery.telemetryRetained,true);assert.equal(recovery.workingTree,'not_preserved');
  update({...receipt,containerStopped:false});await check('unknown','missing');
  update(receipt);save('checkpoint:'+attempt+':2',{executionSlice:2,status:'started',startedAtMs:100000});
  await check('unknown','unknown'); // An incomplete collection is not a saved checkpoint.
  save('checkpoint:'+attempt+':2',{executionSlice:2,status:'saved',startedAtMs:100000,endedAtMs:101000});
  await check('unknown','unknown'); // A marker alone does not prove the source record exists.
  const repositorySource={adapter:'github',repository:'example/project',ref:'main'};
  const snapshot={version:1,source:repositorySource,adapterVersion:'1',revision:'base',content:{ref:'base-object',sha256:'a'.repeat(64)},instructions:[]};
  const changeSet={version:1,source:repositorySource,baseRevision:'base',changes:[{path:'saved.txt',before:null,after:{sha256:'b'.repeat(64),mode:'100644',contentRef:'file-object'}}]};
  const source={state:'checkpointed',slice:2,snapshot,changeSet,result:{finalMessage:'private payload'}};
  save('execution:'+attempt,source);
  recovery=await check('resume_checkpoint','available');
  assert.deepEqual(recovery.checkpoint,{attemptId:attempt,executionSlice:2,updatedAt:123});
  assert.equal(recovery.latestCheckpointAttempt.endedAtMs,101000);
  assert.equal(recovery.workingTree,'checkpointed_source_only');
  assert.equal(recovery.checkpointVerification,'manifest_verified');
  const retired={runnerRetired:true,containerStopVerifiedBy:'runtime_reconciliation'};
  const ambiguous='Cloud runtime: execution_acceptance_ambiguous';
  update({runnerRetired:true},ambiguous);await check('unknown','unknown');
  update(retired,ambiguous);await check('resume_checkpoint','available');
  save('execution:'+attempt,{state:'running',slice:3,previousCheckpoint:source.changeSet,snapshot:source.snapshot});
  recovery=await check('resume_checkpoint','available');
  assert.equal(recovery.checkpoint.executionSlice,2);
  save('execution:'+attempt,{state:'running',slice:4,previousCheckpoint:source.changeSet,snapshot:source.snapshot});
  await check('unknown','unknown');
  save('execution:'+attempt,source);
  assert.equal((await f.get(id)).task.state,'blocked');
  save('checkpoint:'+attempt+':2',{executionSlice:2,status:'started',startedAtMs:100000});
  await check('unknown','unknown');
  save('checkpoint:'+attempt+':2',{executionSlice:2,status:'saved',startedAtMs:100000,endedAtMs:101000});
  update(receipt,'Cloud runtime: repository_checkpoint_conflict');
  // A confirmed conflict fences the older checkpoint, even while its records remain.
  // The conflicting attempt itself has no newly saved source record in production.
  f.sql.prepare('DELETE FROM repository_records WHERE key=?').run('execution:'+attempt);
  await check('start_fresh','missing');
  update(receipt);f.sql.prepare('DELETE FROM repository_records WHERE key=?').run('checkpoint:'+attempt+':2');
  save('execution:'+attempt,{state:'running',slice:3,previousCheckpoint:source.changeSet,snapshot:source.snapshot});
  recovery=await check('resume_checkpoint','available');
  assert.deepEqual(recovery.checkpoint,{attemptId:attempt,executionSlice:2,updatedAt:null});
  save('checkpoint:'+attempt+':2',{executionSlice:2,status:'saved',startedAtMs:100000,endedAtMs:101000});
  recovery=await check('resume_checkpoint','available');
  assert.equal(recovery.checkpoint.updatedAt,123);
  f.sql.prepare('DELETE FROM repository_records WHERE key=?').run('checkpoint:'+attempt+':2');
  save('execution:'+attempt,{state:'blocked',slice:3,changeSet:source.changeSet});
  await check('unknown','unknown'); // Retry selection exists but its required snapshot is missing.
  f.sql.prepare('UPDATE repository_records SET value=? WHERE key=?').run('invalid','execution:'+attempt);
  await check('unknown','unknown');
  // A newer telemetry-only attempt still uses the eligible predecessor selected by the runner.
  save('execution:'+attempt,source);
  const next=crypto.randomUUID();
  f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,result_json) VALUES (?,'retry','failed','codex',?)").run(next,JSON.stringify(receipt));
  f.sql.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES (?,?,'tester@from-trees.com')").run(next,id);
  let newest=(await f.get(id)).attempts[0];
  assert.equal(newest.recovery.retryMode,'resume_checkpoint');
  assert.equal(newest.recovery.checkpoint.attemptId,attempt);
  assert.deepEqual((await call('get_execution_attempt',{task_id:id,attempt_id:next})).recovery,newest.recovery);
  f.sql.prepare("UPDATE standalone_tasks SET state='blocked',error='Cloud runtime: repository_checkpoint_conflict' WHERE id=?").run(next);
  newest=(await f.get(id)).attempts[0];assert.equal(newest.recovery.retryMode,'resume_checkpoint');
  f.sql.prepare("UPDATE standalone_tasks SET error='Cloud runtime: repository_checkpoint_merge_conflict' WHERE id=?").run(next);
  newest=(await f.get(id)).attempts[0];assert.equal(newest.recovery.retryMode,'start_fresh');
  assert.equal(newest.recovery.checkpoint,null);

});

test('checkpoint continuation refreshes notes with the same worker identity before each model launch',async t=>{
  const {runCodex}=await import('../runtime/container/execute.mjs');
  const {provisionTaskNotes}=await import('../src/task-notes.mjs');
  const {EventEmitter}=await import('node:events');
  const {PassThrough}=await import('node:stream');
  const f=fixture(t),id=await f.create();
  await f.action(id,'ready');const attempt=crypto.randomUUID();await f.action(id,'start',{attempt_id:attempt});
  const access=await provisionTaskNotes(f.env,attempt);
  const notesFetch=(url,init)=>worker.fetch(new Request(url,init),f.env);
  for(let slice=0;slice<2;slice++){
    await f.request('POST',`/${id}/notes`,{body:'Resolution checkpoint '+slice,request_id:crypto.randomUUID()});
    const receipt=await runCodex({taskId:attempt,logicalTaskId:id,executionSlice:slice,instructions:'Verify resolution.',notes:access},JSON.stringify({tokens:{access_token:'synthetic-access',id_token:'synthetic-id'}}),{
      notesFetch,spawnProcess(){
        const child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();child.kill=()=>{};
        let prompt='';child.stdin.on('data',chunk=>prompt+=chunk);
        child.stdin.on('finish',()=>{
          assert.ok(prompt.includes('Resolution checkpoint '+slice));
          const outcome={status:'completed',summary:'Verified checkpoint '+slice,blockers:[]};
          for(const event of [{type:'thread.started',thread_id:'checkpoint-thread'},
            {type:'item.completed',item:{type:'command_execution',status:'completed',exit_code:0}},
            {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(outcome)}},{type:'turn.completed'}])child.stdout.write(JSON.stringify(event)+'\n');
          child.emit('close',0);
        });
        return child;
      },
    });
    assert.equal(receipt.state,'completed');
    assert.equal(receipt.result.notesRead.count,slice+1);
    assert.equal(receipt.result.notesRead.attemptId,attempt);
  }
});

test('notes survive database reopen and independent concurrent writers preserve idempotency and ordering',async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {Worker}=await import('node:worker_threads');
  const dir=mkdtempSync(join(tmpdir(),'metis-notes-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'notes.sqlite');const f=fixture(t,{databasePath:path});
  f.sql.exec('PRAGMA journal_mode=WAL;');const id=await f.create();
  const key=crypto.randomUUID();await f.request('POST',`/${id}/notes`,{body:'Retained across restart',request_id:key});
  const code=`
    const {workerData,parentPort}=require('node:worker_threads');
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync(workerData.path);db.exec('PRAGMA busy_timeout=10000');
    const insert=db.prepare("INSERT OR IGNORE INTO native_task_notes(task_id,author_id,author_type,request_id,body) VALUES (?,'tester@from-trees.com','human',?,'Concurrent writer')");
    for(let i=0;i<20;i++){insert.run(workerData.id,workerData.index+':'+i);insert.run(workerData.id,'shared-request');}
    db.close();parentPort.postMessage('done');
  `;
  await Promise.all(Array.from({length:4},(_,index)=>new Promise((resolve,reject)=>{
    const writer=new Worker(code,{eval:true,workerData:{path,id,index}});
    writer.once('error',reject);writer.once('exit',status=>status?reject(Error('Writer exit '+status)):resolve());
  })));
  f.sql.close();
  const reopened=new DatabaseSync(path);t.after(()=>reopened.close());
  const rows=reopened.prepare('SELECT * FROM native_task_notes WHERE task_id=? ORDER BY sequence').all(id);
  assert.equal(rows.length,82);assert.equal(rows[0].body,'Retained across restart');
  assert.equal(new Set(rows.map(n=>n.sequence)).size,82);
  assert.equal(rows.filter(n=>n.request_id==='shared-request').length,1);
});

test('published implementation leaves the board on integration and archives once on exact deployment',async t=>{
  const f=fixture(t),before=await f.create('Before'),id=await f.create('Implementation'),after=await f.create('After');
  const run=crypto.randomUUID();await f.action(id,'ready');await f.action(id,'start',{attempt_id:run});
  const receipt={review:{id:'review-1',revision:'submitted',url:'https://review.example/1'}};
  const result={taskId:run,containerStopped:true,repository:{binding:'example',publication:{state:'recovering'}}};
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run(JSON.stringify(result),run);
  assert.equal((await (await f.request('GET','/board')).json()).cards.find(c=>c.id===id).lane,'implementing');
  const observe=async(observation,mode='observe')=>{
    const job=crypto.randomUUID();
    f.sql.prepare('INSERT INTO repository_publication_jobs(id,attempt_id,mode) VALUES (?,?,?)').run(job,run,mode);
    f.env.CODEX_RUNTIME.execute=async()=>({state:'completed',result:{...result,repository:{binding:'example',publication:{state:'published',receipt,observation}}}});
    await executeRepositoryPublication(f.env,job);
    await executeRepositoryPublication(f.env,job); // Queue redelivery is harmless.
    return job;
  };
  const active=async()=>{
    const detail=await f.get(id),board=await (await f.request('GET','/board')).json();
    assert.equal(detail.task.archived,false);
    assert.equal(board.cards.find(c=>c.id===id).lane,'completed');
    assert.deepEqual(Object.keys(board.counts),['draft','ready','planning','plan_ready','implementing','attention','completed']);
  };
  await observe({review:{state:'open',approval:'pending'},checks:{state:'pending'},integration:{state:'pending'},deployment:{state:'unknown'}},'publish');
  await active(); // Publication, not execution completion alone, enters Completed.
  await scheduleBoardObservations(f.env);
  const scheduled=f.sql.prepare("SELECT id FROM repository_publication_jobs WHERE state='queued'").get();assert.ok(scheduled);
  f.sql.prepare("UPDATE repository_publication_jobs SET state='completed' WHERE id=?").run(scheduled.id);
  await observe({review:{state:'open',approval:'changes_requested'},checks:{state:'failed'},integration:{state:'pending'},deployment:{state:'unknown'}});
  await active();
  for(const deployment of [undefined,{state:'unknown'},{state:'pending',revision:'merge-sha'},{state:'failed',revision:'merge-sha'},{state:'succeeded',revision:'another-sha'}]){
    await observe({review:{state:'integrated'},integration:{state:'integrated',revision:'merge-sha'},deployment});
    assert.equal((await f.get(id)).task.archived,false);
    const board=await (await f.request('GET','/board')).json();
    assert.equal(board.cards.some(card=>card.id===id),false);
    assert.equal(board.counts.completed,0);
  }
  const prior=await f.get(id),orderBefore=(await (await f.request('GET')).json()).order_version;
  const confirmed={review:{state:'integrated'},checks:{state:'succeeded'},integration:{state:'integrated',revision:'merge-sha'},deployment:{state:'succeeded',revision:'merge-sha'}};
  await observe(confirmed);
  const archived=await f.get(id);
  assert.equal(archived.task.archived,true);assert.equal(archived.task.archived_by,'repository-tracking');assert.equal(archived.task.priority_rank,0);
  assert.equal(archived.task.version,prior.task.version+1);
  assert.equal(archived.attempts.length,prior.attempts.length);assert.deepEqual(archived.events,prior.events);
  assert.deepEqual(archived.attempts[0].result.repository.publication.observation,confirmed);
  const audit=archived.history.filter(h=>h.kind==='archived');assert.equal(audit.length,1);
  assert.equal(JSON.parse(audit[0].evidence_json).publication.observation.deployment.revision,'merge-sha');
  assert.equal((await (await f.request('GET','/board')).json()).cards.some(c=>c.id===id),false);
  assert.deepEqual((await listArchived(f)).tasks.map(t=>t.id),[before,after]);
  assert.equal((await (await f.request('GET')).json()).order_version,orderBefore+1);
  await observe(confirmed);assert.equal((await f.get(id)).task.version,archived.task.version);
  await scheduleBoardObservations(f.env);
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM repository_publication_jobs WHERE state='queued'").get().n,0);
  const newTail=await f.create('New tail');
  await restore(f,id);
  assert.deepEqual((await listArchived(f)).tasks.map(t=>t.id),[before,after,newTail,id]);
  await observe(confirmed); // Replaying deployment does not undo an explicit restoration.
  assert.equal((await f.get(id)).task.archived,false);
  assert.equal((await f.get(id)).history.filter(h=>h.kind==='archived').length,1);
});

test('manual archival removes priority neighbors and restoration appends without moving active tasks',async t=>{
  const f=fixture(t),a=await f.create('A'),b=await f.create('B'),c=await f.create('C');
  await archive(f,b);
  const all=await listArchived(f,'all'),inactive=all.tasks.find(row=>row.id===b);
  assert.equal(inactive.priority_rank,0);assert.equal(inactive.previous_id,null);assert.equal(inactive.next_id,null);
  assert.equal(all.tasks.find(row=>row.id===a).next_id,c);
  assert.equal(all.tasks.find(row=>row.id===c).previous_id,a);
  assert.equal((await f.request('POST',`/${b}/move`,{direction:'up',neighbor_id:a,order_version:all.order_version,filters:{archival:'all'}})).status,409);
  assert.equal((await f.request('POST',`/${c}/move`,{direction:'up',neighbor_id:a,order_version:all.order_version,filters:{archival:'all'}})).status,200);
  assert.equal((await f.get(b)).task.priority_rank,0);
  const tail=await f.create('Tail');await restore(f,b);
  assert.deepEqual((await listArchived(f)).tasks.map(row=>row.id),[c,a,tail,b]);
});

test('empty integration revision and non-repository completion do not automatically archive',async t=>{
  const f=fixture(t),id=await f.create(),run=crypto.randomUUID();
  await f.action(id,'ready');await f.action(id,'start',{attempt_id:run});
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run(JSON.stringify({containerStopped:true}),run);
  assert.equal((await f.get(id)).task.archived,false);
  assert.equal((await (await f.request('GET','/board')).json()).cards.find(c=>c.id===id).lane,'completed');
  const publication={state:'published',receipt:{review:{id:'1'}},observation:{review:{state:'integrated'},integration:{state:'integrated',revision:''},deployment:{state:'succeeded',revision:''}}};
  f.sql.prepare('UPDATE standalone_tasks SET result_json=? WHERE id=?').run(JSON.stringify({repository:{publication}}),run);
  assert.equal((await f.get(id)).task.archived,false);
});

test('deployment archival migration preserves legacy active tasks and clears only inactive ordering metadata',t=>{
  const id=crypto.randomUUID(),archived=crypto.randomUUID(),run=crypto.randomUUID();
  const f=fixture(t,{beforeDeploymentMigration(sql){
    sql.prepare("INSERT INTO native_tasks(id,title,instructions,created_by) VALUES (?,'Legacy deployed','Saved','tester@from-trees.com')").run(id);
    sql.prepare("INSERT INTO native_tasks(id,title,instructions,created_by,archived_at) VALUES (?,'Legacy archived','Saved','tester@from-trees.com',unixepoch())").run(archived);
    const publication={state:'published',receipt:{review:{id:'legacy'}},observation:{review:{state:'integrated'},integration:{state:'integrated',revision:'merge'},deployment:{state:'succeeded',revision:'merge'}}};
    sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,result_json) VALUES (?,'Saved','completed','codex',?)").run(run,JSON.stringify({repository:{publication}}));
    sql.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES (?,?,'tester@from-trees.com')").run(run,id);
  }});
  assert.equal(f.sql.prepare('SELECT archived_at FROM native_tasks WHERE id=?').get(id).archived_at,null);
  assert.equal(f.sql.prepare('SELECT priority_rank FROM native_tasks WHERE id=?').get(id).priority_rank,1);
  assert.equal(f.sql.prepare('SELECT priority_rank FROM native_tasks WHERE id=?').get(archived).priority_rank,0);
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM native_task_history').get().n,0);
});

test('deployment evidence, archive audit and ordering roll back together and retry safely',async t=>{
  const f=fixture(t),id=await f.create(),run=crypto.randomUUID();await f.action(id,'ready');await f.action(id,'start',{attempt_id:run});
  const receipt={review:{id:'review'}};
  const repository={publication:{state:'published',receipt,observation:{review:{state:'open'},integration:{state:'pending'},deployment:{state:'unknown'}}}};
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run(JSON.stringify({containerStopped:true,repository}),run);
  const before=await f.get(id),order=(await (await f.request('GET')).json()).order_version;
  const job=crypto.randomUUID();f.sql.prepare("INSERT INTO repository_publication_jobs(id,attempt_id,mode) VALUES (?,?,'observe')").run(job,run);
  f.env.CODEX_RUNTIME.execute=async()=>({state:'completed',result:{taskId:run,containerStopped:true,repository:{publication:{state:'published',receipt,observation:{review:{state:'integrated'},integration:{state:'integrated',revision:'merge'},deployment:{state:'succeeded',revision:'merge'}}}}}});
  f.sql.exec("CREATE TRIGGER audit_fault BEFORE INSERT ON native_task_history WHEN NEW.kind='archived' BEGIN SELECT RAISE(ABORT,'audit outage'); END");
  await assert.rejects(executeRepositoryPublication(f.env,job),/audit outage/);
  assert.equal((await f.get(id)).task.version,before.task.version);assert.equal((await f.get(id)).task.archived,false);
  assert.deepEqual((await f.get(id)).attempts[0].result,before.attempts[0].result);
  assert.equal((await (await f.request('GET')).json()).order_version,order);
  f.sql.exec('DROP TRIGGER audit_fault');
  await executeRepositoryPublication(f.env,job);assert.equal((await f.get(id)).task.archived,true);
  await executeRepositoryPublication(f.env,job);assert.equal((await f.get(id)).history.filter(h=>h.kind==='archived').length,1);
});

test('failed runtime diagnostic append cannot prevent durable genuine blocker receipt',async t=>{
  const f=fixture(t),id=await f.create(),attempt=crypto.randomUUID();
  await f.action(id,'ready');await f.action(id,'start',{attempt_id:attempt});
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'task_agent_blocked',result:{containerStopped:true,blockers:['Supply fixture checksum.']}});
  const prepare=f.env.DB.prepare.bind(f.env.DB);let writes=0;
  f.env.DB.prepare=query=>{
    if(query.includes("VALUES (?,?,'runtime','automation',?,?)")){
      writes++;throw Error('permission denied: private database diagnostics');
    }
    return prepare(query);
  };
  await executeNativeAttempt(f.env,attempt);
  const detail=await f.get(id);
  assert.equal(detail.task.state,'blocked');assert.equal(detail.attempts[0].state,'blocked');
  assert.equal(writes,2);
  assert.deepEqual(detail.attempts[0].result.blockers,['Supply fixture checksum.']);
  assert.equal(detail.attempts[0].result.runtimeNoteWriteFallback.posted,false);
  assert.match(detail.attempts[0].result.runtimeNoteWriteFallback.intendedNote,/task_agent_blocked/);
  assert.doesNotMatch(JSON.stringify(detail),/private database diagnostics/);
});

test('live credential wait reaches Operations, task detail and MCP while holding the single admission slot',async t=>{
  const {checkoutCredential,credentialObservationKey}=await import('../runtime/cloud/credential-checkout.mjs');
  const {executeStandaloneCodex}=await import('../src/standalone-codex.mjs');
  const f=fixture(t),id=await f.create('Waiting for sign-in'),other=await f.create('Next task');
  f.env.NATIVE_CODEX_CAPACITY='1';
  await f.action(id,'ready');await f.action(other,'ready');
  const attempt=crypto.randomUUID();assert.equal((await f.action(id,'start',{attempt_id:attempt})).status,202);
  const rows=new Map(),storage={async put(k,v){rows.set(k,v);}};
  let authorize,checkouts=0,executions=0;const original=f.env.CODEX_RUNTIME.execute;
  f.env.CODEX_RUNTIME.credentialObservation=async requested=>{assert.equal(requested,attempt);return {...rows.get(credentialObservationKey),auth:'private-auth'};};
  f.env.CODEX_RUNTIME.execute=async task=>{
    const result=await checkoutCredential({waitForCredential:async()=>{checkouts++;return new Promise(resolve=>{authorize=()=>resolve({kind:'granted',auth:'private-auth'});});}},attempt,storage);
    assert.equal(result.grant.auth,'private-auth');executions++;
    return original(task);
  };
  const pending=executeStandaloneCodex(f.env,attempt);await new Promise(setImmediate);
  assert.equal(executions,0);assert.equal(checkouts,1);
  let detail=await f.get(id);
  assert.equal(detail.task.state,'running');assert.equal(detail.attempts[0].thread_id,null);
  assert.equal(detail.attempts[0].credential_observation.phase,'credential_wait');
  assert.doesNotMatch(JSON.stringify(detail),/private-auth/);
  const board=await (await f.request('GET','/board')).json();
  assert.equal(board.cards.find(c=>c.id===id).credential_observation.phase,'credential_wait');
  assert.equal((await f.action(other,'start',{attempt_id:crypto.randomUUID()})).status,409);
  const call=async(name,args)=>(await (await chatgptMcp('tester@from-trees.com',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},f.env)).json()).result.structuredContent;
  assert.equal((await call('get_execution_attempt',{task_id:id,attempt_id:attempt})).credentialObservation.phase,'credential_wait');
  assert.equal((await call('get_task',{task_id:id})).attempts[0].credentialObservation.phase,'credential_wait');
  assert.equal((await call('get_operations_board',{})).lanes.implementing[0].credential_observation.phase,'credential_wait');
  authorize();await pending;detail=await f.get(id);
  assert.equal(checkouts,1);assert.equal(executions,1);assert.equal(detail.task.state,'completed');
  assert.equal(detail.attempts[0].credential_observation.phase,'credential_granted');
  assert.equal(detail.attempts[0].credential_observation.active,false);
  f.env.CODEX_RUNTIME.credentialObservation=async()=>{throw Error('private-auth');};
  assert.deepEqual((await f.get(id)).attempts[0].credential_observation,{available:false});
});

test('a newly available broker session wakes an existing sign-in retry before its deadline',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');await reconcileNativeTasks(f.env);
  const first=(await f.get(id)).attempts[0].id, endedAtMs=Date.now()-2000;
  const reason='credential_reauthorization_required';
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason,credentialWait:{startedAtMs:endedAtMs-10,endedAtMs},
    result:{containerStopped:true,credentialWait:{outcome:reason,waitMs:10}}});
  await deliver(f,first);
  const deadline=(await f.get(id)).attempts[0].retry_at;
  for(const hint of [null,endedAtMs,Date.now()+60000]){
    f.env.CODEX_RUNTIME.latestAvailableCredentialAt=async()=>hint;
    await reconcileNativeTasks(f.env);
    assert.equal((await f.get(id)).attempts[0].retry_at,deadline);
  }
  f.env.CODEX_RUNTIME.latestAvailableCredentialAt=async()=>{throw Error('older broker');};
  await reconcileNativeTasks(f.env);assert.equal((await f.get(id)).attempts.length,1);
  f.env.CODEX_RUNTIME.latestAvailableCredentialAt=async()=>endedAtMs+1;
  await Promise.all([reconcileNativeTasks(f.env),reconcileNativeTasks(f.env)]);
  const detail=await f.get(id);
  assert.equal(detail.attempts.length,2);assert.equal(detail.attempts[0].retry_count,1);
  assert.equal(detail.attempts[1].error,'Cloud runtime: '+reason);
});

test('production release waits for the current slice, holds its continuation and resumes the same attempt',async t=>{
  const f=fixture(t),taskId=crypto.randomUUID(),attemptId=crypto.randomUUID();
  const query=sql=>f.sql.prepare(sql).all();
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:true});
  await f.request('POST','',{id:taskId,title:'Drain integration',instructions:'Implement the change',data:{repositoryBinding:'example'}});
  await f.action(taskId,'ready');
  assert.equal((await f.action(taskId,'start',{attempt_id:attemptId})).status,202);
  const slices=[],started=Promise.withResolvers(),finish=Promise.withResolvers();
  f.env.CODEX_RUNTIME.execute=async task=>{
    slices.push(task.executionSlice);
    if(task.executionSlice===0){
      started.resolve();await finish.promise;
      return {state:'continuing',reason:'execution_timeout',result:{
        containerStopped:true,credentialCheckin:'confirmed',artifactsCredentialRevocation:'confirmed'}};
    }
    return {state:'blocked',reason:'repository_agent_blocked',result:{containerStopped:true,credentialCheckin:'confirmed'}};
  };
  const first=executeNativeAttempt(f.env,attemptId,1,0);await started.promise;
  await runtimeReleaseGuard('drain','123-1',query,{wait:async()=>{
    assert.equal(query('SELECT COUNT(*) AS n FROM runtime_release_pending')[0].n,1);
    finish.resolve();assert.equal(await first,true);
    await executeNativeAttempt(f.env,attemptId,1,1);
    assert.deepEqual(slices,[0]);
    assert.equal((await f.get(taskId)).task.waiting_reason,'runtime_deployment');
  }});
  await runtimeReleaseGuard('release','122-1',query);
  await assert.rejects(runtimeReleaseGuard('drain','124-1',query),/does not own/);
  await runtimeReleaseGuard('release','123-1',query);
  f.sql.prepare('UPDATE native_task_attempts SET rpc_retry_at=unixepoch(),sent_at=NULL WHERE id=?').run(attemptId);
  await flushNativeOutbox(f.env);
  assert.equal(f.env.DISPATCH_QUEUE.sent.at(-1).taskId,attemptId);
  await deliver(f,attemptId);
  assert.deepEqual(slices,[0,1]);
  assert.equal(query('SELECT COUNT(*) AS n FROM runtime_release_pending')[0].n,0);
});

test('release hold gates new admissions and expires without a manual restart',async t=>{
  const f=fixture(t),query=sql=>f.sql.prepare(sql).all();
  await runtimeReleaseGuard('drain','123-1',query);
  const id=await f.create();await f.action(id,'ready');
  await reconcileNativeTasks(f.env);
  assert.equal((await f.get(id)).task.waiting_reason,'runtime_deployment');
  assert.equal((await f.action(id,'start',{attempt_id:crypto.randomUUID()})).status,409);
  f.sql.exec('UPDATE runtime_release_hold SET expires_at=unixepoch()-1');
  await reconcileNativeTasks(f.env);
  const detail=await f.get(id);assert.equal(detail.attempts.length,1);
  assert.equal(f.env.DISPATCH_QUEUE.sent.at(-1).taskId,detail.attempts[0].id);
});

test('an unconfirmed credential return during the drain stops deployment and preserves the original outcome',async t=>{
  const f=fixture(t),id=await f.create(),run=crypto.randomUUID(),query=sql=>f.sql.prepare(sql).all();
  await f.action(id,'ready');await f.action(id,'start',{attempt_id:run});
  f.sql.prepare("UPDATE standalone_tasks SET state='running',execution_started_at=unixepoch() WHERE id=?").run(run);
  await assert.rejects(runtimeReleaseGuard('drain','123-1',query,{wait:async()=>{
    f.sql.prepare("UPDATE standalone_tasks SET state='blocked',result_json=? WHERE id=?").run(
      JSON.stringify({containerStopped:true,credentialCheckin:'unconfirmed'}),run);
  }}),/without confirmed credential cleanup/);
  assert.equal(query("SELECT json_extract(result_json,'$.credentialCheckin') AS outcome FROM standalone_tasks")[0].outcome,'unconfirmed');
  await runtimeReleaseGuard('release','123-1',query);
  await runtimeReleaseGuard('drain','124-1',query);
});

test('first release adopts running work and drains a previously accepted standalone queue message',async t=>{
  const f=fixture(t,{beforeReleaseGuardMigration(db){
    const insert=db.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,execution_started_at) VALUES(?,'task',?,'codex',?)");
    insert.run('running','running',1);insert.run('queued','queued',null);
  }});
  const query=sql=>f.sql.prepare(sql).all();
  assert.deepEqual(query('SELECT attempt_id FROM runtime_release_pending ORDER BY attempt_id').map(r=>r.attempt_id),['queued','running']);
  await runtimeReleaseGuard('drain','123-1',query,{wait:async()=>{
    assert.equal(f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor) VALUES('new','task','queued','codex')").run().changes,0);
    assert.equal(f.sql.prepare("UPDATE standalone_tasks SET execution_started_at=unixepoch(),state='running' WHERE id='queued'").run().changes,1);
    f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id IN ('queued','running')").run(
      JSON.stringify({containerStopped:true,credentialCheckin:'confirmed'}));
  }});
  assert.equal(query('SELECT COUNT(*) AS n FROM runtime_release_pending')[0].n,0);
});

test('a missing receipt keeps the release closed through timeout and an old owner cannot unlock a replacement',async t=>{
  const f=fixture(t),query=sql=>f.sql.prepare(sql).all();
  f.sql.exec("INSERT INTO standalone_tasks(id,instructions,state,executor) VALUES('lost','task','queued','codex')");
  let now=0;
  await assert.rejects(runtimeReleaseGuard('drain','123-1',query,{now:()=>now,wait:async()=>{
    f.sql.exec("UPDATE standalone_tasks SET execution_started_at=unixepoch(),state='running' WHERE id='lost'");
    f.sql.exec("UPDATE standalone_tasks SET state='blocked',error='receipt missing' WHERE id='lost'");
    now+=47*60_000;
  }}),/Timed out/);
  assert.equal(query('SELECT COUNT(*) AS n FROM runtime_release_pending')[0].n,1);
  f.sql.exec("UPDATE runtime_release_hold SET expires_at=unixepoch()-1");
  f.env.CODEX_RUNTIME.reconcileStoppedRunner=async()=>null;
  await reconcileStandaloneReleaseSlots(f.env);
  assert.equal(query('SELECT COUNT(*) AS n FROM runtime_release_pending')[0].n,1);
  f.env.CODEX_RUNTIME.reconcileStoppedRunner=async()=>({retrySafe:false});
  await reconcileStandaloneReleaseSlots(f.env);
  await runtimeReleaseGuard('drain','124-1',query);
  await runtimeReleaseGuard('release','123-1',query);
  assert.equal(query('SELECT owner FROM runtime_release_hold')[0].owner,'124-1');
});

test('only a completed prior release can hand its unexpired hold to another GitHub attempt',async t=>{
  const f=fixture(t),query=sql=>f.sql.prepare(sql).all();
  await runtimeReleaseGuard('drain','123-1',query);
  await assert.rejects(runtimeReleaseGuard('drain','124-1',query,{previousJobFinished:()=>false}),/does not own/);
  await runtimeReleaseGuard('drain','124-1',query,{previousJobFinished:prior=>prior==='123-1'});
  await runtimeReleaseGuard('release','123-1',query);
  assert.equal(query('SELECT owner FROM runtime_release_hold')[0].owner,'124-1');
});

test('attaching a reconciled conflict proves the selected checkpoint belongs to current native main',async t=>{
  const f=fixture(t),task=await f.create('Recover the consumer hardware diff');
  const prior=crypto.randomUUID(),latest=crypto.randomUUID(),old='a'.repeat(40),base='b'.repeat(40),head='c'.repeat(40),id='d'.repeat(32);
  const source={adapter:'artifacts',repository:'from-trees/cabinitron',ref:'main'};
  f.sql.prepare("UPDATE native_tasks SET phase='ready',data_json=? WHERE id=?").run(JSON.stringify({repositoryBinding:'cabinitron'}),task);
  for(const [attempt,error] of [[prior,'Cloud runtime: execution_timeout'],[latest,'Cloud runtime: repository_checkpoint_merge_conflict']]){
    f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,error,result_json) VALUES(?,'Work','blocked','codex',?,?)").run(attempt,error,JSON.stringify({containerStopped:true}));
    f.sql.prepare('INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES(?,?,?)').run(attempt,task,'tester@from-trees.com');
  }
  f.sql.prepare('INSERT INTO repository_records(key,value) VALUES(?,?)').run('execution:'+prior,JSON.stringify({
    state:'failed',snapshot:{revision:old,source},changeSet:{baseRevision:old,source,changes:[{path:'src/example.ts'}]}}));
  const row={id,head,base,branch:'codex/reconciled',files:['src/example.ts'],status:'open',description:'https://metis.from-trees.com/tasks/'+task};
  const state={main:base,mainOrder:[base],checkedAt:new Date().toISOString()};
  const {inspectRecoveredReview}=await import('../src/recovered-cabinitron-review.mjs');
  const parent={id:'1'.repeat(32),head:base,base:'2'.repeat(40),branch:'codex/parent',status:'open'};
  f.env.CODEX_RUNTIME.inspectRecoveredReview=input=>inspectRecoveredReview({fetch:async request=>
    Response.json(new URL(request.url).pathname.endsWith('/state')?state:{revision:request.url.endsWith(parent.id)?parent:row})},input);
  const attach=()=>f.action(task,'attach-review',{attempt_id:latest,review_id:id,review_head:head,review_base:base});
  assert.equal((await attach()).status,409);
  state.mainOrder.push(old);state.repositoryError=true;assert.equal((await attach()).status,409);
  delete state.repositoryError;state.main=old;assert.equal((await attach()).status,409);
  state.main=base;row.files=[];assert.equal((await attach()).status,409);
  row.files=['src/example.ts'];row.parentId=parent.id;state.main=parent.base;
  state.refs={[parent.branch]:old};assert.equal((await attach()).status,409);
  state.refs[parent.branch]=parent.head;parent.status='stale';assert.equal((await attach()).status,409);
  parent.status='landed';parent.approvedBy='human reviewer';state.main='3'.repeat(40);
  state.mainOrder=[state.main,parent.head,parent.base,old];state.observedHeads=[parent.base,parent.head];
  state.included={[state.main]:[parent.head]};assert.equal((await attach()).status,409);
  state.observedHeads=[parent.head,old];assert.equal((await attach()).status,409);
  state.observedHeads=[parent.head];state.included[state.main]=[];assert.equal((await attach()).status,409);
  state.included[state.main]=[parent.head];assert.equal((await attach()).status,200);
  const receipt=(await f.get(task)).task.recovered_review;
  assert.equal(receipt.state,'in_review');assert.equal(receipt.attemptId,latest);
  assert.equal(receipt.checkpointAttemptId,prior);assert.equal(receipt.checkpointBase,old);assert.equal(receipt.base,base);
});

test('a retired ambiguous attempt attaches a rebased review only with its own verified late checkpoint',async t=>{
  const f=fixture(t),task=await f.create('Restore the estimate activity revision'),attempt=crypto.randomUUID();
  const source={adapter:'artifacts',repository:'from-trees/cabinitron',ref:'main'},old='a'.repeat(40),base='b'.repeat(40);
  f.sql.prepare("UPDATE native_tasks SET phase='ready',data_json=? WHERE id=?").run(JSON.stringify({repositoryBinding:'cabinitron'}),task);
  f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,error,result_json) VALUES(?,'Work','blocked','codex','Cloud runtime: execution_acceptance_ambiguous',?)").run(attempt,JSON.stringify({runnerRetired:true,containerStopVerifiedBy:'runtime_reconciliation'}));
  f.sql.prepare('INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES(?,?,?)').run(attempt,task,'operator');
  const add=f.sql.prepare('INSERT INTO repository_records(key,value) VALUES(?,?)');
  add.run('execution:'+attempt,JSON.stringify({state:'checkpointed',slice:2,snapshot:{revision:old,source},changeSet:{baseRevision:old,source,changes:[{path:'server/estimate.ts'}]}}));
  f.env.CODEX_RUNTIME.inspectRecoveredReview=async input=>{assert.equal(input.checkpointBase,old);assert.equal(input.checkpointAttemptId,attempt);return {state:'in_review'};};
  const attach=()=>f.action(task,'attach-review',{attempt_id:attempt,review_id:'d'.repeat(32),review_head:'c'.repeat(40),review_base:base});
  assert.equal((await attach()).status,409);
  add.run('checkpoint:'+attempt+':2',JSON.stringify({status:'saved',executionSlice:2}));
  f.sql.exec("CREATE TRIGGER interrupt_attachment BEFORE UPDATE OF recovered_review_json ON native_tasks BEGIN SELECT RAISE(ABORT,'interrupted attachment'); END;");
  await assert.rejects(attach,/interrupted attachment/);
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM native_task_history WHERE task_id=? AND kind='recovered_review_attached'").get(task).n,0);
  f.sql.exec('DROP TRIGGER interrupt_attachment');
  assert.equal((await attach()).status,200);
  assert.equal((await attach()).status,200);
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM native_task_history WHERE task_id=? AND kind='recovered_review_attached'").get(task).n,1);
  assert.equal((await f.get(task)).task.recovered_review.checkpointAttemptId,attempt);
});

for(const extra of [[],['help/article.md','src/shared.ts']])test('a recovered Cabinitron review with '+extra.length+' confirmed extra paths preserves the failed runner and releases dependencies only on exact deployment',async t=>{
  const f=fixture(t),taskId=await f.create('Recover the plugin catalog'),dependent=await f.create('Follow-up');
  await f.action(dependent,'dependencies',{dependencies:[taskId]});
  const attemptId=crypto.randomUUID(),base='a'.repeat(40),head='b'.repeat(40),id='c'.repeat(32),batch='d'.repeat(40);
  const source={adapter:'artifacts',repository:'from-trees/cabinitron',ref:'main'};
  f.sql.prepare("UPDATE native_tasks SET phase='ready',data_json=? WHERE id=?").run(JSON.stringify({repositoryBinding:'cabinitron'}),taskId);
  f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,result_json) VALUES(?,'Work','blocked','codex',?)").run(attemptId,JSON.stringify({containerStopped:true,credentialCheckin:'unconfirmed'}));
  f.sql.prepare('INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES(?,?,?)').run(attemptId,taskId,'tester@from-trees.com');
  f.sql.prepare('INSERT INTO repository_records(key,value) VALUES(?,?)').run('execution:'+attemptId,JSON.stringify({
    snapshot:{revision:base,source},previousCheckpoint:{baseRevision:base,source,changes:[{path:'server/mcp.ts'}]}
  }));
  const {inspectRecoveredReview,refreshRecoveredReviews}=await import('../src/recovered-cabinitron-review.mjs');
  const review={id,head,base,branch:'codex/manual',files:['unrelated'],status:'open',description:'https://metis.from-trees.com/tasks/'+taskId};
  const proof={revision:review},state={main:batch,observedHeads:[head],included:{[batch]:[head]},release:{status:'deployed',version:'v2'},
    workers:[{versions:[{id:'live',head:batch,percentage:100}]}],checkedAt:new Date().toISOString()};
  const service={async fetch(request){
    assert.equal(request.method,'GET');
    const path=new URL(request.url).pathname;
    assert.ok(['/reviews/'+id,'/reviews/state'].includes(path));
    return Response.json(path.endsWith('/state')?state:proof);
  }};
  f.env.CODEX_RUNTIME.inspectRecoveredReview=input=>inspectRecoveredReview(service,input);
  const body={attempt_id:attemptId,review_id:id,review_head:head};
  assert.equal((await f.action(taskId,'attach-review',body)).status,409);
  if(extra.length){
    body.confirmed_extra_paths=extra;
    review.files=[...extra];
    assert.equal((await f.action(taskId,'attach-review',body)).status,409);
    review.files=['server/mcp.ts',...extra];
    assert.equal((await f.action(taskId,'attach-review',{...body,confirmed_extra_paths:[]})).status,409);
    assert.equal((await f.action(taskId,'attach-review',{...body,confirmed_extra_paths:[...extra,'server/mcp.ts']})).status,400);
    assert.equal((await f.action(taskId,'attach-review',{...body,confirmed_extra_paths:[...extra,extra[0]]})).status,400);
    assert.equal((await f.action(taskId,'attach-review',{...body,confirmed_extra_paths:['../other']})).status,400);
  }else review.files=['server/mcp.ts'];
  let planner;
  if(extra.length){
    f.env.NATIVE_TASK_PLANNING='required';
    assert.equal((await f.action(taskId,'unblock',{})).status,200);
    planner=await import('../src/native-planning.mjs');
    await planner.reconcilePlanning(f.env);
    assert.equal((await f.get(taskId)).task.state,'planning');
    f.sql.prepare("UPDATE native_task_history SET evidence_json=json_set(evidence_json,'$.instructions_revised',1) WHERE task_id=? AND kind='unblocked'").run(taskId);
    assert.equal((await f.action(taskId,'attach-review',body)).status,409);
    f.sql.prepare("UPDATE native_task_history SET evidence_json=json_set(evidence_json,'$.instructions_revised',0) WHERE task_id=? AND kind='unblocked'").run(taskId);
  }
  assert.equal((await f.action(taskId,'attach-review',{...body,review_head:'f'.repeat(40)})).status,409);
  assert.equal((await f.action(taskId,'attach-review',body)).status,200);
  assert.equal((await f.action(taskId,'attach-review',body)).status,200);
  assert.equal((await f.get(taskId)).task.state,'in_review');
  if(planner){
    const run=f.sql.prepare('SELECT id FROM native_planning_runs WHERE task_id=?').get(taskId);
    await planner.executePlanning(f.env,run.id);
    await reconcileNativeTasks(f.env);
    assert.equal((await f.get(taskId)).task.state,'in_review');
    assert.equal((await f.get(taskId)).attempts.length,1);
    const board=await (await f.request('GET','/board')).json();
    assert.equal(board.cards.find(c=>c.id===taskId).lane,'implementing');
  }

  assert.equal((await f.get(dependent)).dependencies[0].satisfied,0);
  assert.equal((await f.action(taskId,'unblock',{})).status,409);
  proof.passed=true;proof.check={status:'complete',output:{status:'passed',base,commit:head,ref:'refs/heads/'+review.branch}};
  review.status='landed';review.approvedBy='reviewer';
  async function poll(){
    f.sql.prepare('UPDATE native_tasks SET review_checked_at=0 WHERE id=?').run(taskId);
    await refreshRecoveredReviews(f.env);
  }
  state.included[batch]=[];await poll();
  assert.equal((await (await f.request('GET','/board')).json()).cards.some(card=>card.id===taskId),false);
  assert.equal((await f.get(dependent)).dependencies[0].satisfied,0);
  state.included[batch]=[head];state.workers[0].versions[0].percentage=50;await poll();
  assert.equal((await f.get(dependent)).dependencies[0].satisfied,0);
  state.workers[0].versions[0].percentage=100;await poll();
  const detail=await f.get(taskId);
  assert.equal(detail.task.state,'completed');
  assert.deepEqual(detail.task.recovered_review.confirmedExtraPaths??[],extra);
  assert.equal(detail.task.recovered_review.deployedRevision,batch);
  assert.equal(detail.attempts[0].state,'blocked');
  assert.equal(detail.attempts[0].result.credentialCheckin,'unconfirmed');
  assert.equal(detail.history.filter(e=>e.kind==='recovered_review_attached').length,1);
  assert.equal((await f.get(dependent)).dependencies[0].satisfied,1);
  const {cards}=await (await f.request('GET','/board')).json();
  assert.equal(cards.some(c=>c.id===taskId),false);
});

for(const recovered of [false,true])test('Cabinitron siblings pin one '+(recovered?'operator-recovered':'published')+' parent before deployment',async t=>{
  const f=fixture(t),parent=await f.create('Parent'),run=crypto.randomUUID();
  const authority={source:{adapter:'artifacts',repository:'from-trees/cabinitron',ref:'main'},remote:'https://example.test/cabinitron.git'};
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:true,repositoryAuthority:authority});
  const setBinding=(id,binding)=>f.sql.prepare('UPDATE native_tasks SET data_json=? WHERE id=?').run(JSON.stringify({repositoryBinding:binding}),id);
  setBinding(parent,'cabinitron');await f.action(parent,'ready');await f.action(parent,'start',{attempt_id:run});
  const pin={id:'b'.repeat(32),head:'a'.repeat(40)};
  const receipt={...authority.source,targetRef:'main',taskId:parent,attemptId:run,review:{id:pin.id,revision:pin.head}};
  f.sql.prepare('UPDATE standalone_tasks SET state=?,result_json=? WHERE id=?').run(recovered?'blocked':'completed',JSON.stringify({
    containerStopped:true,...(!recovered&&{repository:{publication:{state:'published',receipt}}})}),run);
  if(recovered)f.sql.prepare('UPDATE native_tasks SET recovered_review_json=? WHERE id=?').run(JSON.stringify({...pin,state:'in_review',attemptId:run}),parent);
  const other=await f.create('Another prerequisite'),ambiguous=await f.create('Two native prerequisites');
  setBinding(other,'cabinitron');setBinding(ambiguous,'cabinitron');
  await f.action(ambiguous,'dependencies',{dependencies:[parent,other]});
  await f.action(ambiguous,'ready');
  assert.equal((await f.get(ambiguous)).dependencies.find(d=>d.id===parent).parent_review_id,null);
  assert.equal((await f.action(ambiguous,'start',{attempt_id:crypto.randomUUID()})).status,409);
  for(const [name,binding] of [['Foreign','metis'],['First sibling','cabinitron'],['Second sibling','cabinitron']]){
    const id=await f.create(name),attempt=crypto.randomUUID();
    setBinding(id,binding);
    await f.action(id,'dependencies',{dependencies:[parent]});await f.action(id,'ready');
    const satisfied=(await f.get(id)).dependencies[0].satisfied;
    const status=(await f.action(id,'start',{attempt_id:attempt})).status;
    if(binding==='metis'){assert.equal(satisfied,0);assert.equal(status,409);continue;}
    assert.equal(satisfied,1);assert.equal(status,202);
    const stored=f.sql.prepare('SELECT repository_authority_json FROM native_task_attempts WHERE id=?').get(attempt);
    assert.deepEqual(JSON.parse(stored.repository_authority_json),{...authority,parentReview:pin});
    f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run('{"containerStopped":true}',attempt);
  }
});

test('intake finishes on the planning queue while a delivery on the implementation queue is still running',async t=>{
  const {reconcilePlanning}=await import('../src/native-planning.mjs');
  const f=fixture(t),implementation=await f.create('Implement cabinet changes'),planning=await f.create('Plan storefront heading');
  await f.action(implementation,'ready');
  assert.equal((await f.action(implementation,'start',{attempt_id:crypto.randomUUID()})).status,202);
  f.env.NATIVE_TASK_PLANNING='required';
  await f.action(planning,'ready');
  const entered=Promise.withResolvers(),resume=Promise.withResolvers(),execute=f.env.CODEX_RUNTIME.execute;
  f.env.CODEX_RUNTIME.execute=async task=>{
    if(task.verification==='intake_plan_v1'){
      const receipt=await execute(task);
      Object.assign(receipt.result,{commandCount:0,credentialCheckin:'confirmed',intake:{decision:'ready',outcome:'Update the storefront heading.',steps:['Change the heading text in the storefront.'],checks:['Verify the heading on the storefront page.'],questions:[]}});
      return receipt;
    }
    entered.resolve();await resume.promise;return execute(task);
  };
  const deliver=(queue,body)=>worker.queue({queue,messages:[{body,attempts:1,ack(){},retry(){assert.fail('unexpected retry');}}]},f.env);
  const implementing=deliver('metis-dispatch',f.env.DISPATCH_QUEUE.sent[0]);
  try{
    await entered.promise;
    await reconcilePlanning(f.env);
    await deliver('metis-planning',f.env.PLANNING_QUEUE.sent[0]);
    assert.equal((await f.get(planning)).task.state,'plan_ready');
    assert.equal((await f.get(implementation)).attempts[0].state,'running');
  }finally{resume.resolve();await implementing;}
});

test('planning resolves explicitly numbered tasks in the same repository without scheduling dependencies',async t=>{
  const f=fixture(t);f.env.NATIVE_TASK_PLANNING='required';
  const other=await f.create('Other repository'),related=await f.create('Related brief'),issue=await f.create('GitHub issue number');
  const number=id=>f.sql.prepare('SELECT number FROM native_tasks WHERE id=?').get(id).number;
  const brief='Use task #'+number(related)+' and Métis #'+number(related)+'. Compare task #'+number(other)+' and GitHub issue #'+number(issue)+'.';
  const id=await f.create(brief);
  for(const [task,binding] of [[related,'cabinitron'],[issue,'cabinitron'],[other,'h2'],[id,'cabinitron']]){
    f.sql.prepare('UPDATE native_tasks SET data_json=? WHERE id=?').run(JSON.stringify({repositoryBinding:binding}),task);
  }
  f.sql.prepare('UPDATE native_tasks SET instructions=? WHERE id=?').run(brief,id);
  await f.action(id,'ready');
  const {reconcilePlanning}=await import('../src/native-planning.mjs');await reconcilePlanning(f.env);
  const context=JSON.parse(f.sql.prepare('SELECT context_json FROM native_planning_runs WHERE task_id=?').get(id).context_json);
  assert.deepEqual(context.referencedTasks.map(row=>[row.id,row.number]),[[related,number(related)]]);
  assert.ok(context.referencedTasks[0].brief);assert.deepEqual(context.dependencies,[]);
});

test('intake posts one plan, permits concurrent implementation and planning, and replans clarified work',async t=>{
  const {reconcilePlanning,executePlanning}=await import('../src/native-planning.mjs');
  const f=fixture(t);f.env.NATIVE_TASK_PLANNING='required';f.env.REPOSITORY_EXECUTION={create:async()=>{}};
  const [a,b]=await Promise.all(['Update storefront heading','Update ambiguous copy'].map(f.create));
  for(const id of [a,b])await f.action(id,'ready');
  await f.env.DB.prepare("INSERT INTO native_task_notes(task_id,author_id,author_type,request_id,body) VALUES (?,'runner','agent',?,'72 targeted checks passed on the saved edits')").bind(a,crypto.randomUUID()).run();
  const decision={decision:'ready',outcome:'Storefront displays the specified heading.',steps:['Replace the homepage heading with the requested copy.'],checks:['Check the heading text in the rendered storefront.'],questions:[]};
  const unclear={decision:'blocked',outcome:'Two headings match the request.',steps:[],checks:[],questions:['Which heading should change?']};
  let answer=decision,implementationPlan;
  f.env.CODEX_RUNTIME.execute=async task=>{
    if(task.verification==='intake_plan_v1'){
      // Match the owning task separately since fixture briefs may share text.
      const owner=f.sql.prepare('SELECT task_id FROM native_planning_runs WHERE id=?').get(task.taskId);
      assert.deepEqual(task.planningContext.recentImplementationNotes,owner.task_id===a?['72 targeted checks passed on the saved edits']:[]);
    }
    if(task.verification!=='intake_plan_v1')implementationPlan=task.executionPlan;
    return {state:'completed',result:{operation:'codex_exec',taskId:task.taskId,billingMode:'included_subscription',exitCode:0,threadId:'fixture',turnCompleted:true,
      commandCount:task.verification==='intake_plan_v1'?0:1,intake:answer,containerStopped:true,credentialCheckin:'confirmed'}};
  };
  await Promise.all([reconcilePlanning(f.env),reconcilePlanning(f.env)]);
  const plans=()=>f.sql.prepare('SELECT id,task_id FROM native_planning_runs ORDER BY rowid').all();
  assert.equal(plans().length,1);
  const first=plans()[0],secondTask=first.task_id===a?b:a;
  assert.equal((await f.get(first.task_id)).task.state,'planning');
  assert.ok(f.env.PLANNING_QUEUE.sent.some(message=>message.taskId===first.id));
  assert.equal(f.env.DISPATCH_QUEUE.sent.some(message=>message.type==='native_planning'),false);
  // An in-flight message on the previous queue may race a redelivery on the new queue.
  const delivery=()=>({body:{type:'native_planning',taskId:first.id},attempts:1,ack(){},retry(){assert.fail('unnecessary retry');}});
  await Promise.all(['metis-dispatch','metis-planning'].map(queue=>worker.queue({queue,messages:[delivery()]},f.env)));

  const notes=id=>f.sql.prepare("SELECT body FROM native_task_notes WHERE task_id=? AND author_id='intake-planner' ORDER BY sequence").all(id);
  assert.equal(notes(first.task_id).length,1);assert.match(notes(first.task_id)[0].body,/Acceptance checks/);
  await reconcilePlanning(f.env);
  await reconcileNativeTasks(f.env);
  const second=plans()[1],implementation=(await f.get(first.task_id)).attempts[0];
  assert.equal(second.task_id,secondTask);
  assert.equal((await f.get(secondTask)).task.state,'planning');
  assert.equal(implementation.state,'queued');
  answer=unclear;await executePlanning(f.env,second.id);
  const detail=(await f.get(secondTask)).task;
  assert.equal(detail.state,'blocked');assert.deepEqual(detail.tags,['blocked: planning']);assert.match(notes(secondTask)[0].body,/Which heading/);
  assert.deepEqual((await f.get(secondTask)).attempts,[]);
  await f.action(secondTask,'unblock',{instructions:'Update the headline on the contact page.'});
  answer=decision;await reconcilePlanning(f.env);
  await executePlanning(f.env,plans().at(-1).id);
  assert.equal((await f.get(secondTask)).task.state,'plan_ready');
  assert.equal((await f.action(secondTask,'start',{attempt_id:crypto.randomUUID()})).status,409);
  await executeNativeAttempt(f.env,implementation.id,1);
  assert.equal(implementationPlan,notes(first.task_id)[0].body);
  await reconcileNativeTasks(f.env);
  const next=(await f.get(secondTask)).attempts[0];assert.equal(next.state,'queued');
  const planner=f.env.CODEX_RUNTIME.execute;
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'task_agent_blocked',result:{containerStopped:true,credentialCheckin:'confirmed'}});
  await executeNativeAttempt(f.env,next.id,1);
  f.env.CODEX_RUNTIME.execute=planner;
  assert.deepEqual((await f.get(secondTask)).task.tags,['blocked: implementing']);
  assert.equal(notes(secondTask).length,2);
  await f.action(secondTask,'unblock');
  assert.equal((await f.get(secondTask)).task.state,'ready');
  answer={decision:'keep',outcome:'The implementation failure did not change the requested heading.',steps:[],checks:[],questions:[]};
  const originalPlan=notes(secondTask)[1].body;
  await reconcilePlanning(f.env);
  await executePlanning(f.env,plans().at(-1).id);
  assert.equal((await f.get(secondTask)).task.state,'plan_ready');
  assert.equal((await f.get(secondTask)).task.execution_plan,originalPlan);
  assert.match(notes(secondTask).at(-1).body,/Execution plan unchanged/);
});

test('an unusable plan blocks intake, while a transient broker wait frees the planning slot for another task',async t=>{
  const {executePlanning,reconcilePlanning}=await import('../src/native-planning.mjs');
  const f=fixture(t);f.env.NATIVE_TASK_PLANNING='required';
  for(const title of ['One','Two']){const id=await f.create(title);await f.action(id,'ready');}
  await reconcilePlanning(f.env);
  const run=()=>f.sql.prepare('SELECT id,task_id FROM native_planning_runs ORDER BY rowid DESC LIMIT 1').get();
  const first=run();
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'credential_pool_busy',result:{containerStopped:true,credentialWait:{outcome:'credential_pool_busy'}}});
  await executePlanning(f.env,first.id);
  assert.equal((await f.get(first.task_id)).task.state,'ready');
  await reconcilePlanning(f.env);
  const second=run();assert.notEqual(second.task_id,first.task_id);
  f.env.CODEX_RUNTIME.execute=async()=>({state:'completed',result:{operation:'codex_exec',taskId:second.id,billingMode:'included_subscription',
    exitCode:0,turnCompleted:true,commandCount:0,threadId:'fixture',containerStopped:true,credentialCheckin:'confirmed',
    intake:{decision:'ready',outcome:'Implement the task',steps:['Implement it'],checks:['Run tests'],questions:[]}}});
  await executePlanning(f.env,second.id);
  assert.deepEqual((await f.get(second.task_id)).task.tags,['blocked: planning']);
  assert.equal((await f.get(second.task_id)).attempts.length,0);
});

test('only a clean read-only planner timeout receives a single fresh attempt',async t=>{
  const {reconcilePlanning,executePlanning}=await import('../src/native-planning.mjs');
  for(const [overrides,canRetry] of [[{},true],[{credentialCheckin:'unconfirmed'},false],[{containerStopped:false},false],
    [{commandCount:1},false],[{executionProgress:undefined},false],[{executionProgress:{lastCommand:{status:'failed'},commands:[{}]}},false],
    [{artifactsCredentialRevocation:'pending'},false]]){
    const f=fixture(t);f.env.NATIVE_TASK_PLANNING='required';
    const id=await f.create('Plan the saved design material order');await f.action(id,'ready');
    f.env.CODEX_RUNTIME.execute=async()=>({state:'failed',reason:'execution_timeout',result:{
      containerStopped:true,credentialCheckin:'confirmed',commandCount:0,executionProgress:{lastCommand:null,commands:[]},...overrides}});
    const deliver=async()=>{
      await reconcilePlanning(f.env);
      const run=f.sql.prepare('SELECT planning_run_id FROM native_tasks WHERE id=?').get(id).planning_run_id;
      assert.ok(run);await executePlanning(f.env,run);
    };
    await deliver();
    assert.equal((await f.get(id)).task.state,canRetry?'ready':'blocked');
    if(canRetry){
      f.sql.prepare('UPDATE native_tasks SET planning_retry_at=0 WHERE id=?').run(id);
      await deliver();assert.equal((await f.get(id)).task.state,'blocked');
    }
  }
});

test('an ordinary completed receipt on a planning run gets one fresh planner after verified cleanup',async t=>{
  const {reconcilePlanning,executePlanning}=await import('../src/native-planning.mjs');
  const f=fixture(t);f.env.NATIVE_TASK_PLANNING='required';
  const id=await f.create('Change the heading');await f.action(id,'ready');
  f.env.CODEX_RUNTIME.execute=async task=>({state:'completed',result:{operation:'codex_exec',taskId:task.taskId,
    billingMode:'included_subscription',exitCode:0,threadId:'old-runner',turnCompleted:true,commandCount:1,
    finalMessage:'A regular task receipt',containerStopped:true,credentialCheckin:'confirmed'}});
  const deliver=async()=>{
    await reconcilePlanning(f.env);
    const run=f.sql.prepare('SELECT planning_run_id FROM native_tasks WHERE id=?').get(id).planning_run_id;
    assert.ok(run);await executePlanning(f.env,run);return run;
  };
  const first=await deliver();
  assert.equal((await f.get(id)).task.state,'ready');
  assert.equal((await f.get(id)).task.execution_plan,null);
  f.sql.prepare('UPDATE native_tasks SET planning_retry_at=0 WHERE id=?').run(id);
  assert.notEqual(await deliver(),first);
  const task=(await f.get(id)).task;
  assert.equal(task.state,'blocked');
  assert.match(task.blocker.reason,/without an intake decision/);
});

test('planning supplies a pinned dependency to implementation and blocks unavailable contracts at intake',async t=>{
  const {reconcilePlanning,executePlanning}=await import('../src/native-planning.mjs');
  const f=fixture(t);
  f.env.NATIVE_TASK_PLANNING='required';
  const url='https://github.com/from-trees/ctron-parametric-object/tree/main/proposals/parametric-folds';
  const source={repository:'from-trees/ctron-parametric-object',url,commit:'a'.repeat(40),files:[{path:'proposals/parametric-folds/schema.json',content:'{"version":2}'}]};
  let reads=0,plannerCalls=0,implementation;
  f.env.CODEX_RUNTIME.readPlanningReferences=async links=>{
    assert.deepEqual(links,[url]);reads++;
    return reads===1?{references:[source]}:{error:url+' — GitHub returned HTTP 404.'};
  };
  f.env.CODEX_RUNTIME.execute=async task=>{
    const planning=task.verification==='intake_plan_v1';
    if(planning){assert.deepEqual(task.planningContext.githubReferences,[source]);plannerCalls++;}
    else implementation=task;
    return {state:'completed',result:{operation:'codex_exec',taskId:task.taskId,billingMode:'included_subscription',exitCode:0,threadId:'fixture',turnCompleted:true,
      commandCount:planning?0:1,containerStopped:true,credentialCheckin:'confirmed',
      intake:{decision:'ready',outcome:'Implement the v2 contract.',steps:['Validate the supplied schema.'],checks:['An invalid version is rejected.'],questions:[]}}};
  };
  for(const ok of [true,false]){
    const task=await f.create();
    f.sql.prepare('UPDATE native_tasks SET instructions=? WHERE id=?').run('Implement '+url,task);
    await f.action(task,'ready');
    await reconcilePlanning(f.env);
    const run=f.sql.prepare('SELECT planning_run_id AS id FROM native_tasks WHERE id=?').get(task);
    await executePlanning(f.env,run.id);
    await executePlanning(f.env,run.id);
    await reconcileNativeTasks(f.env);
    const detail=await f.get(task);
    if(ok){
      const attempt=detail.attempts[0];
      await executeNativeAttempt(f.env,attempt.id,1);
      assert.deepEqual(implementation.githubReferences,[source]);
      assert.match(implementation.executionPlan,new RegExp(source.commit));
    }else{
      assert.equal(detail.task.state,'blocked');
      assert.equal(detail.attempts.length,0);
      assert.match(detail.task.scheduling_blocker_json??JSON.stringify(detail.task),/HTTP 404/);
    }
  }
  assert.equal(reads,2);assert.equal(plannerCalls,1);
});

const manualPlanDecision={decision:'ready',outcome:'Storefront displays the specified heading.',steps:['Replace the homepage heading with the requested copy.'],checks:['Check the heading text in the rendered storefront.'],questions:[]};
function manualPlanner(f,{fail=false}={}){
  f.env.NATIVE_TASK_PLANNING='required';
  f.env.REPOSITORY_EXECUTION={create:async()=>{}};
  f.env.CODEX_RUNTIME.execute=async task=>fail
    ?{state:'blocked',reason:'task_agent_blocked',result:{containerStopped:true,credentialCheckin:'confirmed'}}
    :{state:'completed',result:{operation:'codex_exec',taskId:task.taskId,billingMode:'included_subscription',exitCode:0,threadId:'fixture',turnCompleted:true,
      commandCount:0,intake:manualPlanDecision,containerStopped:true,credentialCheckin:'confirmed'}};
}
test('Cabinitron #51: manual Ready without a plan immediately plans and continues once despite scheduler and delivery races',async t=>{
  const {reconcilePlanning,executePlanning}=await import('../src/native-planning.mjs');
  const f=fixture(t);manualPlanner(f);
  const id=await f.create('Cabinitron task #51');await f.action(id,'ready');
  const request=crypto.randomUUID(),version=(await f.get(id)).task.version;
  const responses=await Promise.all([
    f.request('POST',`/${id}/force-run`,{version,confirmed:true,attempt_id:request}),
    reconcilePlanning(f.env),reconcileNativeTasks(f.env),
    f.request('POST',`/${id}/force-run`,{version,confirmed:true,attempt_id:request})
  ]);
  assert.equal(responses[0].status,202);assert.equal(responses[3].status,202);
  const started=await responses[0].json();assert.equal(started.stage,'planning');assert.equal(started.status,'queued');assert.ok(started.planning_run_id);assert.equal(started.attempt_id,undefined);
  assert.equal(f.env.PLANNING_QUEUE.sent.some(m=>m.type==='native_planning'),false);
  assert.equal(f.env.DISPATCH_QUEUE.sent.some(m=>m.type==='native_planning'),false);
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM native_planning_runs').get().n,1);
  const planning=started.planning_run_id;
  await Promise.all([executePlanning(f.env,planning),executePlanning(f.env,planning)]);
  // No scheduler tick is needed for immediate implementation.
  assert.equal((await f.get(id)).attempts.length,1);assert.equal((await f.get(id)).attempts[0].state,'running');
  await Promise.all([reconcileNativeTasks(f.env),executePlanning(f.env,planning),reconcilePlanning(f.env)]);
  assert.equal((await f.get(id)).attempts.length,1);
  const replay=await (await f.request('POST',`/${id}/force-run`,{version,confirmed:true,attempt_id:request})).json();
  assert.equal(replay.stage,'implementation');assert.equal(replay.status,'running');assert.equal(replay.attempt_id,request);
});

test('manual Ready with plan dispatches implementation directly and reports its actual stage',async t=>{
  const f=fixture(t);manualPlanner(f);const id=await f.create();await f.action(id,'ready');
  f.sql.prepare('UPDATE native_tasks SET execution_plan=? WHERE id=?').run('Published plan',id);
  const response=await f.action(id,'force-run',{confirmed:true,attempt_id:crypto.randomUUID()});
  assert.equal(response.status,202);const body=await response.json();assert.equal(body.stage,'implementation');assert.equal(body.status,'running');
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM native_planning_runs').get().n,0);
});

test('manual start adopts scheduler intake already in flight and continues it immediately',async t=>{
  const {reconcilePlanning,executePlanning}=await import('../src/native-planning.mjs');
  const f=fixture(t);manualPlanner(f);const id=await f.create();await f.action(id,'ready');
  await reconcilePlanning(f.env);
  const scheduled=(await f.get(id)).task.planning_run_id;
  const request=crypto.randomUUID();
  const admitted=await (await f.action(id,'start',{attempt_id:request})).json();
  assert.equal(admitted.stage,'planning');assert.equal(admitted.planning_run_id,scheduled);
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM native_planning_runs').get().n,1);
  await Promise.all([executePlanning(f.env,scheduled),executePlanning(f.env,scheduled),reconcileNativeTasks(f.env)]);
  const attempts=(await f.get(id)).attempts;
  assert.equal(attempts.length,1);assert.equal(attempts[0].id,request);assert.equal(attempts[0].state,'queued');
  await Promise.all([executePlanning(f.env,scheduled),reconcilePlanning(f.env),reconcileNativeTasks(f.env)]);
  assert.equal((await f.get(id)).attempts.length,1);
});

test('manual planner failure stops continuation, preserves actionable blocker, and retries only after Unblock',async t=>{
  const {executePlanning}=await import('../src/native-planning.mjs');
  const f=fixture(t);manualPlanner(f,{fail:true});const id=await f.create();await f.action(id,'ready');
  const request=crypto.randomUUID();const started=await (await f.action(id,'start',{attempt_id:request})).json();
  await executePlanning(f.env,started.planning_run_id);
  const failed=await (await f.action(id,'start',{attempt_id:request})).json();
  assert.equal(failed.status,'blocked');assert.equal(failed.stage,'planning');assert.match(failed.blocker.required_intervention,/unblock/i);
  assert.equal((await f.get(id)).attempts.length,0);
  await f.action(id,'unblock');manualPlanner(f);
  assert.equal((await (await f.action(id,'start',{attempt_id:request})).json()).status,'stopped');
  const retry=await (await f.action(id,'start',{attempt_id:crypto.randomUUID()})).json();
  await executePlanning(f.env,retry.planning_run_id);
  assert.equal((await f.get(id)).attempts.length,1);assert.equal((await f.get(id)).attempts[0].state,'queued');
  await executePlanning(f.env,started.planning_run_id);
  assert.equal((await f.get(id)).attempts.length,1);
});

test('manual planning reports blocked dependencies, and continuation rechecks dependencies and capacity',async t=>{
  const {executePlanning}=await import('../src/native-planning.mjs');
  const f=fixture(t);manualPlanner(f);const parent=await f.create(),id=await f.create();
  await f.action(id,'dependencies',{dependencies:[parent]});await f.action(id,'ready');
  let response=await f.action(id,'start',{attempt_id:crypto.randomUUID()});assert.equal(response.status,409);
  assert.equal((await response.json()).blocker.reason,'dependencies');assert.equal((await f.get(id)).task.waiting_reason,'dependencies');
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM native_planning_runs').get().n,0);
  // Satisfy then regress a dependency while planning is in flight.
  const run=crypto.randomUUID();f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,result_json) VALUES (?,'parent','completed','codex','{}')").run(run);
  f.sql.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES (?,?,'fixture')").run(run,parent);
  const request=crypto.randomUUID(),started=await (await f.action(id,'start',{attempt_id:request})).json();
  f.sql.prepare("UPDATE standalone_tasks SET state='blocked' WHERE id=?").run(run);
  await executePlanning(f.env,started.planning_run_id);
  assert.equal((await f.get(id)).attempts.length,0);
  response=await f.action(id,'start',{attempt_id:request});assert.equal((await response.json()).blocker.reason,'dependencies');
  f.sql.prepare("UPDATE standalone_tasks SET state='completed' WHERE id=?").run(run);
  await reconcileNativeTasks(f.env);assert.equal((await f.get(id)).attempts.length,1);
});

test('MCP start reports planning and continuation stages and actionable dependency blockers',async t=>{
  const {executePlanning}=await import('../src/native-planning.mjs');
  const f=fixture(t);manualPlanner(f);const id=await f.create();await f.action(id,'ready');
  const args={task_id:id,version:(await f.get(id)).task.version,request_id:crypto.randomUUID()};
  const call=async arguments_=>(await (await chatgptMcp('tester@from-trees.com',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'start_task_execution',arguments:arguments_}},f.env)).json()).result;
  const planning=await call(args);assert.equal(planning.isError,undefined);assert.equal(planning.structuredContent.stage,'planning');assert.equal(planning.structuredContent.attemptUrl,undefined);
  await executePlanning(f.env,planning.structuredContent.planning_run_id);
  const implementation=await call(args);assert.equal(implementation.structuredContent.stage,'implementation');assert.equal(implementation.structuredContent.status,'queued');assert.match(implementation.structuredContent.attemptUrl,new RegExp(args.request_id));
  const child=await f.create();await f.action(child,'dependencies',{dependencies:[id]});await f.action(child,'ready');
  const blocked=await call({task_id:child,version:(await f.get(child)).task.version,request_id:crypto.randomUUID()});
  assert.equal(blocked.isError,true);assert.equal(blocked.structuredContent.stage,'planning');assert.equal(blocked.structuredContent.blocker.reason,'dependencies');assert.match(blocked.structuredContent.error.message,/dependencies/);
});

test('forced continuation retains its reservation during deployment while scheduled implementation is busy',async t=>{
  const {executePlanning,reconcilePlanning}=await import('../src/native-planning.mjs');
  const f=fixture(t);manualPlanner(f);const id=await f.create();await f.action(id,'ready');
  const request=crypto.randomUUID(),started=await (await f.action(id,'force-run',{confirmed:true,attempt_id:request})).json();
  const busy=crypto.randomUUID();f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor) VALUES (?,'busy','running','codex')").run(busy);
  f.sql.prepare("INSERT INTO runtime_release_hold(singleton,owner,expires_at) VALUES(1,'fixture',unixepoch()+600)").run();
  await executePlanning(f.env,started.planning_run_id);
  const replay=await (await f.action(id,'force-run',{confirmed:true,attempt_id:request})).json();
  assert.equal(replay.stage,'implementation');assert.equal(replay.blocker.reason,'runtime_deployment');
  await reconcilePlanning(f.env);assert.equal((await f.get(id)).attempts.length,0);assert.equal((await f.get(id)).task.waiting_reason,'runtime_deployment');
  f.sql.prepare('DELETE FROM runtime_release_hold').run();
  await Promise.all([reconcilePlanning(f.env),reconcileNativeTasks(f.env)]);
  assert.equal((await f.get(id)).attempts.length,1);assert.equal((await f.get(id)).attempts[0].force_immediate,1);
});

test('published plan manual and scheduler admission races create one implementation and no planner',async t=>{
  const f=fixture(t);manualPlanner(f);const id=await f.create();await f.action(id,'ready');
  f.sql.prepare('UPDATE native_tasks SET execution_plan=? WHERE id=?').run('Published plan',id);
  const version=(await f.get(id)).task.version;
  await Promise.all([reconcileNativeTasks(f.env),
    f.request('POST',`/${id}/force-run`,{version,confirmed:true,attempt_id:crypto.randomUUID()}),
    f.request('POST',`/${id}/start`,{version,attempt_id:crypto.randomUUID()})]);
  assert.equal((await f.get(id)).attempts.length,1);
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM native_planning_runs').get().n,0);
});

test('scheduled intake waits for an upstream implementation and admits other Ready work',async t=>{
  const {reconcilePlanning}=await import('../src/native-planning.mjs');
  const f=fixture(t);manualPlanner(f);
  const parent=await f.create('Design shared warning controls');
  const child=await f.create('Use the published warning controls');
  const other=await f.create('Unrelated eligible work');
  await f.action(child,'dependencies',{dependencies:[parent]});
  await f.action(child,'ready');await f.action(other,'ready');await reconcilePlanning(f.env);
  assert.equal((await f.get(child)).task.state,'ready');
  assert.equal((await f.get(child)).task.planning_run_id,null);
  assert.ok((await f.get(other)).task.planning_run_id);
});
test('manual transient planning retry retains continuation and queue send failures recover through the outbox',async t=>{
  const {executePlanning,reconcilePlanning}=await import('../src/native-planning.mjs');
  const f=fixture(t);manualPlanner(f);const id=await f.create();await f.action(id,'ready');
  const send=f.env.PLANNING_QUEUE.send;
  f.env.PLANNING_QUEUE.send=async()=>{throw Error('queue unavailable');};
  const request=crypto.randomUUID(),started=await (await f.action(id,'start',{attempt_id:request})).json();
  assert.ok(started.planning_run_id);assert.equal((await f.get(id)).attempts.length,0);
  f.env.PLANNING_QUEUE.send=send;await reconcilePlanning(f.env);
  assert.ok(f.env.PLANNING_QUEUE.sent.some(m=>m.taskId===started.planning_run_id));
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'credential_pool_busy',result:{containerStopped:true,credentialWait:{outcome:'credential_pool_busy'}}});
  await executePlanning(f.env,started.planning_run_id);
  const wait=await (await f.action(id,'start',{attempt_id:request})).json();assert.equal(wait.status,'waiting');assert.equal(wait.blocker.reason,'service_retry');
  assert.equal((await f.get(id)).attempts.length,0);
  f.sql.prepare('UPDATE native_tasks SET planning_retry_at=unixepoch()-1 WHERE id=?').run(id);
  manualPlanner(f);await Promise.all([reconcilePlanning(f.env),reconcilePlanning(f.env)]);
  const retry=(await f.get(id)).task.planning_run_id;assert.notEqual(retry,started.planning_run_id);
  await executePlanning(f.env,retry);
  assert.equal((await f.get(id)).attempts.length,1);assert.equal((await f.get(id)).attempts[0].id,request);
});

test('a retired ambiguous GitHub run adopts only its verified publisher review and tracks its exact deployment',async t=>{
  const {observeRetiredGithubReviews}=await import('../src/retired-github-reviews.mjs');
  const f=fixture(t),id=await f.create(),run=crypto.randomUUID();
  await f.action(id,'ready');await f.action(id,'start',{attempt_id:run});
  const original=JSON.stringify({runnerRetired:true,credentialCheckin:'unconfirmed'});
  f.sql.prepare("UPDATE standalone_tasks SET state='blocked',error='Cloud runtime: execution_acceptance_ambiguous',result_json=? WHERE id=?").run(original,run);
  const head='1'.repeat(40),merge='2'.repeat(40),base='3'.repeat(40);
  const source={adapter:'github',repository:'example/project',ref:'main'};
  const common={taskId:id,attemptId:run,changeId:id,operation:'create',idempotencyKey:'metis-review-'+'a'.repeat(64),changeSetDigest:'b'.repeat(64)};
  const intent={...common,snapshot:{source,revision:base}};
  const receipt={version:1,...common,adapter:'github',repository:source.repository,targetRef:'main',baseRevision:base,parentIdempotencyKey:null,
    review:{id:'12',url:'https://github.com/example/project/pull/12',revision:head}};
  const save=f.sql.prepare('INSERT OR REPLACE INTO repository_records(key,value) VALUES (?,?)');
  save.run('execution:'+run,JSON.stringify({state:'completed',intent}));
  const publish=r=>save.run('publication:'+common.idempotencyKey,JSON.stringify({receipt:r}));
  const poll=async()=>{f.sql.prepare('UPDATE native_tasks SET review_checked_at=NULL WHERE id=?').run(id);await observeRetiredGithubReviews(f.env);return (await f.get(id)).task;};
  let calls=0,integrated=false,wrong=false;
  f.env.CODEX_RUNTIME.observeRecordedGithubReview=async(binding,input)=>{
    calls++;assert.deepEqual(input.publication,receipt);
    return {version:1,review:{id:'12',revision:head,state:integrated?'integrated':'open',approval:'unknown'},
      checks:{state:'passed',revision:head},integration:{state:integrated?'integrated':'not_integrated',revision:integrated?merge:null},
      deployment:{state:integrated?'succeeded':'not_started',revision:integrated?(wrong?head:merge):null}};
  };
  publish({...receipt,attemptId:crypto.randomUUID()});
  assert.equal((await poll()).state,'blocked');assert.equal(calls,0);
  publish(receipt);assert.equal((await poll()).state,'in_review');assert.equal(calls,1);
  integrated=true;wrong=true;assert.equal((await poll()).state,'in_review');
  wrong=false;const done=await poll();assert.equal(done.state,'completed');assert.equal(done.recovered_review.deployedRevision,merge);
  assert.equal(f.sql.prepare('SELECT result_json FROM standalone_tasks WHERE id=?').get(run).result_json,original);
});

test('a held checkpoint restores directly into its verified child review only for the current brief and closed leases',async t=>{
  const f=fixture(t),task=await f.create('Restore the fastener diff'),attempt=crypto.randomUUID();
  const source={adapter:'artifacts',repository:'from-trees/cabinitron',ref:'main'};
  const checkpoint='a'.repeat(40),anchor='b'.repeat(40),middle='c'.repeat(40),base='d'.repeat(40),head='e'.repeat(40);
  const id='1'.repeat(32),parentId='2'.repeat(32),grandId='3'.repeat(32);
  const brief='Inspect fasteners in a read-only design.';
  f.sql.prepare("UPDATE native_tasks SET phase='ready',instructions=?,data_json=? WHERE id=?").run(brief,JSON.stringify({repositoryBinding:'cabinitron'}),task);
  const result={containerStopped:true,credentialCheckin:'confirmed',artifactsCredentialRevocation:'confirmed'};
  f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,error,result_json) VALUES(?,'Old brief','failed','codex','Cloud runtime: execution_timeout',?)").run(attempt,JSON.stringify(result));
  f.sql.prepare('INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES(?,?,?)').run(attempt,task,'tester');
  f.sql.prepare('UPDATE native_tasks SET manual_unblocked_attempt_id=? WHERE id=?').run(attempt,task);
  f.sql.prepare('INSERT INTO repository_records(key,value) VALUES(?,?)').run('execution:'+attempt,JSON.stringify({
    snapshot:{revision:checkpoint,source},changeSet:{baseRevision:checkpoint,source,changes:[{path:'UI.tsx'}]}}));
  assert.equal((await f.action(task,'archive',{request_id:crypto.randomUUID()})).status,200);
  const row={id,head,base,parentId,status:'open',files:['UI.tsx'],description:'https://metis.from-trees.com/tasks/'+task};
  const parent={id:parentId,head:base,base:middle,parentId:grandId,status:'approved',branch:'parent'};
  const grand={id:grandId,head:middle,base:anchor,status:'landed',approvedBy:'staff',branch:'grand'};
  const state={main:'f'.repeat(40),mainOrder:['f'.repeat(40),middle,anchor,checkpoint],checkedAt:new Date().toISOString(),
    observedHeads:[middle],included:{['f'.repeat(40)]:[middle]},refs:{parent:base}};
  const {inspectRecoveredReview}=await import('../src/recovered-cabinitron-review.mjs');
  f.env.CODEX_RUNTIME.inspectRecoveredReview=input=>inspectRecoveredReview({fetch:async request=>{
    const resource=new URL(request.url).pathname.split('/').pop();
    return Response.json(resource==='state'?state:{revision:resource===id?row:resource===parentId?parent:grand});
  }},input);
  const body={attempt_id:attempt,review_id:id,review_head:head,review_base:base};
  const attach=()=>f.action(task,'attach-review',{...body,restore_with_review:true});
  assert.equal((await f.action(task,'attach-review',body)).status,409);
  assert.equal((await attach()).status,409);
  row.description+='\nMétis brief SHA-256: '+Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(brief))).toString('hex');
  grand.head=checkpoint;assert.equal((await attach()).status,409);grand.head=middle;
  f.sql.prepare('UPDATE standalone_tasks SET result_json=? WHERE id=?').run(JSON.stringify({...result,credentialCheckin:'unconfirmed'}),attempt);
  assert.equal((await attach()).status,409);
  assert.ok((await f.get(task)).task.archived_at);
  f.sql.prepare('UPDATE standalone_tasks SET result_json=? WHERE id=?').run(JSON.stringify(result),attempt);
  assert.equal((await attach()).status,200);
  const detail=await f.get(task);
  assert.equal(detail.task.archived_at,null);
  assert.equal(detail.task.recovered_review.head,head);
  assert.equal(detail.task.recovered_review.restoredFromArchive,true);
  assert.equal(detail.task.state,'in_review');
  assert.equal(detail.attempts.length,1);
});

test('verified conflict resolution closes queued work during a release without creating another attempt',async t=>{
  const {observeQueuedConflictResolutions}=await import('../src/native-rework.mjs');
  const f=fixture(t),q=await submittedReworkTask(f),busy=await f.create('occupant');
  await f.action(busy,'ready');await f.action(busy,'start',{attempt_id:crypto.randomUUID()});
  assert.equal((await f.action(q.id,'rework',q.request)).status,202);
  f.sql.prepare("UPDATE native_tasks SET execution_plan='Resolve the conflicts' WHERE id=?").run(q.id);
  const request=q.request,head='b'.repeat(40),base='c'.repeat(40);
  const proof={repository:q.target.repository,targetRef:'main',url:q.target.review.url,number:q.target.review.id,
    originalHead:q.target.review.revision,head,base,requiredChecks:['verify'],observedAt:new Date().toISOString()};
  let result={wait:'review_checks'};
  f.env.CODEX_RUNTIME.repositoryReworkStatus=async(binding,input)=>{
    assert.equal(binding,'example');assert.equal(input.verifyConflictResolution,true);return result;
  };
  const poll=async()=>{f.sql.prepare('UPDATE native_rework_requests SET resolution_checked_at=NULL WHERE id=?').run(request.attempt_id);await observeQueuedConflictResolutions(f.env);};
  await poll();
  assert.equal((await f.get(q.id)).task.state,'plan_ready');
  result={resolution:{...proof,originalHead:head}};await poll();
  assert.equal((await f.get(q.id)).rework_requests[0].state,'queued');
  result={resolution:proof};await poll();await poll();
  const d=await f.get(q.id);assert.equal(d.task.state,'completed');assert.equal(d.attempts.length,1);
  assert.deepEqual(d.attempts[0].result.repository.publication.receipt,q.target);
  assert.equal(d.rework_requests[0].state,'resolved');assert.equal(d.rework_requests[0].dispatched_at,null);
  assert.deepEqual(JSON.parse(d.rework_requests[0].resolution_json),proof);
  assert.equal(d.history.filter(h=>h.kind==='rework_resolved').length,1);
  assert.equal((await (await f.action(q.id,'rework',request)).json()).rework_state,'resolved');
  const board=await (await f.request('GET','/board')).json();assert.ok(board.cards.some(c=>c.id===q.id&&c.lane==='completed'));
});

test('a deployed conflict-only review clears its own terminal blocker and archives after exact evidence',async t=>{
  const {observeQueuedConflictResolutions}=await import('../src/native-rework.mjs');
  const f=fixture(t),q=await submittedReworkTask(f),busy=await f.create();
  await f.action(busy,'ready');await f.action(busy,'start',{attempt_id:crypto.randomUUID()});
  await f.action(q.id,'rework',q.request);
  const merge='c'.repeat(40);
  const observe=revision=>f.sql.prepare("UPDATE standalone_tasks SET result_json=json_set(result_json,'$.repository.publication.observation',json(?)) WHERE id=?")
    .run(JSON.stringify({review:{id:q.target.review.id,revision:q.target.review.revision,state:'integrated'},integration:{state:'integrated',revision:merge},deployment:{state:'succeeded',revision}}),q.attempt_id);
  observe('b'.repeat(40));
  f.sql.prepare("UPDATE standalone_tasks SET state='completed' WHERE id IN (SELECT id FROM native_task_attempts WHERE task_id=?)").run(busy);
  await reconcileNativeTasks(f.env);assert.equal((await f.get(q.id)).task.state,'blocked');
  await observeQueuedConflictResolutions(f.env);assert.equal((await f.get(q.id)).task.archived,false);
  observe(merge);await observeQueuedConflictResolutions(f.env);
  const detail=await f.get(q.id);
  assert.equal(detail.rework_requests[0].state,'resolved');assert.equal(detail.task.archived,true);assert.equal(detail.attempts.length,1);
});

test('conflict recognition migration preserves existing queued and dispatched requests and their history',t=>{
  let expected;
  const f=fixture(t,{beforeConflictResolutionMigration(sql){
    for(const state of ['queued','dispatched']){
      const task=crypto.randomUUID(),attempt=crypto.randomUUID();
      sql.prepare("INSERT INTO native_tasks(id,title,instructions,data_json,created_by) VALUES(?,'T','Original','{}','operator')").run(task);
      sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor) VALUES(?,'Original','completed','codex')").run(attempt);
      sql.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES(?,?,'operator')").run(attempt,task);
      sql.prepare("INSERT INTO native_rework_requests(id,task_id,target_attempt_id,target_json,reason,instructions,execution_instructions,requested_by,state,created_at,dispatched_at) VALUES(?,?,?,'{}','resolve_conflicts','resolve conflicts','original request','operator',?,100,?)")
        .run(crypto.randomUUID(),task,attempt,state,state==='dispatched'?102:null);
    }
    expected=sql.prepare('SELECT * FROM native_rework_requests ORDER BY rowid').all();
  }});
  const rows=f.sql.prepare('SELECT * FROM native_rework_requests ORDER BY rowid').all();
  for(const [index,{resolution_json,resolution_checked_at,...old}] of rows.entries()){
    assert.deepEqual(old,{...expected[index]});assert.equal(resolution_checked_at,null);assert.equal(resolution_json,null);
  }
  assert.equal(rows.length,2);
  assert.deepEqual(f.sql.prepare('PRAGMA foreign_key_check').all(),[]);
  const objects=f.sql.prepare("SELECT name FROM sqlite_schema WHERE name IN ('native_task_deployment_archive','native_child_diff_parents','invalidate_rework_plan','native_rework_pending')").all();
  assert.equal(objects.length,4);
});

test('operator attaches an exact GitHub review after planning without dispatch, and exact deployment releases its dependent',async t=>{
  const {refreshPlanningGithubReviews}=await import('../src/planning-github-review.mjs');
  const f=fixture(t),task=await f.create(),child=await f.create(),plan=crypto.randomUUID();
  await f.action(child,'dependencies',{dependencies:[task]});
  const settings={binding:'design',repository:'example/design',ref:'main',requiredChecks:['verify'],requiredDeploymentWorkflows:['CI']};
  f.sql.prepare("INSERT INTO repository_registrations(binding,settings_json,updated_by) VALUES('design',?,'operator')").run(JSON.stringify(settings));
  f.sql.prepare("UPDATE native_tasks SET phase='ready',data_json=?,scheduling_blocker_json=? WHERE id=?")
    .run(JSON.stringify({repositoryBinding:'design'}),JSON.stringify({tag:'blocked: planning',reason:'old failure'}),task);
  f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,result_json) VALUES(?,'plan','blocked','codex','{\"containerStopped\":true}')").run(plan);
  f.sql.prepare("INSERT INTO native_planning_runs(id,task_id,context_json) VALUES(?,?,'{}')").run(plan,task);
  const input={review_number:40,review_head:'a'.repeat(40)},attach=()=>f.action(task,'attach-github-review',input);
  let observed={state:'mismatch'};
  f.env.CODEX_RUNTIME.inspectPlanningGithubReview=async(binding,p)=>{
    assert.equal(binding,'design');assert.equal(p.taskId,task);assert.equal(p.head,input.review_head);
    assert.equal(p.briefSha256,(await f.get(task)).task.brief_sha256??p.briefSha256);
    assert.equal(p.url,'https://github.com/example/design/pull/40');return observed;
  };
  assert.equal((await attach()).status,409);
  observed={state:'in_review',checks:'passed'};
  f.sql.prepare('UPDATE native_tasks SET planning_run_id=? WHERE id=?').run(plan,task);
  assert.equal((await attach()).status,409);
  f.sql.prepare('UPDATE native_tasks SET planning_run_id=NULL WHERE id=?').run(task);
  assert.equal((await attach()).status,200);assert.equal((await attach()).status,200);
  const detail=await f.get(task);assert.equal(detail.task.state,'in_review');assert.equal(detail.attempts.length,0);
  assert.equal(detail.task.recovered_review.planningRunId,plan);
  assert.equal(JSON.parse(detail.history.at(-1).evidence_json).previousBlocker.reason,'old failure');
  assert.equal((await f.get(child)).dependencies[0].satisfied,0);
  observed={state:'deployed',deployedRevision:'b'.repeat(40)};
  f.sql.prepare('UPDATE native_tasks SET review_checked_at=0 WHERE id=?').run(task);
  await refreshPlanningGithubReviews(f.env);
  assert.equal((await f.get(task)).task.state,'completed');
  assert.equal((await f.get(child)).dependencies[0].satisfied,1);
  assert.equal(f.env.DISPATCH_QUEUE.sent.length,0);
});

test('operator recovers an exact GitHub PR without rerunning a stopped implementation',async t=>{
  const f=fixture(t),task=await f.create(),attempt=crypto.randomUUID();
  const settings={binding:'ftops',repository:'example/ftops',ref:'main',requiredChecks:[],requiredDeploymentWorkflows:['CI']};
  f.sql.prepare("INSERT INTO repository_registrations(binding,settings_json,updated_by) VALUES('ftops',?,'operator')").run(JSON.stringify(settings));
  f.sql.prepare("UPDATE native_tasks SET phase='ready',data_json=?,execution_plan='Plan' WHERE id=?")
    .run(JSON.stringify({repositoryBinding:'ftops'}),task);
  f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,result_json) VALUES(?,'Implement','blocked','codex','{}')").run(attempt);
  f.sql.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES(?,?,'operator')").run(attempt,task);
  f.env.CODEX_RUNTIME.inspectPlanningGithubReview=async(binding,proof)=>{
    assert.equal(binding,'ftops');assert.equal(proof.attemptId,attempt);
    return {state:'in_review',checks:'passed'};
  };
  const input={review_number:46,review_head:'c'.repeat(40),attempt_id:attempt};
  assert.equal((await f.action(task,'attach-github-review',input)).status,409);
  f.sql.prepare("UPDATE standalone_tasks SET result_json=? WHERE id=?").run(JSON.stringify({containerStopped:true}),attempt);
  assert.equal((await f.action(task,'attach-github-review',{...input,attempt_id:crypto.randomUUID()})).status,409);
  assert.equal((await f.action(task,'attach-github-review',input)).status,200);
  const detail=await f.get(task);
  assert.equal(detail.task.state,'in_review');
  assert.equal(detail.task.recovered_review.attemptId,attempt);
  assert.equal(detail.attempts.length,1);
  assert.equal(detail.attempts[0].state,'blocked');
  assert.equal(f.env.DISPATCH_QUEUE.sent.length,0);
});

test('three independent forced workflows span intake and implementation alongside both scheduled workers',async t=>{
  const {executePlanning,reconcilePlanning}=await import('../src/native-planning.mjs');
  const f=fixture(t);manualPlanner(f);
  const workflows=new Map();
  f.env.REPOSITORY_EXECUTION.create=async({id,params})=>{workflows.set(id,params);};
  const scheduledPlan=await f.create('Scheduled planning'),scheduledImpl=await f.create('Scheduled implementation');
  for(const id of [scheduledPlan,scheduledImpl])await f.action(id,'ready');
  f.sql.prepare("UPDATE native_tasks SET execution_plan='Approved plan' WHERE id=?").run(scheduledImpl);
  await reconcilePlanning(f.env);await reconcileNativeTasks(f.env);
  assert.equal((await f.get(scheduledPlan)).task.state,'planning');
  assert.equal((await f.get(scheduledImpl)).attempts.length,1);
  const ids=await Promise.all(['A','B','C','D'].map(f.create));
  for(const id of ids)await f.action(id,'ready');
  const force=id=>f.action(id,'force-run',{confirmed:true,attempt_id:crypto.randomUUID()});
  const responses=await Promise.all(ids.map(force));
  assert.equal(responses.filter(r=>r.status===202).length,3);
  const overflow=ids[responses.findIndex(r=>r.status===409)];
  assert.ok(overflow);assert.equal((await responses.find(r=>r.status===409).json()).blocker.reason,'force_capacity');
  const directPlans=[...workflows.values()];assert.equal(directPlans.length,3);
  assert.ok(directPlans.every(p=>p.stage==='planning'));
  for(const plan of directPlans){
    await executePlanning(f.env,plan.id,1,'scheduled');
    assert.equal(f.sql.prepare('SELECT state FROM standalone_tasks WHERE id=?').get(plan.id).state,'queued');
    await executePlanning(f.env,plan.id,1,'direct');
    assert.equal((await force(overflow)).status,409);
  }
  const implementations=[...workflows.values()].filter(p=>!p.stage);
  assert.equal(implementations.length,3);
  assert.equal(f.env.DISPATCH_QUEUE.sent.length,1);assert.equal(f.env.PLANNING_QUEUE.sent.length,1);
  const released=implementations[0].id;
  f.sql.prepare("UPDATE standalone_tasks SET state='blocked',result_json='{}' WHERE id=?").run(released);
  assert.equal((await force(overflow)).status,409);
  f.sql.prepare(`UPDATE standalone_tasks SET result_json='{"runnerRetired":true}' WHERE id=?`).run(released);
  assert.equal((await force(overflow)).status,202);
});

test('force uses the pinned queued rework request and replays its actual implementation',async t=>{
  const {executePlanning}=await import('../src/native-planning.mjs');
  const f=fixture(t),q=await submittedReworkTask(f);manualPlanner(f);
  await f.action(q.id,'rework',q.request);
  const request=crypto.randomUUID();
  const start=await (await f.action(q.id,'force-run',{confirmed:true,attempt_id:request})).json();
  assert.ok(start.planning_run_id);
  await executePlanning(f.env,start.planning_run_id,1,'direct');
  const record=await f.get(q.id);
  assert.equal(record.attempts.length,2);assert.equal(record.attempts[0].id,q.request.attempt_id);
  assert.equal(record.attempts[0].force_immediate,1);assert.deepEqual(JSON.parse(record.attempts[0].rework_target_json),q.target);
  const replay=await (await f.action(q.id,'force-run',{confirmed:true,attempt_id:request})).json();
  assert.equal(replay.attempt_id,q.request.attempt_id);
  assert.equal(f.env.DISPATCH_QUEUE.sent.some(m=>m.taskId===q.request.attempt_id),false);
});

test('a verified retry of forced implementation stays direct while ordinary capacity is occupied',async t=>{
  const f=fixture(t);manualPlanner(f);
  const id=await f.create();await f.action(id,'ready');
  f.sql.prepare("UPDATE native_tasks SET execution_plan='Approved' WHERE id=?").run(id);
  const run=crypto.randomUUID();
  await f.action(id,'force-run',{attempt_id:run,confirmed:true});
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'credential_pool_busy',
    result:{containerStopped:true,credentialWait:{outcome:'credential_pool_busy'}}});
  await executeNativeAttempt(f.env,run,1,0);
  assert.ok((await f.get(id)).attempts[0].retry_at);
  f.sql.prepare('UPDATE native_task_attempts SET retry_at=unixepoch()-1 WHERE id=?').run(run);
  f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor) VALUES ('scheduled','Busy','running','codex')").run();
  await reconcileNativeTasks(f.env);
  const attempts=(await f.get(id)).attempts;
  assert.equal(attempts.length,2);assert.equal(attempts[0].force_immediate,1);
  assert.equal(attempts[0].retry_count,1);assert.equal(f.env.DISPATCH_QUEUE.sent.length,0);
});
