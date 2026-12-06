import {attachmentAccess,plannerAttachmentAccess} from './task-attachments.mjs';
import {provisionTaskNotes,recordRuntimeNote} from './task-notes.mjs';
import {persistNativeReceipt,planNativeRpcRecovery,transientReceipt,leaseRetryBoundary} from './native-recovery.mjs';
import {publicRepositoryResult} from './repository-adapters/progress.mjs';
import {requiresUiEvidence,uiEvidenceRequired} from './repository-adapters/ui-evidence.mjs';

async function recoverCompletedPackage(db,id,task,receipt){
  if(!transientReceipt(receipt)||receipt.result.credentialCheckin!=='confirmed')return receipt;
  const row=await db.prepare(`SELECT value FROM repository_records WHERE key=? AND json_extract(value,'$.state')='completed'
    AND json_extract(value,'$.intent.attemptId')=? AND json_extract(value,'$.intent.taskId')=?`)
    .bind('execution:'+id,id,task.logicalTaskId).first();
  if(!row)return receipt;
  const {intent,result}=JSON.parse(row.value);
  if(intent.snapshot.source.adapter==='artifacts'&&receipt.result.artifactsCredentialRevocation!=='confirmed')return receipt;
  const needsEvidence=requiresUiEvidence(intent.snapshot.source,intent.changeSet)&&!intent.review.comparisons.length;
  const publication={
    state:'recovering',reason:needsEvidence?uiEvidenceRequired:'publication_receipt_interrupted',
    detail:{message:'The completed change package survived an interrupted runner response.',
      evidence:{attemptId:id,baseRevision:intent.snapshot.revision,changeSetDigest:intent.changeSetDigest,code:receipt.reason}},
  };
  return {state:'completed',result:{...publicRepositoryResult(result),containerStopped:true,
    containerStopForced:receipt.result.containerStopForced,credentialCheckin:receipt.result.credentialCheckin,
    artifactsCredentialRevocation:receipt.result.artifactsCredentialRevocation,containerPoll:receipt.result.containerPoll,
    repository:{binding:task.repositoryBinding,executionId:id,publication},
  }};
}
// Real execution occurs in the private cloud runtime Worker, never in this
// control-plane isolate. The runtime durably deduplicates execution by task ID.
export async function executeStandaloneCodex(env,id,attempts=1,repositoryTask=null) {
  const row=await env.DB.prepare("SELECT id,instructions,state,verification FROM standalone_tasks WHERE id=? AND executor='codex'").bind(id).first();
  if (!row || !['queued','running'].includes(row.state)) return;
  const native=await env.DB.prepare('SELECT * FROM native_task_attempts WHERE id=?').bind(id).first();
  if(native?.rpc_retry_at>Math.floor(Date.now()/1000))return;
  if (env.STANDALONE_CODEX_ENABLED!=='true' || !env.CODEX_RUNTIME) {
    if(native){await planNativeRpcRecovery(env,native);return;}
    await env.DB.prepare("UPDATE standalone_tasks SET state='blocked',error='Cloud Codex runtime is disabled or unavailable',updated_at=unixepoch() WHERE id=? AND state IN ('queued','running')").bind(id).run();
    return;
  }
  let claim;
  try {
    claim=await env.DB.prepare("UPDATE standalone_tasks SET state='running',execution_started_at=COALESCE(execution_started_at,unixepoch()),updated_at=unixepoch() WHERE id=? AND state IN ('queued','running') AND NOT EXISTS (SELECT 1 FROM native_task_attempts a JOIN native_tasks t ON t.id=a.task_id WHERE a.id=standalone_tasks.id AND t.archived_at IS NOT NULL)").bind(id).run();
  } catch(error) {
    // The migration also fences older Workers. A release wait consumes no
    // execution retry budget and the native outbox reuses the exact slice.
    if(!native||![error,error?.cause].some(e=>String(e?.message??'').includes('metis_runtime_deployment_hold')))throw error;
    await env.DB.prepare(`UPDATE native_task_attempts SET rpc_retry_at=unixepoch()+30,
      rpc_execution_slice=COALESCE(rpc_execution_slice,?) WHERE id=?
      AND EXISTS (SELECT 1 FROM standalone_tasks WHERE id=? AND state IN ('running','queued'))`)
      .bind(repositoryTask?.executionSlice??null,id,id).run();
    return;
  }
  if(!claim.meta.changes)return;
  try {
    if(native&&repositoryTask?.executionSlice!=null) {
      const slice=await env.DB.prepare('UPDATE native_task_attempts SET rpc_execution_slice=? WHERE id=? AND (rpc_execution_slice IS NULL OR rpc_execution_slice<=?)').bind(repositoryTask.executionSlice,id,repositoryTask.executionSlice).run();
      if(!slice.meta.changes)return true;
    }
    const notes=native?await provisionTaskNotes(env,id):undefined;
    let attachments;
    if(env.TASK_ATTACHMENTS){
      if(notes)attachments=attachmentAccess(env,notes.taskId,notes.token);
      else if(row.verification==='intake_plan_v1')attachments=await plannerAttachmentAccess(env,id);
    }
    let githubReferences;
    if(native?.reference_plan_id){
      const snapshot=await env.DB.prepare('SELECT references_json FROM native_planning_runs WHERE id=? AND task_id=?')
        .bind(native.reference_plan_id,native.task_id).first();
      githubReferences=JSON.parse(snapshot.references_json).references;
      if(!githubReferences?.length)throw Error('Planning references missing');
    }
    let receipt=await env.CODEX_RUNTIME.execute({taskId:id,instructions:row.instructions,verification:row.verification,...(githubReferences&&{githubReferences}),...(native?.execution_plan&&{executionPlan:native.execution_plan}),...(repositoryTask??{}),...(attachments?{attachments}:{}),...(notes?{notes}:{})});
    if(native&&repositoryTask?.executionSlice!=null) {
      const current=await env.DB.prepare('SELECT rpc_execution_slice FROM native_task_attempts WHERE id=?').bind(id).first();
      if(current?.rpc_execution_slice>repositoryTask.executionSlice)return true;
      // An accepted call can outlive its RPC connection. A heartbeat written
      // after the current slice began is reason to poll that same receipt.
      // It cannot attest completion, credential return or a safe new attempt.
      if(receipt?.reason==='execution_acceptance_ambiguous'){
        const active=await env.DB.prepare(`SELECT 1 FROM repository_records r JOIN repository_records p ON p.key=?
          JOIN runtime_active_slices a ON a.attempt_id=? AND a.slice=?
          WHERE r.key=? AND json_extract(r.value,'$.state')='running' AND json_extract(r.value,'$.slice')=?
          AND p.updated_at>r.updated_at AND p.updated_at BETWEEN unixepoch()-90 AND unixepoch()`)
          .bind('progress:'+id,id,repositoryTask.executionSlice,'execution:'+id,repositoryTask.executionSlice).first();
        if(active){await planNativeRpcRecovery(env,native,repositoryTask.executionSlice);return;}
      }
    }
    if(native&&receipt?.credentialWait){
      const {startedAtMs,endedAtMs}=receipt.credentialWait;
      if(Number.isFinite(startedAtMs)&&Number.isFinite(endedAtMs)&&endedAtMs>=startedAtMs){
        const evidence=JSON.stringify({slice:repositoryTask?.executionSlice??0,startedAtMs,endedAtMs});
        await env.DB.prepare(`INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json)
          SELECT ?,?,'credential_wait','runtime',? WHERE NOT EXISTS (SELECT 1 FROM native_task_history
          WHERE attempt_id=? AND kind='credential_wait' AND json_extract(evidence_json,'$.slice')=?)`)
          .bind(native.task_id,id,evidence,id,repositoryTask?.executionSlice??0).run();
      }
    }
    if(repositoryTask?.executionSlice!=null&&receipt?.state==='continuing'&&receipt.reason==='execution_timeout'&&receipt.result?.containerStopped===true&&receipt.result?.credentialCheckin==='confirmed') {
      if(native)await env.DB.prepare('UPDATE native_task_attempts SET rpc_failure_since=NULL,rpc_failures=0,rpc_retry_at=NULL WHERE id=? AND rpc_execution_slice=?').bind(id,repositoryTask.executionSlice).run();
      return true;
    }
    if (!receipt || !['completed','blocked','failed'].includes(receipt.state)) throw new Error('Invalid cloud runtime receipt');
    if(native&&repositoryTask&&['blocked','failed'].includes(receipt.state))receipt=await recoverCompletedPackage(env.DB,id,repositoryTask,receipt);
    // A missing result can coincide with publication. Only retry a timed-out
    // lease after the durable ledger identifies this slice as still implementing.
    if(receipt?.reason==='container_result_timeout'&&receipt.result?.credentialRecovery){
      const implementing=await env.DB.prepare(`SELECT 1 FROM repository_records WHERE key=?
        AND json_extract(value,'$.state')='running' AND json_extract(value,'$.slice')=?
        AND json_type(value,'$.intent') IS NULL`).bind('execution:'+id,repositoryTask?.executionSlice??null).first();
      receipt={...receipt,result:{...receipt.result,deadlineImplementationVerified:Boolean(implementing)}};
    }
    // Includes a cached legacy receipt if a delivery straddled deployment.
    const state=repositoryTask&&receipt.reason==='execution_timeout'&&receipt.result?.containerStopped===true?'failed':receipt.state;
    let result=receipt.result;
    if (receipt.state==='completed' && (result?.operation!=='codex_exec' || result.taskId!==id || result.billingMode!=='included_subscription' || result.exitCode!==0 || result.turnCompleted!==true || typeof result.threadId!=='string' || !result.threadId || !Number.isInteger(result.commandCount) || result.commandCount<(row.verification==='intake_plan_v1'?0:1))) throw new Error('Cloud runtime did not supply command execution evidence');
    if (receipt.state==='completed' && row.verification && row.verification!=='intake_plan_v1' && (result.verification?.kind!==row.verification || result.verification.passed!==true)) throw new Error('Cloud runtime independent verification missing');
    if (receipt.state==='completed' && result.containerStopped!==true) throw new Error('Cloud runtime shutdown was not confirmed');
    if(native&&receipt.state!=='completed') {
      const automatic=transientReceipt(receipt)||Boolean(repositoryTask?.executionSlice!=null&&leaseRetryBoundary(receipt));
      const note=await recordRuntimeNote(env,native,receipt,repositoryTask?.executionSlice??null,automatic);
      if(!note.posted)receipt={...receipt,result:{...receipt.result,runtimeNoteWriteFallback:note}};
    }
    result=receipt.result;
    const encoded=JSON.stringify(result??null);
    if (new TextEncoder().encode(encoded).length>48000) throw new Error('Cloud runtime result exceeded limit');
    const error=state==='completed'?null:('Cloud runtime: '+String(receipt.reason??'execution_incomplete').replace(/[^a-z0-9_]/gi,'').slice(0,100));
    if(native)await persistNativeReceipt(env,native,{...receipt,state,result},encoded,error,repositoryTask?.executionSlice??null);
    else await env.DB.prepare("UPDATE standalone_tasks SET state=?,result_json=?,error=?,updated_at=unixepoch() WHERE id=? AND state='running'").bind(state,encoded,error,id).run();
  } catch(error) {
    if(native) {
      if(repositoryTask?.executionSlice!=null) {
        const current=await env.DB.prepare('SELECT rpc_execution_slice FROM native_task_attempts WHERE id=?').bind(id).first();
        if(current?.rpc_execution_slice>repositoryTask.executionSlice)return true;
      }
      await planNativeRpcRecovery(env,native,repositoryTask?.executionSlice??native.rpc_execution_slice??null);
      return;
    }
    // Retrying RPC asks for the same durably deduplicated task. It does not
    // authorize relaunching Codex after an ambiguous failure.
    if (repositoryTask?.executionSlice==null&&attempts>=4) await env.DB.prepare("UPDATE standalone_tasks SET state='blocked',error='Cloud runtime receipt unavailable; inspect before retrying',updated_at=unixepoch() WHERE id=? AND state='running'").bind(id).run();
    throw error;
  }
}
