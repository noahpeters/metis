import {recordNativeRecovery,recordNativeReceipt} from './native-recovery.mjs';
// Real execution occurs in the private cloud runtime Worker, never in this
// control-plane isolate. The runtime durably deduplicates execution by task ID.
export async function executeStandaloneCodex(env,id,attempts=1,repositoryTask=null,native=false) {
  const row=await env.DB.prepare("SELECT id,instructions,state,verification FROM standalone_tasks WHERE id=? AND executor='codex'").bind(id).first();
  if (!row || !['queued','running'].includes(row.state)) return;
  if (env.STANDALONE_CODEX_ENABLED!=='true' || !env.CODEX_RUNTIME) {
    if(native){await recordNativeRecovery(env,id,{reason:'runtime_unavailable',evidence:'Cloud runtime is disabled or unavailable',mode:'receipt',recoverable:true});return;}
    await env.DB.prepare("UPDATE standalone_tasks SET state='blocked',error='Cloud Codex runtime is disabled or unavailable',updated_at=unixepoch() WHERE id=? AND state IN ('queued','running')").bind(id).run();
    return;
  }
  await env.DB.prepare("UPDATE standalone_tasks SET state='running',execution_started_at=COALESCE(execution_started_at,unixepoch()),updated_at=unixepoch() WHERE id=? AND state='queued'").bind(id).run();
  try {
    const receipt=await env.CODEX_RUNTIME.execute({taskId:id,instructions:row.instructions,verification:row.verification,...(repositoryTask??{})});
    if(repositoryTask?.executionSlice!=null&&receipt?.state==='continuing'&&receipt.reason==='execution_timeout'&&receipt.result?.containerStopped===true&&receipt.result?.credentialCheckin==='confirmed')return true;
    if (!receipt || !['completed','blocked','failed'].includes(receipt.state)) throw new Error('Invalid cloud runtime receipt');
    // Includes a cached legacy receipt if a delivery straddled deployment.
    const state=repositoryTask&&receipt.reason==='execution_timeout'&&receipt.result?.containerStopped===true?'failed':receipt.state;
    const result=receipt.result;
    if (receipt.state==='completed' && (result?.operation!=='codex_exec' || result.taskId!==id || result.billingMode!=='included_subscription' || result.exitCode!==0 || result.turnCompleted!==true || typeof result.threadId!=='string' || !result.threadId || !Number.isInteger(result.commandCount) || result.commandCount<1)) throw new Error('Cloud runtime did not supply command execution evidence');
    if (receipt.state==='completed' && row.verification && (result.verification?.kind!==row.verification || result.verification.passed!==true)) throw new Error('Cloud runtime independent verification missing');
    if (receipt.state==='completed' && result.containerStopped!==true) throw new Error('Cloud runtime shutdown was not confirmed');
    const encoded=JSON.stringify(result??null);
    if (new TextEncoder().encode(encoded).length>48000) throw new Error('Cloud runtime result exceeded limit');
    const saved=await env.DB.prepare("UPDATE standalone_tasks SET state=?,result_json=?,error=?,updated_at=unixepoch() WHERE id=? AND state='running'").bind(state,encoded,state==='completed'?null:('Cloud runtime: '+String(receipt.reason??'execution_incomplete').replace(/[^a-z0-9_]/gi,'').slice(0,100)),id).run();
    if(native&&saved.meta.changes&&state==='completed')await env.DB.prepare("UPDATE native_tasks SET recovery_attempt_id=NULL,blocker_json=NULL,retry_at=NULL,retry_count=0,retry_started_at=NULL WHERE id=(SELECT task_id FROM native_task_attempts WHERE id=?) AND scheduling_state<>'blocked' AND ?=(SELECT a.id FROM native_task_attempts a WHERE a.task_id=native_tasks.id ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1)").bind(id,id).run();
    if(native&&saved.meta.changes)await recordNativeReceipt(env,id,{...receipt,reason:String(receipt.reason??'execution_incomplete').replace(/[^a-z0-9_]/gi,'').slice(0,100)});
  } catch(error) {
    // Retrying RPC asks for the same durably deduplicated task. It does not
    // authorize relaunching Codex after an ambiguous failure.
    if(native){
      if(repositoryTask?.executionSlice!=null)throw error;
      await recordNativeRecovery(env,id,{reason:'runtime_receipt_unavailable',evidence:'No valid runtime receipt; original execution identity retained',mode:'receipt',recoverable:true});
      return;
    }
    if (repositoryTask?.executionSlice==null&&attempts>=4) await env.DB.prepare("UPDATE standalone_tasks SET state='blocked',error='Cloud runtime receipt unavailable; inspect before retrying',updated_at=unixepoch() WHERE id=? AND state='running'").bind(id).run();
    throw error;
  }
}
