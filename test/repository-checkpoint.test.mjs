import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {prepareRepositoryExecution, repositoryServiceFetch} from '../src/repository-service.mjs';
import {repositoryStore} from '../src/repository-store.mjs';
import {HttpRepositoryStore} from '../runtime/repositories/store.mjs';

const id=number=>String(number).repeat(36);
const config={source:{adapter:'github',repository:'example/project',ref:'main'},
  remote:'https://github.com/example/project.git',readToken:'test-github-reader',
  store:{origin:'https://control.example/store',token:'test-private-store'}};

test('broker reads only the usable predecessor checkpoint for the same native task',async t=>{
  const sql=new DatabaseSync(':memory:');
  t.after(()=>sql.close());
  for(const migration of ['0020_standalone_dispatch','0021_standalone_d1_proof','0022_standalone_codex_runner','0023_native_tasks','0024_repository_store','0026_artifacts_task_authority'])
    sql.exec(readFileSync(new URL('../migrations/'+migration+'.sql',import.meta.url),'utf8'));
  const DB={prepare(query){return {bind(...values){return {async first(){return sql.prepare(query).get(...values)??null;}};}};}};
  const env={DB,REPOSITORY_CAPABILITY_KEY:'test-capability-key'.repeat(2),
    REPOSITORY_PUBLIC_ORIGIN:'https://broker.example',REPOSITORY_PROVIDERS_JSON:JSON.stringify({example:config}),
    REPOSITORY_STORE:{fetch:(url,options)=>repositoryStore(new Request(url,options),{DB,REPOSITORY_STORE_TOKEN:config.store.token})}};
  const insertTask=sql.prepare("INSERT INTO native_tasks(id,title,instructions,created_by) VALUES (?,'Test','Verify','operator')");
  insertTask.run(id(1));insertTask.run(id(2));
  const snapshot={source:config.source,revision:'old-main'};
  const changeSet={changes:[{path:'app.txt'}]};
  const addAttempt=(attempt,task,state,stopped,checkpoint=false)=>{
    sql.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,result_json) VALUES (?,'Verify',?,'codex',?)").run(id(attempt),state,JSON.stringify({containerStopped:stopped}));
    sql.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES (?,?,'operator')").run(id(attempt),id(task));
    if(checkpoint)sql.prepare('INSERT INTO repository_records(key,value) VALUES (?,?)').run('execution:'+id(attempt),JSON.stringify({state,snapshot,changeSet,result:{finalMessage:'private previous report'}}));
  };
  addAttempt(3,1,'blocked',true,true);
  addAttempt(4,2,'blocked',true,true);
  addAttempt(5,1,'blocked',false,true);
  addAttempt(6,1,'failed',true);
  addAttempt(7,1,'running',false);
  const prepare=(taskId,logicalTaskId,executionSlice=0)=>prepareRepositoryExecution(env,'example',{taskId:id(taskId),logicalTaskId:id(logicalTaskId),executionSlice});
  const scoped=await prepare(7,1);
  assert.equal(scoped.checkpointAttemptId,id(3));
  const openStore=scoped=>new HttpRepositoryStore({...scoped.store,fetchImpl:(url,options)=>repositoryServiceFetch(new Request(url,options),env)});
  assert.deepEqual(await openStore(scoped).read('retry-checkpoint'),{snapshot,changeSet});
  for(const other of [id(3),id(4),id(5)])await assert.rejects(openStore(scoped).read('execution:'+other),/repository_store_rejected/);
  for(const other of [await prepare(7,2),await prepare(7,1,1)]){
    assert.equal(other.checkpointAttemptId,undefined);
    await assert.rejects(openStore(other).read('retry-checkpoint'),/repository_store_rejected/);
  }
  const recordConflict=sql.prepare(`UPDATE standalone_tasks SET state='blocked',
    error='Cloud runtime: repository_checkpoint_conflict',result_json=? WHERE id=?`);
  recordConflict.run(JSON.stringify({containerStopped:false}),id(7));
  addAttempt(8,1,'running',false);
  assert.equal((await prepare(8,1)).checkpointAttemptId,id(3));

  recordConflict.run(JSON.stringify({containerStopped:true}),id(7));
  // A legacy whole-file mismatch can be retried through the verified merge once.
  assert.equal((await prepare(8,1)).checkpointAttemptId,id(3));
  sql.prepare("UPDATE standalone_tasks SET error='Cloud runtime: repository_checkpoint_merge_conflict' WHERE id=?").run(id(7));
  const fresh=await prepare(8,1);
  assert.equal(fresh.checkpointAttemptId,undefined);
  await assert.rejects(openStore(fresh).read('retry-checkpoint'),/repository_store_rejected/);
  assert.ok(sql.prepare('SELECT value FROM repository_records WHERE key=?').get('execution:'+id(3)));

  sql.prepare("UPDATE standalone_tasks SET state='blocked',result_json=? WHERE id=?")
    .run(JSON.stringify({containerStopped:true}),id(8));
  sql.prepare('INSERT INTO repository_records(key,value) VALUES (?,?)')
    .run('execution:'+id(8),JSON.stringify({state:'blocked',snapshot:{...snapshot,revision:'new-main'},changeSet}));
  addAttempt(9,1,'running',false);
  assert.equal((await prepare(9,1)).checkpointAttemptId,id(8));

  const saved=sql.prepare('UPDATE repository_records SET value=? WHERE key=?');
  for(const record of [{state:'running',snapshot,previousCheckpoint:changeSet},{state:'checkpointed',snapshot,changeSet}]){
    saved.run(JSON.stringify(record),'execution:'+id(8));
    assert.deepEqual(await openStore(await prepare(9,1)).read('retry-checkpoint'),{snapshot,changeSet});
  }
  saved.run(JSON.stringify({state:'running',snapshot}),'execution:'+id(8));
  assert.equal((await prepare(9,1)).checkpointAttemptId,undefined);

  addAttempt('a',1,'completed',true);
  addAttempt('b',1,'running',false);
  assert.equal((await prepare('b',1)).checkpointAttemptId,undefined);
});
