const retryableHistoricalReasons=new Set([
  'credential_broker_unavailable',
  'credential_reauthorization_required',
  'credential_validation_failed',
  'codex_execution_not_verified_exit_1_authentication',
]);

// Historical receipts for the initial execution use the unsuffixed key.
async function hasTerminalRunnerReceipt(storage,id,reason) {
  const key='task:'+id;
  const {receipt}=await storage.get(key)??{};
  if(!receipt||!['blocked','failed'].includes(receipt.state)||receipt.reason!==reason)return false;
  const later=await storage.list({prefix:key+':',limit:1});
  return later.size===0;
}

export const runnerRetirement=(storage,id)=>storage.get('retired:'+id);

// Called under the same Durable Object concurrency barrier as acceptance.
export async function retireStoppedRunner(storage,id,reason,isInactive) {
  if(!isInactive())return null;
  const key='retired:'+id;
  const previous=await runnerRetirement(storage,id);
  if(previous)return previous;
  const retrySafe=retryableHistoricalReasons.has(reason)&&await hasTerminalRunnerReceipt(storage,id,reason);
  if(!isInactive())return null;
  const recovery=await storage.get(runnerHandleKey);
  if(recovery?.taskId===id&&recovery.receipt&&Date.now()<recovery.expiresAt)return null;
  const retirement={retrySafe};
  await storage.put(key,retirement);
  if(recovery?.taskId===id)await storage.delete(runnerHandleKey);
  return retirement;
}

// The private per-container record contains only the runner and broker fences.
// It never contains a Codex auth cache, repository token or task prompt.
const runnerHandleKey='private-runner-recovery';
const sliceOf=task=>task.executionSlice??0;
const taskKey=task=>'task:'+task.taskId+(sliceOf(task)>0?':'+sliceOf(task):'');

export function runnerRecovery(storage,task,lock,schedule,now=Date.now){
  const matches=h=>h?.taskId===task.taskId&&h.slice===sliceOf(task);
  return {
    async save({runnerKey,grant,deadlineAtMs,capabilityExpiresAtMs,deliveryKey}){
      const expiresAt=Math.min(grant.expiresAt,capabilityExpiresAtMs,deadlineAtMs+60000);
      if(![grant.expiresAt,capabilityExpiresAtMs,deadlineAtMs].every(Number.isSafeInteger)||expiresAt<=now()||
        !Number.isInteger(grant.slot)||typeof grant.leaseId!=='string'||!grant.leaseId||typeof grant.requestId!=='string'||!grant.requestId)return;
      const handle={taskId:task.taskId,slice:sliceOf(task),runnerKey,slot:grant.slot,leaseId:grant.leaseId,
        requestId:grant.requestId,leaseExpiresAt:grant.expiresAt,deadlineAtMs,expiresAt,capabilityExpiresAtMs,deliveryKey};
      await lock(async()=>{
        await schedule(expiresAt,{taskId:task.taskId,slice:sliceOf(task),expiresAt});
        await storage.put(runnerHandleKey,handle);
      });
    },
    async stage(receipt){
      await lock(async()=>{
        const h=await storage.get(runnerHandleKey);
        if(matches(h)&&now()<h.expiresAt)await storage.put(runnerHandleKey,{...h,receipt});
      });
    },
    async read(){
      const h=await storage.get(runnerHandleKey);
      return matches(h)&&now()<h.expiresAt?h:null;
    },
  };
}

export async function expireRunnerHandle(storage,{taskId,slice,expiresAt},now=Date.now()){
  const h=await storage.get(runnerHandleKey);
  if(h?.taskId===taskId&&h.slice===slice&&h.expiresAt===expiresAt&&now>=expiresAt)await storage.delete(runnerHandleKey);
}

export const hasAcceptedRunner=(storage,task)=>storage.get(taskKey(task));

// Persist acceptance before any launch. Recovery reads only that original runner.
export async function executeOnce(storage,task,run,lock=fn=>fn(),reconnect) {
  const {executionSlice,...originalTask}=task;
  const key=taskKey(task);
  const identity=JSON.stringify(originalTask);
  const previous=await lock(async()=>{
    if(await runnerRetirement(storage,task.taskId))return {retired:true};
    const row=await storage.get(key);
    if (row) return row;
    const active=await storage.get(runnerHandleKey);
    if(active&&Date.now()<active.expiresAt)return {busy:true};
    await storage.put(key,{identity,acceptedAt:new Date().toISOString()});
    return null;
  });
  const ambiguous={state:'blocked',reason:'execution_acceptance_ambiguous'};
  let receipt;
  if (previous) {
    if (previous.retired) return {state:'blocked',reason:'execution_retired'};
    if (previous.busy)return ambiguous;
    if (previous.identity!==identity) return {state:'blocked',reason:'task_identity_conflict'};
    if(previous.receipt)return previous.receipt;
    if(!reconnect)return ambiguous;
    receipt=await reconnect();
    if(!receipt)return ambiguous;
  }else{
    try {receipt=await run(task);} catch {
      const h=await storage.get(runnerHandleKey);
      if(h?.taskId===task.taskId&&h.slice===sliceOf(task)&&Date.now()<h.expiresAt)return ambiguous;
      receipt={state:'blocked',reason:'execution_transport_ambiguous'};
    }
  }
  const finish=async tx=>{
    await tx.put(key,{identity,receipt});
    const h=await tx.get(runnerHandleKey);
    if(h?.taskId===task.taskId&&h.slice===sliceOf(task))await tx.delete(runnerHandleKey);
  };
  // Commit the receipt and erase the handle together before admitting a new slice.
  await lock(()=>storage.transaction?storage.transaction(finish):finish(storage));
  return receipt;
}
