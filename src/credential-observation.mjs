// Fixed public diagnostics only. Broker grants and exceptions never cross here.
const phases=new Set(['credential_wait','credential_granted','credential_pool_busy','credential_validation_failed','credential_reauthorization_required','credential_broker_unavailable','credential_broker_unexpected_response']);
const timestamp=n=>Number.isSafeInteger(n)&&n>=0;
export function safeCredentialObservation(value,now=Date.now()) {
  if(!value||!phases.has(value.phase)||!timestamp(value.startedAt)||!timestamp(value.updatedAt))return null;
  const endedAt=timestamp(value.endedAt)&&value.endedAt>=value.startedAt?value.endedAt:null;
  return {phase:value.phase,startedAt:value.startedAt,updatedAt:value.updatedAt,endedAt,
    waitMs:Math.max(0,(endedAt??now)-value.startedAt),
    transportAttempt:Number.isInteger(value.transportAttempt)?Math.max(1,Math.min(3,value.transportAttempt)):1};
}
export function safeCredentialWait(value) {
  if(!['credential_pool_busy','credential_validation_failed','credential_reauthorization_required','credential_broker_unavailable','credential_broker_unexpected_response'].includes(value?.outcome)||!Number.isFinite(value.waitMs)||value.waitMs<0)return null;
  return {phase:value.outcome,waitMs:Math.round(value.waitMs)};
}
export async function observeCredentials(env,attempt) {
  if(!attempt?.id)return null;
  try {
    let timer;
    const value=await (async()=>{try{return await Promise.race([
      env.CODEX_RUNTIME?.credentialObservation(attempt.id),
      new Promise(resolve=>{timer=setTimeout(()=>resolve(null),2000);})
    ]);}finally{clearTimeout(timer);}})();
    const observation=safeCredentialObservation(value);
    return observation?{...observation,waitMs:observation.endedAt||attempt.state==='running'?observation.waitMs:Math.max(0,observation.updatedAt-observation.startedAt),active:attempt.state==='running'}:{available:false};
  }catch{return {available:false};}
}
