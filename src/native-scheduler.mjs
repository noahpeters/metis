import {nativeTasksForIdentity} from './native-tasks.mjs';
import {latestAttemptSQL,dependenciesPendingSQL} from './native-task-board.mjs';
import {recordNativeRecovery,recordNativeReceipt} from './native-recovery.mjs';

// No process-local locks: admission and recovery compare versions inside D1
// transactions. Ready intent, receipts, retry dates and outboxes survive restarts.
export async function reconcileNativeTasks(env) {
  const {results}=await env.DB.prepare(`SELECT t.*,s.state AS execution_state,s.id AS attempt_id,s.result_json,s.error,
      ${dependenciesPendingSQL} AS dependencies_pending
    FROM native_tasks t LEFT JOIN standalone_tasks s ON s.id=${latestAttemptSQL}
    WHERE t.phase='ready' AND t.scheduling_state<>'blocked'
      AND (s.id IS NULL OR t.recovery_attempt_id=s.id OR s.state IN ('blocked','failed')
        OR (s.state='completed' AND json_extract(s.result_json,'$.repository.publication.state')='blocked'
          AND NOT EXISTS (SELECT 1 FROM repository_publication_jobs j WHERE j.attempt_id=s.id AND j.state IN ('queued','running'))))
    ORDER BY t.scheduler_checked_at,t.created_at,t.rowid LIMIT 100`).all();
  for(const task of results) {
    await env.DB.prepare('UPDATE native_tasks SET scheduler_checked_at=unixepoch() WHERE id=?').bind(task.id).run();
    if(task.scheduling_state==='retry_wait') {
      if(task.retry_at>Math.floor(Date.now()/1000))continue;
      // A receipt retry retains its slot and runtime identity. A stopped runner
      // gets a fresh attempt only through the normal capacity/dependency gate.
      const mode=JSON.parse(task.blocker_json??'{}').mode;
      if(mode==='publication'&&task.attempt_id){
        const token=crypto.randomUUID();
        await env.DB.batch([
          env.DB.prepare("UPDATE native_tasks SET scheduling_state='eligible',recovery_attempt_id=NULL,mutation_token=?,version=version+1 WHERE id=? AND version=? AND scheduling_state='retry_wait'").bind(token,task.id,task.version),
          env.DB.prepare("INSERT OR IGNORE INTO repository_publication_jobs(id,attempt_id,mode) SELECT ?,?,'publish' WHERE NOT EXISTS (SELECT 1 FROM repository_publication_jobs WHERE attempt_id=? AND state IN ('queued','running')) AND EXISTS (SELECT 1 FROM native_tasks WHERE id=? AND mutation_token=?)").bind(crypto.randomUUID(),task.attempt_id,task.attempt_id,task.id,token),
          env.DB.prepare("UPDATE repository_publication_jobs SET sent_at=NULL WHERE attempt_id=? AND state IN ('queued','running') AND EXISTS (SELECT 1 FROM native_tasks WHERE id=? AND mutation_token=?)").bind(task.attempt_id,task.id,token)
        ]);
        continue;
      }
      if(mode==='receipt'&&task.attempt_id) {
        const token=crypto.randomUUID();
        await env.DB.batch([
          env.DB.prepare("UPDATE native_tasks SET scheduling_state='eligible',recovery_attempt_id=NULL,mutation_token=?,version=version+1,updated_at=unixepoch() WHERE id=? AND version=? AND scheduling_state='retry_wait'").bind(token,task.id,task.version),
          env.DB.prepare("UPDATE standalone_tasks SET state='queued',updated_at=unixepoch() WHERE id=? AND state IN ('blocked','failed') AND EXISTS (SELECT 1 FROM native_tasks WHERE id=? AND mutation_token=?)").bind(task.attempt_id,task.id,token),
          env.DB.prepare("UPDATE native_task_attempts SET sent_at=NULL WHERE id=? AND EXISTS (SELECT 1 FROM native_tasks WHERE id=? AND mutation_token=?)").bind(task.attempt_id,task.id,token)
        ]);
        continue;
      }
      await env.DB.prepare("UPDATE native_tasks SET scheduling_state='eligible',version=version+1,updated_at=unixepoch() WHERE id=? AND version=? AND scheduling_state='retry_wait'").bind(task.id,task.version).run();
      task.version++;
    } else if(['blocked','failed'].includes(task.execution_state)&&task.recovery_attempt_id!==task.attempt_id) {
      await recordNativeReceipt(env,task.attempt_id,{state:task.execution_state,reason:task.error?.replace(/^Cloud runtime: /,'')??'execution_incomplete',result:JSON.parse(task.result_json??'null')});
      continue;
    }
    if(task.dependencies_pending)continue;
    if(task.execution_state==='completed'){
      const result=JSON.parse(task.result_json??'null');
      const publication=result?.repository?.publication;
      if(task.recovery_attempt_id!==task.attempt_id){
        // Recover a terminal receipt saved just before its recovery state was recorded.
        await recordNativeReceipt(env,task.attempt_id,{state:'completed',result});
        continue;
      }
      if(publication?.state==='blocked'&&publication.retryable!==false)await env.DB.prepare("INSERT OR IGNORE INTO repository_publication_jobs(id,attempt_id,mode) VALUES (?,?,'publish')").bind(crypto.randomUUID(),task.attempt_id).run();
      await env.DB.prepare("UPDATE repository_publication_jobs SET state='queued',sent_at=NULL WHERE attempt_id=? AND state IN ('blocked','running') AND EXISTS (SELECT 1 FROM native_tasks WHERE id=? AND scheduling_state='eligible' AND version=?)").bind(task.attempt_id,task.id,task.version).run();
      await env.DB.prepare("UPDATE native_tasks SET recovery_attempt_id=NULL,blocker_json=NULL,version=version+1 WHERE id=? AND version=? AND scheduling_state='eligible'").bind(task.id,task.version).run();
      continue;
    }
    if(task.recovery_attempt_id===task.attempt_id&&task.attempt_id&&JSON.parse(task.result_json??'null')?.containerStopped!==true) {
      // Explicit unblock of an ambiguous runner reconciles the original ID.
      // It never authorizes a second runner, even after an operator intervenes.
      const token=crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare("UPDATE native_tasks SET mutation_token=?,recovery_attempt_id=NULL,version=version+1 WHERE id=? AND version=? AND scheduling_state='eligible'").bind(token,task.id,task.version),
        env.DB.prepare("UPDATE standalone_tasks SET state='queued',updated_at=unixepoch() WHERE id=? AND state IN ('blocked','failed') AND EXISTS (SELECT 1 FROM native_tasks WHERE id=? AND mutation_token=?)").bind(task.attempt_id,task.id,token),
        env.DB.prepare("UPDATE native_task_attempts SET sent_at=NULL WHERE id=? AND EXISTS (SELECT 1 FROM native_tasks WHERE id=? AND mutation_token=?)").bind(task.attempt_id,task.id,token)
      ]);
      continue;
    }
    const response=await nativeTasksForIdentity('scheduler@from-trees.com','POST',`/api/tasks/${task.id}/start`,{version:task.version,attempt_id:crypto.randomUUID()},env);
    if(response.status===503) {
      const message=(await response.json()).error.message;
      await env.DB.prepare("UPDATE native_tasks SET queue_condition='runtime' WHERE id=?").bind(task.id).run();
      await recordNativeRecoveryForTask(env,task,message);
    } else if(response.status===409) {
      await env.DB.prepare("UPDATE native_tasks SET queue_condition='capacity' WHERE id=? AND version=?").bind(task.id,task.version).run();
    } else if(response.status===400) {
      await recordNativeRecoveryForTask(env,task,'Invalid repository binding');
    }
  }
}
async function recordNativeRecoveryForTask(env,task,message) {
  if(task.attempt_id) {
    await recordNativeRecovery(env,task.attempt_id,{reason:'repository_unavailable',evidence:message,recoverable:message!=='Repository binding is not configured'});
    return;
  }
  // Configuration is a specific intervention, service availability is a wait.
  // Ready tasks without a runner remain eligible during runtime outages.
  if(!['Repository binding is not configured','Invalid repository binding'].includes(message))return;
  const detail=JSON.stringify({reason:'repository_configuration',evidence:message,intervention:'Configure the repository binding, then Unblock',attempt_id:null});
  const token=crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare("UPDATE native_tasks SET scheduling_state='blocked',blocker_json=?,mutation_token=?,version=version+1 WHERE id=? AND version=? AND scheduling_state='eligible'").bind(detail,token,task.id,task.version),
    env.DB.prepare("INSERT INTO native_task_history(task_id,kind,actor,detail_json) SELECT id,'blocked','scheduler',? FROM native_tasks WHERE id=? AND mutation_token=?").bind(detail,task.id,token)
  ]);
}
