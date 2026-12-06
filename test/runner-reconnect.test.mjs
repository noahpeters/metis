import test from 'node:test';
import assert from 'node:assert/strict';
import {executeOnce,expireRunnerHandle,runnerRecovery,retireStoppedRunner} from '../runtime/cloud/execution-ledger.mjs';
import {reconnectContainerTask} from '../runtime/cloud/container-task.mjs';

const task={taskId:'test-attempt',instructions:'work',repositoryBinding:'project',executionSlice:2};
const receipt={state:'completed',result:{operation:'codex_exec',taskId:task.taskId,commandCount:3}};
function fixture() {
  const rows=new Map();
  const storage={get:k=>rows.get(k),put:(k,v)=>rows.set(k,structuredClone(v)),delete:k=>rows.delete(k)};
  const lock=fn=>fn();
  const expiry=Date.now()+30000;
  const alarms=[];
  const recovery=runnerRecovery(storage,task,lock,(time,payload)=>alarms.push([time,payload]));
  const options={runnerKey:'private-runner',grant:{slot:2,requestId:'slice-request',leaseId:'private-lease',expiresAt:expiry,auth:'never-persist-original'},
    deadlineAtMs:expiry-10000,capabilityExpiresAtMs:expiry,deliveryKey:'private-delivery'};
  const calls=[];
  const container={ctx:{container:{running:true}},async fetchRunning(request){
    assert.equal(request.headers.get('x-metis-runner-key'),'private-runner');
    assert.equal(request.headers.get('x-metis-attempt'),task.taskId);
    calls.push([request.method,new URL(request.url).pathname]);
    return Response.json({receipt,credential:{auth:'never-persist-final',sequence:9}});
  },async stop(){this.ctx.container.running=false;},async getState(){return {status:'stopped'};}};
  const broker={async checkin(id,slot,lease,auth,sequence){
    assert.deepEqual([id,slot,lease,auth,sequence],['slice-request',2,'private-lease','never-persist-final',9]);
    return true;
  }};
  const close=[];
  const artifactsBroker={async close(id){close.push(id);return {kind:'closed'};}};
  return {rows,storage,recovery,lock,expiry,alarms,options,calls,container,broker,close,artifactsBroker};
}

test('after supervisor loss, replay retrieves the original result and checks in its exact lease without relaunch',async()=>{
  const f=fixture();
  let runs=0;
  const run=async()=>{runs++;await f.recovery.save(f.options);throw Error('lost supervisor');};
  assert.equal((await executeOnce(f.storage,task,run)).reason,'execution_acceptance_ambiguous');
  assert.equal((await executeOnce(f.storage,{...task,executionSlice:3},run)).reason,'execution_acceptance_ambiguous');
  const reconnect=async()=>reconnectContainerTask(f.container,task,await f.recovery.read(),f);
  assert.equal((await executeOnce(f.storage,{...task,instructions:'changed'},run,f.lock,reconnect)).reason,'task_identity_conflict');
  assert.equal(f.calls.length,0);
  assert.doesNotMatch(JSON.stringify([...f.rows]),/never-persist/);
  const result=await executeOnce(f.storage,task,run,f.lock,reconnect);
  assert.equal(result.state,'completed');
  assert.equal(result.result.credentialCheckin,'confirmed');
  assert.equal(result.result.artifactsCredentialRevocation,'confirmed');
  assert.equal(result.result.containerStopped,true);
  assert.deepEqual(f.close,['slice-request']);
  assert.deepEqual(f.calls,[['GET','/execution-result']]);
  assert.equal(await f.recovery.read(),null);
  assert.doesNotMatch(JSON.stringify([...f.rows]),/never-persist|private-lease|private-runner|private-delivery/);
  assert.deepEqual(await executeOnce(f.storage,task,run,f.lock,reconnect),result);
  assert.equal(runs,1);
});

test('a staged receipt survives shutdown and a lost broker return acknowledgement',async()=>{
  const f=fixture();await f.recovery.save(f.options);await f.recovery.stage(receipt);
  f.container.ctx.container.running=false;
  f.broker.returnStatus=async(id,slot,lease)=>{assert.deepEqual([id,slot,lease],['slice-request',2,'private-lease']);return 'returned';};
  assert.equal(await retireStoppedRunner(f.storage,task.taskId,null,()=>true),null);
  assert.equal((await reconnectContainerTask(f.container,task,await f.recovery.read(),f)).state,'completed');
  assert.deepEqual(f.calls,[]);
  f.broker.returnStatus=async()=> 'unknown';
  assert.notEqual((await reconnectContainerTask(f.container,task,await f.recovery.read(),f))?.state,'completed');
});

test('expired, wrong-slice and unauthenticated runner handles cannot stop or return a different runner',async()=>{
  const f=fixture();await f.recovery.save(f.options);
  const h=await f.recovery.read();
  f.container.fetchRunning=async()=>new Response(null,{status:404});
  for(const candidate of [h,{...h,slice:0},{...h,expiresAt:Date.now()-1}]){
    assert.equal(await reconnectContainerTask(f.container,task,candidate,f),null);
    assert.equal(f.container.ctx.container.running,true);
    assert.equal(f.close.length,0);
  }
  const [at,payload]=f.alarms[0];
  assert.doesNotMatch(JSON.stringify(payload),/private|never-persist/);
  await expireRunnerHandle(f.storage,{...payload,slice:3},at);
  assert.ok(await f.recovery.read());
  await expireRunnerHandle(f.storage,payload,at);
  assert.equal(await f.recovery.read(),null);
});
