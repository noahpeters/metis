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
  const retirement={retrySafe};
  await storage.put(key,retirement);
  return retirement;
}

// Persist acceptance before launching arbitrary side effects. A process crash
// after acceptance is ambiguous: never automatically launch the task again.
export async function executeOnce(storage,task,run,lock=fn=>fn()) {
  const {executionSlice,...originalTask}=task;
  // Slice zero retains the original key and identity across a rolling deploy.
  const key=`task:${task.taskId}${executionSlice>0?':'+executionSlice:''}`;
  const identity=JSON.stringify(originalTask);
  const previous=await lock(async()=>{
    if(await runnerRetirement(storage,task.taskId))return {retired:true};
    const row=await storage.get(key);
    if (row) return row;
    await storage.put(key,{identity,acceptedAt:new Date().toISOString()});
    return null;
  });
  if (previous) {
    if (previous.retired) return {state:'blocked',reason:'execution_retired'};
    if (previous.identity!==identity) return {state:'blocked',reason:'task_identity_conflict'};
    return previous.receipt??{state:'blocked',reason:'execution_acceptance_ambiguous'};
  }
  let receipt;
  try {receipt=await run(task);} catch {receipt={state:'blocked',reason:'execution_transport_ambiguous'};}
  await storage.put(key,{identity,receipt});
  return receipt;
}
