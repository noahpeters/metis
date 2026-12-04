import {safeCredentialObservation} from '../../src/credential-observation.mjs';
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
