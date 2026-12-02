// Only explicit, understood signals authorize a fresh execution. Unknown errors
// require intervention; ambiguous transport only polls the SAME durable identity.
const transientReasons = new Set(['execution_timeout','provider_rate_limited','provider_unavailable','container_http_429','container_http_502','container_http_503','container_http_504','container_startup_capacity','container_startup_unavailable','container_startup_connection','container_startup_timeout','credential_broker_unavailable']);
export function retryPolicy(env) {
  const seconds=(name,fallback,min)=>{const n=Number(env[name]);return Number.isSafeInteger(n)&&n>=min?n:fallback;};
  const base=seconds('NATIVE_RETRY_BASE_SECONDS',60,1);
  return {base,max:Math.max(base,seconds('NATIVE_RETRY_MAX_SECONDS',3600,1)),window:seconds('NATIVE_RETRY_WINDOW_SECONDS',86400,1)};
}
export async function recordNativeRecovery(env,id,{reason,evidence,mode='execution',recoverable=false}={}) {
  const row=await env.DB.prepare(`SELECT t.* FROM native_tasks t JOIN native_task_attempts a ON a.task_id=t.id WHERE a.id=?
    AND a.id=(SELECT last.id FROM native_task_attempts last WHERE last.task_id=t.id ORDER BY last.created_at DESC,last.rowid DESC LIMIT 1)`).bind(id).first();
  if(!row||row.scheduling_state==='blocked'||(row.scheduling_state==='retry_wait'&&row.retry_at>Math.floor(Date.now()/1000)))return;
  const now=Math.floor(Date.now()/1000),policy=retryPolicy(env);
  const started=row.retry_started_at??now;
  const retry=recoverable&&now-started<policy.window;
  const detail={reason,evidence,attempt_id:id,mode,retry_exhausted:recoverable&&!retry,elapsed_seconds:now-started,policy,intervention:retry?'Automatic recovery scheduled; inspect history if repeated':mode==='receipt'?'Restore runtime connectivity and confirm runner state, then Unblock to reconcile the same execution':'Resolve the reported condition, then Unblock'};
  const delay=Math.min(policy.max,policy.base*2**Math.min(row.retry_count,20));
  const token=crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(`UPDATE native_tasks SET scheduling_state=?,blocker_json=?,retry_at=?,retry_count=retry_count+1,retry_started_at=?,recovery_attempt_id=?,mutation_token=?,version=version+1,updated_at=unixepoch()
      WHERE id=? AND version=? AND scheduling_state<>'blocked'`).bind(retry?'retry_wait':'blocked',JSON.stringify(detail),retry?now+delay:null,started,id,token,row.id,row.version),
    env.DB.prepare(`INSERT INTO native_task_history(task_id,attempt_id,kind,actor,detail_json)
      SELECT ?,?,?, 'scheduler',? WHERE EXISTS (SELECT 1 FROM native_tasks WHERE id=? AND mutation_token=?)`).bind(row.id,id,retry?'retry_scheduled':'blocked',JSON.stringify({...detail,delay:retry?delay:null}),row.id,token)
  ]);
}
export async function recordNativeReceipt(env,id,receipt) {
  if(receipt.state==='completed'){
    const publication=receipt.result?.repository?.publication;
    if(publication?.state==='blocked')await recordNativeRecovery(env,id,{reason:publication.reason??'publication_blocked',evidence:'Repository publication requires recovery',mode:'publication',recoverable:publication.retryable!==false&&['provider_transport_unknown','repository_publication_failed','provider_http_429','provider_http_502','provider_http_503','provider_http_504'].includes(publication.reason)});
    return;
  }
  if(!['blocked','failed'].includes(receipt.state))return;
  await recordNativeRecovery(env,id,{reason:receipt.reason??'execution_incomplete',evidence:'Runtime returned '+receipt.state+'; containerStopped='+String(receipt.result?.containerStopped===true),
    mode:receipt.result?.containerStopped===true?'execution':'receipt',recoverable:transientReasons.has(receipt.reason)});
}
