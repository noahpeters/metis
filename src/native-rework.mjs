import {planGate} from './native-planning.mjs';
import {latestAttemptSQL,dependenciesCompleteSQL,pendingReworkSQL,deployedSQL} from './native-task-board.mjs';
import {codexCapacity,codexCapacityAvailableSQL,forceCapacityAvailableSQL,pendingForceSQL,FORCE_RUNNER_LIMIT} from './codex-capacity.mjs';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const response=(body,status=202)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json','cache-control':'no-store'}});
const fail=(message,status=409)=>response({error:{message}},status);
export {pendingReworkSQL};
const headChanged='Review head or target changed. Reconcile the existing review before Unblock.';
const terminalReview='Recorded review is closed or merged. Refresh review status; reopen a closed review with its owner before Unblock. Use a new task for follow-up to a merged review.';
const exactDeployed=`${deployedSQL} AND json_extract(s.result_json,'$.repository.publication.observation.review.id')=json_extract(q.target_json,'$.review.id')
  AND json_extract(q.target_json,'$.adapter')='github' AND json_extract(q.target_json,'$.taskId')=t.id
  AND json_extract(q.target_json,'$.attemptId')=s.id AND json_extract(s.result_json,'$.repository.publication.observation.review.revision')=json_extract(q.target_json,'$.review.revision')`;
const conflictOnly=q=>q.reason==='resolve_conflicts'&&/^(?:please )?(?:resolve|fix)(?: (?:all|the))? (?:merge )?conflicts(?: and (?:run|rerun) (?:the )?(?:checks|tests))?[.!]?$/i.test(q.instructions.trim());
const eligibleConflict=`q.state='queued' AND q.reason='resolve_conflicts' AND t.archived_at IS NULL AND t.phase='ready'
  AND t.planning_run_id IS NULL AND t.recovered_review_json IS NULL
  AND q.execution_instructions=t.instructions||char(10)||char(10)||'Rework (resolve_conflicts): '||q.instructions
  AND (t.scheduling_blocker_json IS NULL OR ((json_extract(t.scheduling_blocker_json,'$.reason')='${headChanged}' OR (json_extract(t.scheduling_blocker_json,'$.reason')='${terminalReview}' AND ${exactDeployed}))
    AND EXISTS(SELECT 1 FROM native_task_history h WHERE h.task_id=t.id AND h.kind='rework_blocked'
      AND h.actor='scheduler' AND h.evidence_json=t.scheduling_blocker_json)))
  AND s.id=q.target_attempt_id AND s.state='completed' AND json_extract(s.result_json,'$.repository.publication.receipt')=json(q.target_json)
  AND json_extract(s.result_json,'$.repository.publication.state')='published'
  AND (json_extract(s.result_json,'$.containerStopped')=1 OR json_extract(s.result_json,'$.runnerRetired')=1)`;
const conflictRows=`FROM native_rework_requests q JOIN native_tasks t ON t.id=q.task_id
  JOIN standalone_tasks s ON s.id=${latestAttemptSQL}`;

async function recordConflictResolution(env,task,q,proof){
  const target=JSON.parse(q.target_json),encoded=JSON.stringify(proof);
  if(proof.url!==target.review.url||proof.number!==target.review.id||proof.originalHead!==target.review.revision||
    proof.repository!==target.repository||proof.targetRef!==target.targetRef||!Array.isArray(proof.requiredChecks)||
    !proof.requiredChecks.length||![proof.head,proof.base].every(value=>/^[a-f0-9]{40}$/.test(value)))return false;
  return settleConflict(env,task,q,encoded);
}
async function settleConflict(env,task,q,encoded,deployment=null){
  const [result]=await env.DB.batch([
    env.DB.prepare(`UPDATE native_rework_requests SET state='resolved',resolution_json=? WHERE id IN
      (SELECT q.id ${conflictRows} WHERE q.id=? AND t.version=? AND q.target_json=? AND ${eligibleConflict}
        ${deployment?`AND ${exactDeployed} AND json_extract(s.result_json,'$.repository.publication.observation.deployment.revision')=?`:''})`)
      .bind(encoded,q.id,task.version,q.target_json,...(deployment?[deployment]:[])),
    env.DB.prepare(`UPDATE native_tasks SET scheduling_blocker_json=NULL,scheduling_wait=NULL,scheduling_retry_at=NULL,
      scheduling_failures=0,scheduling_failure_since=NULL,version=version+1,updated_at=unixepoch() WHERE id=? AND changes()=1`).bind(q.task_id),
    env.DB.prepare(`INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json)
      SELECT ?,?,'rework_resolved','github-observation',json_object('request_id',?,'resolution',json(?)) WHERE changes()=1`)
      .bind(q.task_id,q.target_attempt_id,q.id,encoded),
    // Reevaluate the ordinary archival trigger now that the queued request is settled.
    ...(deployment?[env.DB.prepare('UPDATE standalone_tasks SET result_json=result_json WHERE id=? AND changes()=1').bind(q.target_attempt_id)]:[]),
  ]);
  return Boolean(result.meta.changes);
}

// Review reads do not need a runner or a deployment slot. The same conditional
// write competes with dispatch, so an already dispatched request cannot close.
export async function observeQueuedConflictResolutions(env){
  const {results}=await env.DB.prepare(`SELECT q.*,t.version,json_extract(t.data_json,'$.repositoryBinding') AS binding,
    CASE WHEN ${exactDeployed} THEN json_extract(s.result_json,'$.repository.publication.observation.deployment.revision') END AS deployed
    ${conflictRows} WHERE ${eligibleConflict} AND COALESCE(q.resolution_checked_at,0)<=unixepoch()-60
    ORDER BY COALESCE(q.resolution_checked_at,0),q.created_at LIMIT 5`).all();
  for(const q of results){
    const claimed=await env.DB.prepare("UPDATE native_rework_requests SET resolution_checked_at=unixepoch() WHERE id=? AND state='queued' AND COALESCE(resolution_checked_at,0)<=unixepoch()-60").bind(q.id).run();
    if(!claimed.meta.changes||!conflictOnly(q))continue;
    if(q.deployed){
      await settleConflict(env,q,q,JSON.stringify({state:'deployed',revision:q.deployed,review:JSON.parse(q.target_json).review}),q.deployed);
      continue;
    }
    try{
      const status=await env.CODEX_RUNTIME.repositoryReworkStatus(q.binding,{taskId:q.task_id,publication:JSON.parse(q.target_json),
        repositoryAuthority:JSON.parse(q.repository_authority_json??'null'),verifyConflictResolution:true});
      if(status?.resolution)await recordConflictResolution(env,q,q,status.resolution);
    }catch{continue;}
  }
}
export async function reworkReplay(env,id,body,email) {
  if(!uuid.test(body.attempt_id??''))return null;
  const q=await env.DB.prepare('SELECT * FROM native_rework_requests WHERE id=?').bind(body.attempt_id).first();
  if(!q)return null;
  return q.task_id===id&&q.requested_by===email&&q.reason===body.reason&&q.instructions===body.instructions
    ?response({id,attempt_id:q.id,rework_state:q.state}):fail('Rework request ID already used with different task, actor, reason or instructions. Reuse the original payload or choose a new request ID.');
}
export async function enqueueRework(env,task,body,email) {
  if(!uuid.test(body.attempt_id??''))return fail('A rework request UUID is required',400);
  if(!['fix_issues','resolve_conflicts','refresh_base'].includes(body.reason)||typeof body.instructions!=='string'||!body.instructions.trim()||body.instructions.length>8000)return fail('Supply a valid rework reason and 1 to 8000 characters of instructions.',400);
  const instructions=task.instructions+'\n\nRework ('+body.reason+'): '+body.instructions;
  if(instructions.length>10000)return fail('Combined original and rework instructions exceed 10000 characters.',400);
  if(await env.DB.prepare("SELECT 1 FROM native_rework_requests WHERE task_id=? AND state='queued'").bind(task.id).first())return fail('Rework is already queued for this task. Inspect the existing request before submitting another.');
  if(await env.DB.prepare('SELECT 1 FROM standalone_tasks WHERE id=?').bind(body.attempt_id).first())return fail('Request ID belongs to an existing execution attempt. Choose a new request ID.');
  const prior=await env.DB.prepare(`SELECT s.*,a.id,a.repository_authority_json FROM native_tasks t JOIN native_task_attempts a ON a.id=${latestAttemptSQL} JOIN standalone_tasks s ON s.id=a.id WHERE t.id=?`).bind(task.id).first();
  if(prior?.state!=='completed')return fail('Rework requires the latest completed submitted review. Wait for the active attempt or resolve its blocker first.');
  const repository=JSON.parse(prior.result_json??'null')?.repository,publication=repository?.publication;
  if(['closed','integrated'].includes(publication?.observation?.review?.state))return fail('Review is closed or merged. Reopen a closed review with its owner before requesting rework; merged reviews cannot be updated.');
  if(!repository?.canRework||publication?.state!=='published'||!publication.receipt?.review?.id)return fail('Rework requires a published review from a provider that supports updating the same review.');
  if(await env.DB.prepare("SELECT 1 FROM repository_publication_jobs WHERE attempt_id=? AND state IN ('queued','running')").bind(prior.id).first())return fail('Review publication or observation is active. Wait for it to finish, then refresh before requesting rework.');
  if(task.phase!=='ready'||task.scheduling_blocker_json)return fail('Task is not eligible for rework. Resolve its scheduling blocker and Unblock first.');
  const result=await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO native_rework_requests(id,task_id,target_attempt_id,target_json,repository_authority_json,reason,instructions,execution_instructions,requested_by)
      SELECT ?,t.id,?,?,?,?,?,?,? FROM native_tasks t JOIN standalone_tasks s ON s.id=${latestAttemptSQL}
      WHERE t.id=? AND t.version=? AND t.phase='ready' AND t.archived_at IS NULL AND t.scheduling_blocker_json IS NULL
        AND s.id=? AND s.state='completed' AND json_extract(s.result_json,'$.repository.publication.receipt')=json(?)
        AND NOT EXISTS (SELECT 1 FROM standalone_tasks WHERE id=?)
        AND NOT EXISTS (SELECT 1 FROM repository_publication_jobs WHERE attempt_id=s.id AND state IN ('queued','running'))`)
      .bind(body.attempt_id,prior.id,JSON.stringify(publication.receipt),prior.repository_authority_json??null,body.reason,body.instructions,instructions,email,task.id,body.version,prior.id,JSON.stringify(publication.receipt),body.attempt_id),
    env.DB.prepare(`UPDATE native_tasks SET version=version+1,scheduling_wait='scheduler',updated_at=unixepoch() WHERE id=? AND changes()=1`).bind(task.id),
    env.DB.prepare(`INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json) SELECT ?,?,'rework_queued',?,json_object('request_id',?,'reason',?,'target_attempt_id',?) WHERE changes()=1`).bind(task.id,prior.id,email,body.attempt_id,body.reason,prior.id)
  ]);
  if(result[0].meta.changes)return response({id:task.id,attempt_id:body.attempt_id,rework_state:'queued'});
  return await reworkReplay(env,task.id,body,email)??fail('Rework is already queued, the task or review changed, publication is active, or the request ID belongs to another attempt. Refresh and inspect queued rework and history.');
}

// Probe before the transactional capacity claim; a slow provider does not hold a DB lock.
// The pinned receipt is checked again in SQL and by the runner before preparing work.
export async function dispatchRework(env,task,manual=null) {
  const force=Boolean(manual?.force);
  const q=await env.DB.prepare("SELECT * FROM native_rework_requests WHERE task_id=? AND state='queued'").bind(task.id).first();
  if(!q)return null;
  const prior=await env.DB.prepare(`SELECT s.* FROM native_tasks t JOIN standalone_tasks s ON s.id=${latestAttemptSQL} WHERE t.id=?`).bind(task.id).first();
  if(prior?.id!==q.target_attempt_id||prior.state!=='completed'||JSON.stringify(JSON.parse(prior.result_json??'null')?.repository?.publication?.receipt)!==q.target_json)return {blocker:'Queued rework target changed or is no longer completed. Reconcile the original submitted review and execution history before Unblock.'};
  if(['closed','integrated'].includes(JSON.parse(prior.result_json??'null')?.repository?.publication?.observation?.review?.state))return {blocker:terminalReview};
  if(!JSON.parse(prior.result_json??'null')?.containerStopped&&!JSON.parse(prior.result_json??'null')?.runnerRetired)return {wait:'runner_retirement'};
  if(await env.DB.prepare("SELECT 1 FROM repository_publication_jobs WHERE attempt_id=? AND state IN ('queued','running')").bind(prior.id).first())return {wait:'publication'};
  const target=JSON.parse(q.target_json),binding=JSON.parse(task.data_json).repositoryBinding;
  const capability=await env.CODEX_RUNTIME?.repositoryCapabilities(binding);
  if(!capability?.configured)throw Error('Repository binding/runtime unavailable; restore access.');
  if(!capability.canRework)return {blocker:'Provider cannot update this review. Restore support for same-review updates before Unblock.'};
  const status=await env.CODEX_RUNTIME.repositoryReworkStatus(binding,{taskId:task.id,publication:target,repositoryAuthority:JSON.parse(q.repository_authority_json??'null'),
    ...(conflictOnly(q)&&{verifyConflictResolution:true})});
  if(!status?.ok) {
    if(status?.resolution&&conflictOnly(q))return {resolved:await recordConflictResolution(env,task,q,status.resolution)};
    if(status?.wait==='review_checks')return {wait:'review_checks'};
    if(status?.blocker)return {blocker:status.blocker};
    throw Error('Review status unavailable; restore repository read access.');
  }
  const result=await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO standalone_tasks(id,instructions,state,executor)
      SELECT q.id,q.execution_instructions,'${force?'running':'queued'}','codex' FROM native_rework_requests q JOIN native_tasks t ON t.id=q.task_id JOIN standalone_tasks s ON s.id=${latestAttemptSQL}
      WHERE q.id=? AND q.state='queued' AND t.version=? AND t.archived_at IS NULL AND t.phase='ready' AND t.scheduling_blocker_json IS NULL
        AND ${manual?'1':'(SELECT version FROM native_task_order WHERE id=1)=?'} AND s.id=q.target_attempt_id AND s.state='completed'
        AND json_extract(s.result_json,'$.repository.publication.receipt')=json(q.target_json)
        AND COALESCE(json_extract(s.result_json,'$.repository.publication.observation.review.state'),'open') NOT IN ('closed','integrated')
        AND (json_extract(s.result_json,'$.containerStopped')=1 OR json_extract(s.result_json,'$.runnerRetired')=1)
        AND NOT EXISTS (SELECT 1 FROM repository_publication_jobs WHERE attempt_id=s.id AND state IN ('queued','running'))
        AND ${planGate(env)} AND ${dependenciesCompleteSQL} AND ${force?forceCapacityAvailableSQL:codexCapacityAvailableSQL}
        AND ${manual?`NOT EXISTS(SELECT 1 FROM native_manual_starts m WHERE m.task_id=t.id AND m.state='pending' AND m.id<>?)`:`NOT ${pendingForceSQL}`}
        AND NOT EXISTS(SELECT 1 FROM runtime_release_hold WHERE expires_at>unixepoch())`)
      .bind(q.id,task.version,...(manual?[]:[task.order_version]),force?FORCE_RUNNER_LIMIT:codexCapacity(env),...(manual?[manual.id]:[])),
    env.DB.prepare(`INSERT INTO native_task_attempts(id,task_id,requested_by,rework_reason,rework_target_json,repository_authority_json,force_immediate)
      SELECT id,task_id,requested_by,reason,target_json,repository_authority_json,${Number(force)} FROM native_rework_requests WHERE id=? AND changes()=1`).bind(q.id),
    env.DB.prepare("UPDATE native_rework_requests SET state='dispatched',dispatched_at=unixepoch() WHERE id=? AND changes()=1").bind(q.id),
    env.DB.prepare("UPDATE native_tasks SET version=version+1,scheduling_wait=NULL,scheduling_retry_at=NULL,scheduling_failure_since=NULL,scheduling_failures=0,updated_at=unixepoch() WHERE id=? AND changes()=1").bind(task.id),
    env.DB.prepare(`INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json) SELECT ?,?,'rework_dispatched',?,json_object('request_id',?,'target_attempt_id',?) WHERE changes()=1`).bind(task.id,q.id,manual?.email??'scheduler',q.id,q.target_attempt_id),
    ...(manual?[env.DB.prepare(`INSERT INTO native_manual_starts(id,task_id,requested_by,force_immediate,state,attempt_id)
      SELECT ?,?,?,?,'finished',? WHERE changes()=1 ON CONFLICT(id) DO UPDATE SET state='finished',attempt_id=excluded.attempt_id
      WHERE native_manual_starts.task_id=excluded.task_id AND native_manual_starts.state='pending'`).bind(manual.id,task.id,manual.email,Number(force),q.id)]:[])
  ]);
  return result[0].meta.changes?{attempt_id:q.id}:null;
}
