import test from 'node:test';
import assert from 'node:assert/strict';
import {checkoutCredential,credentialObservationKey} from '../runtime/cloud/credential-checkout.mjs';
import {safeCredentialObservation,observeCredentials} from '../src/credential-observation.mjs';
import {credentialLabel} from '../ui/credential-label.mjs';
function fixture(){const rows=new Map();return {rows,async put(k,v){rows.set(k,structuredClone(v));}};}
test('a fifteen-minute pending checkout is observable and resumes from the original grant',async()=>{
  const storage=fixture();let now=1000,resolve;const calls=[];
  const pending=checkoutCredential({waitForCredential(id,budget){calls.push([id,budget]);return new Promise(r=>{resolve=r;});}},'same-request',storage,{clock:()=>now});
  await new Promise(setImmediate);
  now+=900000;
  const before=safeCredentialObservation(storage.rows.get(credentialObservationKey),now);
  assert.equal(before.phase,'credential_wait');assert.equal(before.waitMs,900000);
  assert.match(credentialLabel(before),/session health is unknown/);
  const grant={kind:'granted',auth:'private-auth',slot:'private-slot',leaseId:'private-lease'};
  resolve(grant);const result=await pending;
  assert.equal(result.grant,grant);assert.equal(result.waitMs,900000);
  assert.deepEqual(calls,[['same-request',30000]]);
  assert.equal(storage.rows.get(credentialObservationKey).phase,'credential_granted');
  assert.doesNotMatch(JSON.stringify([...storage.rows]),/private-/);
});
test('broker decisions preserve the current contract and do not imply every session is signed out',async()=>{
  for(const [kind,reason] of [['busy','credential_pool_busy'],['validation_failed','credential_validation_failed'],['reauthorize','credential_reauthorization_required'],['unknown-private','credential_broker_unexpected_response']]){
    const storage=fixture();const r=await checkoutCredential({waitForCredential:async()=>({kind,auth:'private-auth',health:{sessions:['private']}})},'id',storage);
    assert.equal(r.reason,reason);assert.equal(storage.rows.get(credentialObservationKey).phase,reason);
    assert.doesNotMatch(JSON.stringify([...storage.rows]),/private|sessions/);
  }
});
test('transport retries back off with the same identity; diagnostics failures cannot lose a grant',async()=>{
  const delays=[],ids=[];let now=0;
  const broker={async waitForCredential(id,budget){ids.push([id,budget]);if(ids.length<3)throw Error('private-secret');return {kind:'granted',auth:'private-auth'};}};
  const r=await checkoutCredential(broker,'id',{put:async()=>{throw Error('storage unavailable');}},{clock:()=>now,wait:async ms=>{delays.push(ms);now+=ms;}});
  assert.equal(r.grant.kind,'granted');assert.deepEqual(delays,[1000,2000]);assert.equal(r.waitMs,3000);assert.deepEqual(ids,[['id',30000],['id',30000],['id',30000]]);
  const storage=fixture();let count=0;
  const failed=await checkoutCredential({waitForCredential:async()=>{count++;throw Error('private-secret');}},'id',storage,{wait:async()=>{}});
  assert.equal(count,3);assert.equal(failed.reason,'credential_broker_unavailable');assert.doesNotMatch(JSON.stringify(failed),/private/);
});
test('public observation rejects arbitrary broker data and failed reads stay unknown',async()=>{
  const value={phase:'credential_wait',startedAt:100,updatedAt:100,transportAttempt:1,auth:'private',sessions:['private']};
  const env={CODEX_RUNTIME:{credentialObservation:async()=>value}};
  const o=await observeCredentials(env,{id:'attempt',state:'blocked'});
  assert.equal(o.active,false);assert.equal(o.waitMs,0);assert.doesNotMatch(JSON.stringify(o),/private|sessions/);
  assert.equal(safeCredentialObservation({...value,phase:'private'}),null);
  env.CODEX_RUNTIME.credentialObservation=async()=>{throw Error('private');};
  assert.deepEqual(await observeCredentials(env,{id:'attempt',state:'running'}),{available:false});
  assert.match(credentialLabel({available:false}),/unknown/);
});
