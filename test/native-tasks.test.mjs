import {reconcileNativeTasks} from '../src/native-scheduler.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {nativeTasksForIdentity,flushNativeOutbox} from '../src/native-tasks.mjs';
import worker from '../src/index.mjs';
import {chatgptMcp} from '../src/chatgpt-mcp.mjs';
import {proxyApi} from '../src/ui/api.mjs';
function fixture(t){
  const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());
  for(const file of ['0020_standalone_dispatch.sql','0021_standalone_d1_proof.sql','0022_standalone_codex_runner.sql','0023_native_tasks.sql','0024_repository_store.sql','0026_artifacts_task_authority.sql','0027_repository_registrations.sql','0028_native_scheduling.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
  let batches=Promise.resolve();
  const DB={prepare(query){let args=[];return {bind(...v){args=v;return this;},async first(){return sql.prepare(query).get(...args)??null;},async all(){return {results:sql.prepare(query).all(...args)};},async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}};},async batchResult(){return query.startsWith('SELECT') ? this.all() : this.run();}};},async batch(statements){const result=batches.then(async()=>{sql.exec('BEGIN');try{const out=[];for(const s of statements)out.push(await s.batchResult());sql.exec('COMMIT');return out;}catch(e){sql.exec('ROLLBACK');throw e;}});batches=result.catch(()=>{});return result;}};
  const env={DB,STANDALONE_CODEX_ENABLED:'true',CODEX_RUNTIME:{async execute(task){return {state:'completed',result:{operation:'codex_exec',taskId:task.taskId,billingMode:'included_subscription',exitCode:0,turnCompleted:true,threadId:'real-thread-test',commandCount:2,containerStopped:true}};}},DISPATCH_QUEUE:{sent:[],async send(body){this.sent.push(body);}}};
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
  f.env.DISPATCH_QUEUE.send=send;await flushNativeOutbox(f.env);assert.equal(f.env.DISPATCH_QUEUE.sent[0].taskId,run);
});
test('ambiguous native runtime retries the same identity and keeps the execution slot reserved',async t=>{
  const f=fixture(t),a=await f.create(),b=await f.create();await f.action(a,'ready');await f.action(b,'ready');
  f.env.CODEX_RUNTIME.execute=async()=>{throw Error('transport interrupted');};await f.action(a,'start',{attempt_id:crypto.randomUUID()});let retries=0;
  await worker.queue({messages:[{body:f.env.DISPATCH_QUEUE.sent[0],attempts:4,ack(){},retry(){retries++;}}]},f.env);
  assert.equal(retries,0);assert.equal((await f.get(a)).task.state,'retry_wait');assert.equal((await f.action(b,'start',{attempt_id:crypto.randomUUID()})).status,409);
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
  assert.equal((await f.action(id,'unblock',{request_id:crypto.randomUUID()})).status,202);
  assert.equal((await f.action(id,'start',{attempt_id:crypto.randomUUID()})).status,202);
  assert.equal((await f.get(id)).attempts.length,2);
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
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run(JSON.stringify({taskId:run,threadId:'original-thread',exitCode:0,repository:{binding:'example',publication:{state:'blocked',reason:'provider_transport_unknown'}}}),run);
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
  const record=await f.get(id);assert.equal(record.task.state,'retry_wait');assert.equal(record.attempts[0].thread_id,progress.threadId);assert.deepEqual(record.attempts[0].result,progress);assert.equal(record.attempts[0].error,'Cloud runtime: execution_timeout');
  const stored=f.sql.prepare('SELECT state,result_json FROM standalone_tasks WHERE id=?').get(attempt);assert.equal(stored.state,'blocked');assert.deepEqual(JSON.parse(stored.result_json),progress);
});

test('authenticated task API exposes isolated progress while running, preserves staleness evidence, and never fabricates completion',async t=>{
 const f=fixture(t),id=await f.create('Live'),other=await f.create('Other');await f.action(id,'ready');const attempt=crypto.randomUUID();await f.action(id,'start',{attempt_id:attempt});f.sql.prepare("UPDATE standalone_tasks SET state='running' WHERE id=?").run(attempt);
 const progress={threadId:'11111111-1111-4111-8111-111111111111',commandCount:1,private:'do not expose',executionProgress:{elapsedMs:5000,idleMs:1000,lastEvent:'item.completed:command_execution',commands:[{hint:'pnpm_test',status:'running',elapsedMs:4000,startedMs:1000,outputTail:'<script>test failure</script>'}],commandsTruncated:0,lastCommand:null}};
 f.sql.prepare('INSERT INTO repository_records(key,value,updated_at) VALUES(?,?,?)').run('progress:'+attempt,JSON.stringify(progress),100);
 let d=await f.get(id);assert.equal(d.attempts[0].state,'running');assert.equal(d.attempts[0].result,null);assert.equal(d.attempts[0].thread_id,progress.threadId);assert.equal(d.attempts[0].observed_progress.updated_at,100);assert.equal(d.attempts[0].observed_progress.running,true);assert.equal(d.attempts[0].observed_progress.private,undefined);assert.equal((await f.get(other)).attempts.length,0);assert.equal((await f.request('GET','/'+id,null,'outsider@example.com')).status,403);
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


test('binding filter is applied before the latest-task limit and includes standalone tasks',async t=>{
  const f=fixture(t);
  const old=crypto.randomUUID();
  f.sql.prepare("INSERT INTO native_tasks(id,title,instructions,data_json,created_by,created_at) VALUES (?,'Older binding','Run',?,'tester@from-trees.com',1)")
    .run(old,JSON.stringify({repositoryBinding:'retired-alias'}));
  for(let i=0;i<201;i++)await f.create('Standalone '+i);
  const list=async filter=>(await (await nativeTasksForIdentity('tester@from-trees.com','GET','/api/tasks',null,f.env,filter)).json());
  assert.deepEqual((await list(null)).bindings,['retired-alias']);
  assert.equal((await list(null)).tasks.some(task=>task.id===old),false);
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


test('Operations tracks only active tasks and published reviews until exact deployment is observed',async t=>{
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
    'Blocked':'attention','Publication blocked':'attention','Awaiting deployment':'completed','Queued':'in_progress','Ready':'ready',
  });
  assert.deepEqual((await read()).find(row=>row.title==='Awaiting deployment').repositoryBinding,'example');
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
  assert.equal(tools.length,19);
  assert.equal(tools.find(tool=>tool.name==='get_execution_attempt').annotations.readOnlyHint,true);
  assert.equal(tools.find(tool=>tool.name==='start_task_execution').annotations.destructiveHint,true);
  assert.equal((await call('get_status')).result.structuredContent.status,'operational');
  assert.equal((await call('create_task',{title:'Missing fields'})).error.code,-32602);
  assert.equal((await call('merge_pull_request',{})).error.code,-32601);
  const args={request_id:crypto.randomUUID(),title:'Chat capture',instructions:'Keep this Ready for later.',initial_state:'ready'};
  const {id,phase,version,url}=(await call('create_task',args)).result.structuredContent;
  assert.equal(phase,'ready');
  assert.equal(url,'https://metis.from-trees.com/tasks/'+id);
  assert.deepEqual((await call('create_task',args)).result.structuredContent,{id,phase,version,url});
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
    .run(JSON.stringify({repository:{canRework:true,publication}}),start.request_id);
  setPublication({state:'blocked',retryable:true});
  assert.equal((await call('retry_review_publication',run)).result.structuredContent.publication_id,run.request_id);
  f.sql.prepare("UPDATE repository_publication_jobs SET state='completed' WHERE id=?").run(run.request_id);
  setPublication({state:'published',receipt:{review:{url:'https://example.test/review/1'}}});
  const refresh={...run,request_id:crypto.randomUUID()};
  assert.equal((await call('refresh_review_status',refresh)).result.structuredContent.publication_id,refresh.request_id);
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
  assert.equal(record.task.state,'retry_wait');
  assert.equal(record.attempts.length,1);
  assert.equal(record.attempts[0].error,'Cloud runtime: execution_timeout');
  assert.equal((await f.action(id,'start',{attempt_id:crypto.randomUUID()})).status,409);
});

async function deliver(f,body=f.env.DISPATCH_QUEUE.sent.at(-1)){
  await worker.queue({messages:[{body,attempts:1,ack(){},retry(){assert.fail('unexpected delivery retry');}}]},f.env);
}
const due=(f,id)=>f.sql.prepare('UPDATE native_tasks SET retry_at=0 WHERE id=?').run(id);

test('cron automatically admits Ready creation and transition, waits for capacity and releases downstream',async t=>{
  const f=fixture(t),parent=crypto.randomUUID();
  await nativeTasksForIdentity('tester@from-trees.com','POST','/api/tasks',{id:parent,title:'Created ready',instructions:'Run',data:{}},f.env,null,{initialPhase:'ready'});
  const child=await f.create('Downstream'),other=await f.create('Capacity wait');
  await f.action(child,'dependencies',{dependencies:[parent]});
  await f.action(child,'ready');await f.action(other,'ready');
  await worker.scheduled(null,f.env);
  assert.equal((await f.get(parent)).task.state,'queued');
  assert.equal((await f.get(child)).task.scheduling_status,'waiting_dependencies');
  assert.equal((await f.get(other)).task.scheduling_status,'waiting_capacity');
  assert.equal((await f.get(other)).task.state,'ready');
  assert.equal((await f.get(other)).task.blocker,null);
  await deliver(f,f.env.DISPATCH_QUEUE.sent.find(row=>row.taskId===(f.sql.prepare('SELECT id FROM native_task_attempts WHERE task_id=?').get(parent).id)));
  await worker.scheduled(null,f.env);
  assert.equal((await f.get(child)).task.state,'queued');
  assert.equal((await f.get(parent)).task.state,'completed');
});

test('only latest dependency attempt with review integration and deployment of exact merge SHA releases children',async t=>{
  const f=fixture(t),parent=await f.create(),child=await f.create();
  await f.action(child,'dependencies',{dependencies:[parent]});
  await f.action(parent,'ready');await f.action(child,'ready');await worker.scheduled(null,f.env);
  const attempt=(await f.get(parent)).attempts[0].id;
  const publication={state:'published',receipt:{review:{id:'1'}},observation:{review:{state:'integrated'},integration:{state:'integrated',revision:'merge'},deployment:{state:'succeeded',revision:'wrong'}}};
  const save=()=>f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run(JSON.stringify({repository:{publication}}),attempt);
  save();await worker.scheduled(null,f.env);assert.equal((await f.get(child)).attempts.length,0);
  publication.observation.deployment.revision='merge';save();
  // A newer failed attempt invalidates an older successful dependency.
  const newer=crypto.randomUUID();
  f.sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,result_json) VALUES (?,'Rework','failed','codex','{\"containerStopped\":true}')").run(newer);
  f.sql.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES (?,?,'tester@from-trees.com')").run(newer,parent);
  await worker.scheduled(null,f.env);assert.equal((await f.get(child)).attempts.length,0);
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run(JSON.stringify({repository:{publication}}),newer);
  // Parent was persistently blocked by the failed rework: even completion cannot silently unblock.
  await worker.scheduled(null,f.env);assert.equal((await f.get(child)).attempts.length,0);
  await f.action(parent,'unblock',{request_id:crypto.randomUUID()});
  await worker.scheduled(null,f.env);await worker.scheduled(null,f.env);
  assert.equal((await f.get(child)).task.state,'queued');
});

test('transient stopped failure backs off durably, ignores duplicate deliveries, and retries as a new attempt',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');await worker.scheduled(null,f.env);
  const first=(await f.get(id)).attempts[0].id;
  f.env.CODEX_RUNTIME.execute=async()=>({state:'failed',reason:'provider_rate_limited',result:{containerStopped:true}});
  const message=f.env.DISPATCH_QUEUE.sent[0];await deliver(f,message);
  let record=await f.get(id);assert.equal(record.task.state,'retry_wait');assert.ok(record.task.retry_at>Math.floor(Date.now()/1000));
  await deliver(f,message);await worker.scheduled(null,f.env);assert.equal((await f.get(id)).attempts.length,1);
  assert.equal((await f.get(id)).history.filter(e=>e.kind==='retry_scheduled').length,1);
  due(f,id);await worker.scheduled(null,{...f.env});
  record=await f.get(id);assert.equal(record.task.state,'queued');assert.equal(record.attempts.length,2);assert.notEqual(record.attempts[0].id,first);
  f.env.CODEX_RUNTIME.execute=async task=>({state:'completed',result:{operation:'codex_exec',taskId:task.taskId,billingMode:'included_subscription',exitCode:0,turnCompleted:true,threadId:'recovered',commandCount:1,containerStopped:true}});
  await deliver(f);assert.equal((await f.get(id)).task.state,'completed');assert.equal((await f.get(id)).task.retry_count,0);
});

test('ambiguous receipt retries preserve runtime identity and capacity, then escalate on configured evidence window',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');await worker.scheduled(null,f.env);
  const attempt=(await f.get(id)).attempts[0].id;let calls=0;
  f.env.CODEX_RUNTIME.execute=async task=>{assert.equal(task.taskId,attempt);calls++;throw Error('private transport detail');};
  await deliver(f);due(f,id);await worker.scheduled(null,{...f.env});await deliver(f);
  assert.equal(calls,2);assert.equal((await f.get(id)).attempts.length,1);
  f.env.NATIVE_RETRY_WINDOW_SECONDS='10';f.sql.prepare('UPDATE native_tasks SET retry_started_at=unixepoch()-11,retry_at=0 WHERE id=?').run(id);
  await worker.scheduled(null,f.env);await deliver(f);
  const blocked=await f.get(id);assert.equal(blocked.task.state,'blocked');assert.equal(blocked.task.blocker.mode,'receipt');
  assert.ok(!JSON.stringify(blocked.history).includes('private transport detail'));
  await worker.scheduled(null,{...f.env});await deliver(f);assert.equal(calls,3);
  const request_id=crypto.randomUUID();await f.action(id,'unblock',{request_id});
  assert.equal((await f.get(id)).task.state,'ready');
  await worker.scheduled(null,f.env);await deliver(f);assert.equal(calls,4);assert.equal((await f.get(id)).attempts.length,1);
});

test('genuine blockers persist across restarts; authorized versioned idempotent programmatic and MCP unblock preserve audit',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');await worker.scheduled(null,f.env);
  const message=f.env.DISPATCH_QUEUE.sent[0];let calls=0;
  f.env.CODEX_RUNTIME.execute=async()=>{calls++;return {state:'blocked',reason:'credential_reauthorization_required',result:{containerStopped:true}};};
  await deliver(f,message);let record=await f.get(id);
  assert.equal(record.task.state,'blocked');assert.equal(record.task.blocker.attempt_id,record.attempts[0].id);
  for(let i=0;i<3;i++){await worker.scheduled(null,{...f.env});await deliver(f,message);}
  assert.equal(calls,1);assert.equal((await f.action(id,'start',{attempt_id:crypto.randomUUID()})).status,409);
  const request_id=crypto.randomUUID(),version=record.task.version;
  assert.equal((await f.request('POST',`/${id}/unblock`,{request_id,version},'outsider@example.com')).status,403);
  assert.equal((await f.request('POST',`/${id}/unblock`,{request_id,version:version-1})).status,409);
  const responses=await Promise.all([f.request('POST',`/${id}/unblock`,{request_id,version}),f.request('POST',`/${id}/unblock`,{request_id:crypto.randomUUID(),version})]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[202,409]);
  assert.equal((await f.request('POST',`/${id}/unblock`,{request_id,version})).status,202);
  record=await f.get(id);assert.equal(record.task.state,'ready');assert.equal(record.attempts.length,1);
  assert.equal(record.history.filter(e=>e.kind==='unblocked').length,1);assert.equal(record.history.at(-1).actor,'tester@from-trees.com');assert.ok(record.history.at(-1).created_at);
  await worker.scheduled(null,f.env);assert.equal((await f.get(id)).attempts.length,2);await deliver(f);
  record=await f.get(id);assert.equal(record.task.state,'blocked');
  const rpc=await chatgptMcp('tester@from-trees.com',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'unblock_task',arguments:{task_id:id,version:record.task.version,request_id:crypto.randomUUID()}}},f.env);
  assert.equal((await rpc.json()).result.structuredContent.state,'ready');assert.equal((await f.get(id)).attempts.length,2);
});

test('concurrent reconciliations and manual start admit one attempt and durable outbox recovers missed delivery',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');
  const version=(await f.get(id)).task.version;
  const send=f.env.DISPATCH_QUEUE.send;f.env.DISPATCH_QUEUE.send=async()=>{throw Error('queue unavailable');};
  await Promise.all([reconcileNativeTasks(f.env),reconcileNativeTasks(f.env),f.request('POST',`/${id}/start`,{version,attempt_id:crypto.randomUUID()})]);
  assert.equal((await f.get(id)).attempts.length,1);
  f.env.DISPATCH_QUEUE.send=send;await worker.scheduled(null,{...f.env});
  assert.equal(f.env.DISPATCH_QUEUE.sent.length,1);const message=f.env.DISPATCH_QUEUE.sent[0];
  await deliver(f,message);await deliver(f,message);assert.equal((await f.get(id)).attempts.length,1);assert.equal((await f.get(id)).task.state,'completed');
});

test('scheduler rotates bounded scans so waiting tasks cannot strand eligible work beyond the first page',async t=>{
  const f=fixture(t),dependency=await f.create();
  for(let i=0;i<101;i++){
    const id=await f.create();await f.action(id,'dependencies',{dependencies:[dependency]});await f.action(id,'ready');
  }
  const last=await f.create('Eligible');await f.action(last,'ready');
  await worker.scheduled(null,f.env);assert.equal((await f.get(last)).attempts.length,0);
  await worker.scheduled(null,f.env);assert.equal((await f.get(last)).task.state,'queued');
});

test('migration retains legacy blockers and reconciles existing Ready work without resetting history',async t=>{
  const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());
  for(const file of ['0020_standalone_dispatch.sql','0021_standalone_d1_proof.sql','0022_standalone_codex_runner.sql','0023_native_tasks.sql','0024_repository_store.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
  const task=crypto.randomUUID(),attempt=crypto.randomUUID(),ready=crypto.randomUUID();
  for(const id of [task,ready])sql.prepare("INSERT INTO native_tasks(id,title,instructions,created_by,phase) VALUES (?,'Legacy','Run','tester@from-trees.com','ready')").run(id);
  sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,result_json) VALUES (?,'Run','blocked','codex','{\"containerStopped\":true}')").run(attempt);
  sql.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES (?,?,'tester@from-trees.com')").run(attempt,task);
  sql.exec(readFileSync(new URL('../migrations/0028_native_scheduling.sql',import.meta.url),'utf8'));
  assert.equal(sql.prepare('SELECT scheduling_state FROM native_tasks WHERE id=?').get(task).scheduling_state,'blocked');
  assert.equal(sql.prepare('SELECT scheduling_state FROM native_tasks WHERE id=?').get(ready).scheduling_state,'eligible');
  assert.equal(sql.prepare('SELECT kind FROM native_task_history WHERE task_id=?').get(task).kind,'blocked');
});

test('UI unblock proxy forwards the verified actor, version and idempotency key',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');await worker.scheduled(null,f.env);
  f.env.CODEX_RUNTIME.execute=async()=>({state:'blocked',reason:'credential_reauthorization_required',result:{containerStopped:true}});await deliver(f);
  const version=(await f.get(id)).task.version,request_id=crypto.randomUUID();
  const env={CONTROL_PLANE:{async nativeTasks(email,method,path,body){const response=await nativeTasksForIdentity(email,method,path,body,f.env);return {status:response.status,body:await response.text()};}}};
  const response=await proxyApi(new Request(`https://ui/api/tasks/${id}/unblock`,{method:'POST',headers:{origin:'https://ui','content-type':'application/json'},body:JSON.stringify({version,request_id})}),env,{email:'automation@from-trees.com'});
  assert.equal(response.status,202);assert.equal((await f.get(id)).task.state,'ready');assert.equal((await f.get(id)).history.at(-1).actor,'automation@from-trees.com');
});

test('publication transport retries retain the job, survive restart and preserve the execution receipt',async t=>{
  const f=fixture(t),id=await f.create();await f.action(id,'ready');await worker.scheduled(null,f.env);
  const attempt=(await f.get(id)).attempts[0].id,job=crypto.randomUUID();
  const result={threadId:'retained-thread',repository:{binding:'example',publication:{state:'blocked',reason:'provider_transport_unknown'}}};
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?").run(JSON.stringify(result),attempt);
  await f.action(id,'publish',{attempt_id:attempt,publication_id:job});
  f.env.CODEX_RUNTIME.execute=async()=>{throw Error('transport');};await deliver(f,{type:'native_repository_publish',taskId:job});
  assert.equal((await f.get(id)).task.state,'retry_wait');
  due(f,id);await worker.scheduled(null,{...f.env});
  assert.equal(f.sql.prepare('SELECT count(*) AS count FROM repository_publication_jobs').get().count,1);
  f.env.CODEX_RUNTIME.execute=async task=>{assert.equal(task.taskId,job);return {state:'completed',result:{taskId:attempt,containerStopped:true,repository:{binding:'example',publication:{state:'published',receipt:{review:{id:'1'}}}}}};};
  await deliver(f,{type:'native_repository_publish',taskId:job});
  const record=await f.get(id);assert.equal(record.attempts[0].thread_id,'retained-thread');assert.equal(record.attempts[0].result.repository.publication.state,'published');
});

test('Workflow handoff and errored Workflow restart recover with the same attempt identity',async t=>{
  const f=fixture(t),id=await f.create();
  f.sql.prepare('UPDATE native_tasks SET data_json=? WHERE id=?').run(JSON.stringify({repositoryBinding:'example'}),id);
  f.env.CODEX_RUNTIME.repositoryCapabilities=async()=>({configured:true});
  await f.action(id,'ready');await worker.scheduled(null,f.env);
  let status='unknown',restarted=0;
  f.env.REPOSITORY_EXECUTION={async create(){throw Error('handoff unavailable');},async get(){return {async status(){return {status};},async restart(){restarted++;}};}};
  await deliver(f);assert.equal((await f.get(id)).task.state,'retry_wait');
  due(f,id);status='errored';await worker.scheduled(null,{...f.env});await deliver(f);
  assert.equal(restarted,1);assert.equal((await f.get(id)).attempts.length,1);
});


test('reconciliation notices a saved blocked publication after an interruption before recovery was recorded',async t=>{
  const f=fixture(t),id=await f.create();
  await f.action(id,'ready');
  await worker.scheduled(null,f.env);
  const attempt=(await f.get(id)).attempts[0].id;
  const publication={state:'blocked',reason:'provider_transport_unknown'};
  f.sql.prepare("UPDATE standalone_tasks SET state='completed',result_json=? WHERE id=?")
    .run(JSON.stringify({repository:{binding:'example',publication}}),attempt);
  await worker.scheduled(null,{...f.env});
  const record=await f.get(id);
  assert.equal(record.task.state,'retry_wait');
  assert.equal(record.task.blocker.mode,'publication');
  assert.equal(record.task.blocker.attempt_id,attempt);
  assert.equal(record.attempts.length,1);
});
