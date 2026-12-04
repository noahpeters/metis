import {safeCredentialObservation} from '../../src/credential-observation.mjs';
import {repositoryRequestTimeoutMs} from '../repositories/deadline.mjs';

async function credentialRequestId(task) {
  if(!task.executionSlice)return task.taskId;
  const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(
    JSON.stringify(['metis-credential-lease',task.taskId,task.executionSlice]),
  )));
  hash[6]=(hash[6]&15)|128;
  hash[8]=(hash[8]&63)|128;
  const id=Array.from(hash.subarray(0,16),byte=>byte.toString(16).padStart(2,'0')).join('');
  return [id.slice(0,8),id.slice(8,12),id.slice(12,16),id.slice(16,20),id.slice(20)].join('-');
}

// The broker permanently closes each repository grant when source preparation
// ends. Both credentials are scoped to one slice; retries of that slice retain
// its identity and the next slice can acquire and close a fresh grant.
export async function executionCredentialRequests(task,repositoryConfig) {
  const requestId=await credentialRequestId(task);
  const artifactsRequest=repositoryConfig?.artifactsCredential&&task.repositoryOperation!=='observe'
    ? {taskId:requestId,repository:repositoryConfig.source.repository,
      deadline:Date.now()+repositoryRequestTimeoutMs(repositoryConfig,task.executionSlice!=null)+180_000}
    : undefined;
  return {requestId,artifactsRequest};
}

export const credentialObservationKey='credential-observation';
// Writes are diagnostic and must not change ownership or task outcomes.
export async function checkoutCredential(broker,requestId,storage,{clock=Date.now,wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}) {
  const startedAt=clock();
  const record=async(phase,transportAttempt,ended=false)=>{
    const now=clock();
    try{await storage.put(credentialObservationKey,safeCredentialObservation({phase,startedAt,updatedAt:now,endedAt:ended?now:null,transportAttempt},now));}catch{}
  };
  let grant,transportAttempt=1;
  for(;transportAttempt<=3;transportAttempt++) {
    await record('credential_wait',transportAttempt);
    try{grant=await broker.waitForCredential(requestId,30_000);break;}catch{}
    if(transportAttempt<3)await wait(1000*2**(transportAttempt-1));
  }
  const endedAtMs=clock();
  const waitMs=Math.max(0,endedAtMs-startedAt);
  const timing={startedAtMs:startedAt,endedAtMs};
  if(!grant){await record('credential_broker_unavailable',3,true);return {reason:'credential_broker_unavailable',waitMs,timing};}
  const reasons={busy:'credential_pool_busy',validation_failed:'credential_validation_failed',reauthorize:'credential_reauthorization_required'};
  const reason=grant.kind==='granted'?null:Object.hasOwn(reasons,grant.kind)?reasons[grant.kind]:'credential_broker_unexpected_response';
  await record(reason??'credential_granted',Math.min(transportAttempt,3),true);
  return {grant,reason,waitMs,timing};
}
