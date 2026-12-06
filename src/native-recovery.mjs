import {recoverableStoppedPoll} from './stopped-repository-poll.mjs';
import {recordRuntimeNote,recoveryBudgetNote} from './task-notes.mjs';
// Only explicit transport/service failures with shutdown evidence permit a new
// execution. Authentication, authority, model blockers and ambiguous outcomes
// require intervention. Never infer retry safety from free capacity alone.
const transientReasons=new Set([
  'task_attachments_unavailable','planner_attachment_upload_failed','task_notes_unavailable','cabinitron_parent_lookup_failed',
  'credential_broker_unavailable','container_result_timeout','container_process_exited','container_receipt_missing',
  ...['startup','request','response','result','launch','proxy','proxy_startup'].flatMap(phase=>
    ['capacity','unavailable','timeout','connection'].map(category=>`container_${phase}_${category}`)),
  ...['429','500','502','503','504'].flatMap(status=>[`container_http_${status}`,`container_result_http_${status}`]),
]);
export function recoveryPolicy(env) {
  const seconds=(key,fallback)=>{const n=Number(env[key]);return Number.isSafeInteger(n)&&n>=1?n:fallback;};
  return {base:seconds('NATIVE_RETRY_BASE_SECONDS',60),max:seconds('NATIVE_RETRY_MAX_SECONDS',3600),budget:seconds('NATIVE_RETRY_BUDGET_SECONDS',86400)};
}
export function recoveryDelay(env,count) {
  const p=recoveryPolicy(env);
  return Math.min(p.max,p.base*2**Math.min(count,20));
}
export function transientReceipt(receipt) {
  if(receipt.reason==='container_launch_unknown'){
    const r=receipt.result;
    return r?.launchNotAccepted===true && r.containerStopped===true && r.credentialCheckin==='confirmed'
      && (r.artifactsCredentialRevocation===undefined || r.artifactsCredentialRevocation==='confirmed');
  }
  if(receipt.reason==='artifacts_credential_broker_unavailable'){
    const result=receipt.result;
    return result?.containerStopped===true && result.credentialCheckin==='confirmed'
      && result.artifactsCredentialRevocation==='confirmed';
  }
  // These broker replies explicitly precede a grant. Legacy receipts without
  // that evidence and execution-time authentication errors retain their blocker.
  const checkoutWait = ['credential_pool_busy','credential_validation_failed','credential_reauthorization_required'].includes(receipt.reason)
    && receipt.result?.credentialWait?.outcome === receipt.reason;
  return (transientReasons.has(receipt.reason)||checkoutWait)&&receipt.result?.containerStopped===true
    && receipt.result?.credentialCheckin!=='unconfirmed'&&receipt.result?.artifactsCredentialRevocation!=='pending';
}
// An unconfirmed credential stays unconfirmed. Only the private runner can
// attest to the stopped process, broker-issued expiry and repository cleanup.
export function leaseRetryBoundary(receipt){
  const r=receipt.result, evidence=r?.credentialRecovery;
  if(receipt.state!=='blocked'||!recoverableStoppedPoll(receipt.reason,r?.containerPoll)||r?.containerStopped!==true||
    r.credentialCheckin!=='unconfirmed'||
    !Number.isSafeInteger(evidence?.leaseExpiresAtMs)||evidence.leaseExpiresAtMs<=0)return null;
  if(receipt.reason==='container_result_timeout'&&r.deadlineImplementationVerified!==true)return null;
  if(!Number.isSafeInteger(evidence.capabilityExpiresAtMs)||evidence.capabilityExpiresAtMs<=0)return null;
  const closed=evidence.artifactsGrant==='closed'&&r.artifactsCredentialRevocation==='confirmed';
  const unused=evidence.artifactsGrant==='none'&&r.artifactsCredentialRevocation==null;
  return closed||unused?Math.floor(Math.max(evidence.leaseExpiresAtMs,evidence.capabilityExpiresAtMs)/1000)+1:null;
}
// Commit terminal evidence and retry intent together. A crash must never turn
// a recoverable receipt into a persistent blocker between two database writes.
export async function persistNativeReceipt(env,native,receipt,encoded,error,executionSlice=null) {
  const p=recoveryPolicy(env);
  const leaseBoundary=executionSlice==null?null:leaseRetryBoundary(receipt);
  const previousLeaseRetry=leaseBoundary&&native.recovery_started_at&&await env.DB.prepare(`
    SELECT 1 FROM native_task_history WHERE task_id=? AND kind='retry_scheduled' AND attempt_id<>?
      AND created_at>=? AND json_extract(evidence_json,'$.lease_not_before') IS NOT NULL LIMIT 1`)
    .bind(native.task_id,native.id,native.recovery_started_at).first();
  const retry=['blocked','failed'].includes(receipt.state)&&(transientReceipt(receipt)||Boolean(leaseBoundary&&!previousLeaseRetry));
  await env.DB.batch([
    env.DB.prepare(`UPDATE standalone_tasks SET state=?,result_json=?,error=?,updated_at=unixepoch() WHERE id=? AND state='running'
      AND (? IS NULL OR EXISTS (SELECT 1 FROM native_task_attempts a WHERE a.id=standalone_tasks.id AND a.rpc_execution_slice=?))`)
      .bind(receipt.state,encoded,error,native.id,executionSlice,executionSlice),
    env.DB.prepare(`UPDATE native_task_attempts SET
      rpc_retry_at=NULL,rpc_execution_slice=NULL,rpc_failure_since=NULL,rpc_failures=0,
      recovery_started_at=CASE WHEN ? THEN COALESCE(recovery_started_at,unixepoch()) ELSE recovery_started_at END,
      retry_at=CASE WHEN ? AND COALESCE(recovery_started_at,unixepoch())+?>MAX(unixepoch(),?)
        AND EXISTS (SELECT 1 FROM native_tasks t WHERE t.id=task_id AND t.archived_at IS NULL AND t.manual_unblocked_attempt_id IS NOT native_task_attempts.id)
        THEN MAX(unixepoch()+?,?) ELSE NULL END
      WHERE id=? AND changes()=1`)
      .bind(Number(retry),Number(retry),p.budget,leaseBoundary??0,recoveryDelay(env,native.retry_count),leaseBoundary??0,native.id),
    env.DB.prepare(`INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json)
      SELECT task_id,id,'retry_scheduled','scheduler',json_object('reason',?,'retry_at',retry_at,'retry_count',retry_count,'budget_seconds',?,'lease_not_before',?)
      FROM native_task_attempts WHERE id=? AND retry_at IS NOT NULL AND changes()=1`)
      .bind(receipt.reason??null,p.budget,leaseBoundary,native.id),
    env.DB.prepare(`UPDATE native_tasks AS t SET scheduling_blocker_json=json_object(
        'reason','Automatic execution recovery budget exhausted','attempt_id',?,
        'evidence',json_object('last_error',?,'failure_since',?,'retry_count',?,'budget_seconds',?),
        'required_intervention','Inspect the repeated failure, restore service, then Unblock.'),
        version=version+1,updated_at=unixepoch()
      WHERE t.id=? AND t.archived_at IS NULL AND ? AND t.scheduling_blocker_json IS NULL AND ?=(SELECT a.id FROM native_task_attempts a
        WHERE a.task_id=t.id ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1)
      AND EXISTS (SELECT 1 FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id
        WHERE a.id=? AND a.retry_at IS NULL AND a.recovery_started_at+?<=unixepoch()
        AND s.state IN ('blocked','failed') AND s.error IS ? AND s.result_json=?)`)
      .bind(native.id,error,native.recovery_started_at??null,native.retry_count,p.budget,native.task_id,Number(retry),native.id,native.id,p.budget,error,encoded),
    env.DB.prepare(`INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json)
      SELECT id,?,'retry_budget_exhausted','scheduler',scheduling_blocker_json
      FROM native_tasks WHERE id=? AND changes()=1 AND json_extract(scheduling_blocker_json,'$.attempt_id')=?`)
      .bind(native.id,native.task_id,native.id),
    recoveryBudgetNote(env.DB,native.task_id)
  ]);
}

export async function planNativeRpcRecovery(env,native,expectedSlice=native.rpc_execution_slice??null) {
  const task=await env.DB.prepare('SELECT archived_at FROM native_tasks WHERE id=?').bind(native.task_id).first();
  if(!task || task.archived_at!==null)return;
  const since=native.rpc_failure_since??Math.floor(Date.now()/1000);
  if(Math.floor(Date.now()/1000)-since>=recoveryPolicy(env).budget) {
    await recordRuntimeNote(env,native,{state:'blocked',reason:'receipt_recovery_budget_exhausted'},expectedSlice);
    await env.DB.prepare("UPDATE standalone_tasks SET state='blocked',error='Dispatch/runtime receipt recovery budget exhausted; restore service, inspect evidence and retire runner, then Unblock',updated_at=unixepoch() WHERE id=? AND state IN ('queued','running') AND EXISTS (SELECT 1 FROM native_task_attempts a WHERE a.id=standalone_tasks.id AND a.rpc_execution_slice IS ?)").bind(native.id,expectedSlice).run();
  } else {
    await env.DB.batch([
      env.DB.prepare(`UPDATE native_task_attempts SET rpc_retry_at=unixepoch()+?,rpc_failure_since=COALESCE(rpc_failure_since,unixepoch()),rpc_failures=rpc_failures+1
        WHERE id=? AND rpc_execution_slice IS ? AND EXISTS (SELECT 1 FROM standalone_tasks s WHERE s.id=native_task_attempts.id AND s.state IN ('queued','running'))`)
        .bind(recoveryDelay(env,native.rpc_failures),native.id,expectedSlice),
      env.DB.prepare(`INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json)
        SELECT task_id,id,'receipt_retry_scheduled','scheduler',json_object('reason','Dispatch, runtime or receipt service unavailable','retry_at',rpc_retry_at,'failure_since',rpc_failure_since,'failures',rpc_failures)
        FROM native_task_attempts WHERE id=? AND changes()=1`).bind(native.id)
    ]);
  }
}
