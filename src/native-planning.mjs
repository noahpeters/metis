import {forceCapacityAvailableSQL,FORCE_RUNNER_LIMIT,pendingForceSQL} from './codex-capacity.mjs';
import {startExecutionWorkflow} from './workflow-dispatch.mjs';
import {githubSourceLinks} from './planning-source-links.mjs';
import {latestAttemptSQL,pendingReworkSQL,dependenciesCompleteSQL} from './native-task-board.mjs';
import {executeStandaloneCodex} from './standalone-codex.mjs';
import {checkpointSelectionSQL} from './execution-recovery.mjs';
import {readIntakePlan} from './intake-plan.mjs';
import {transientReceipt,recoveryDelay,recoveryPolicy} from './native-recovery.mjs';

export const planningRequired=env=>env.NATIVE_TASK_PLANNING==='required';
export const planGate=env=>planningRequired(env)?'t.execution_plan IS NOT NULL':'1';
const eligible=`t.phase='ready' AND t.archived_at IS NULL AND t.recovered_review_json IS NULL
  AND t.scheduling_blocker_json IS NULL
  AND ${dependenciesCompleteSQL}
  AND t.execution_plan IS NULL AND t.planning_run_id IS NULL
  AND NOT EXISTS(SELECT 1 FROM native_planning_runs p JOIN runtime_active_slices active ON active.attempt_id=p.id WHERE p.task_id=t.id)
  AND (t.planning_retry_at IS NULL OR t.planning_retry_at<=unixepoch())
  AND (${pendingReworkSQL} OR s.id IS NULL OR (s.state IN ('blocked','failed')
    AND (s.id=t.manual_unblocked_attempt_id OR EXISTS(SELECT 1 FROM native_task_attempts a WHERE a.id=s.id AND a.retry_at<=unixepoch()))))`;
const candidateFrom=`FROM native_tasks t LEFT JOIN standalone_tasks s ON s.id=${latestAttemptSQL}`;
const slotFree=`NOT EXISTS(SELECT 1 FROM standalone_tasks r WHERE r.verification='intake_plan_v1' AND NOT EXISTS(SELECT 1 FROM native_planning_runs p WHERE p.id=r.id AND p.force_request_id IS NOT NULL)
  AND (r.state IN ('queued','running') OR EXISTS(SELECT 1 FROM runtime_active_slices a WHERE a.attempt_id=r.id)))`;

// Resolve explicit task references within this repository before the read-only
// planner runs. Mentioning a task supplies context without adding a dependency.
async function referencedTasks(db,row){
  const matches=row.brief.matchAll(/\b(?:task|m[ée]tis)\s+#([1-9]\d*)\b/gi);
  const numbers=[...new Set(Array.from(matches,m=>Number(m[1])).filter(Number.isSafeInteger))].slice(0,12);
  if(!numbers.length)return [];
  const {results}=await db.prepare(`SELECT id,number,title,substr(instructions,1,2000) AS brief
    FROM native_tasks WHERE number IN (SELECT value FROM json_each(?)) AND id!=?
    AND json_extract(data_json,'$.repositoryBinding')=json_extract(?,'$.repositoryBinding')
    ORDER BY number`).bind(JSON.stringify(numbers),row.id,row.data_json).all();
  return results;
}

async function claimPlanner(env,taskId=null,forceRequestId=null){
  const admission=forceRequestId
    ? `${forceCapacityAvailableSQL} AND EXISTS(SELECT 1 FROM native_manual_starts m WHERE m.id=? AND m.task_id=t.id AND m.state='pending' AND m.force_immediate=1)`
    : `NOT ${pendingForceSQL} AND ${slotFree}`;
  const params=forceRequestId?[FORCE_RUNNER_LIMIT,forceRequestId]:[];
  const db=env.DB;
  const row=await db.prepare(`SELECT t.*,COALESCE((SELECT execution_instructions FROM native_rework_requests
    WHERE task_id=t.id AND state='queued'),t.instructions) AS brief ${candidateFrom}
    WHERE ${eligible} AND (? IS NULL OR t.id=?) AND ${admission} AND NOT EXISTS(SELECT 1 FROM runtime_release_hold WHERE expires_at>unixepoch())
    ORDER BY t.priority_rank LIMIT 1`).bind(taskId,taskId,...params).first();
  if(!row)return;
  const comments=await db.prepare("SELECT body FROM native_task_notes WHERE task_id=? AND author_type='human' ORDER BY sequence DESC LIMIT 12").bind(row.id).all();
  const dependencies=await db.prepare('SELECT p.id,p.number,p.title,substr(p.instructions,1,1500) AS brief FROM native_task_dependencies d JOIN native_tasks p ON p.id=d.dependency_id WHERE d.task_id=? ORDER BY p.number').bind(row.id).all();
  const previous=await db.prepare("SELECT body FROM native_task_notes WHERE task_id=? AND author_id='intake-planner' AND body LIKE 'Execution plan'||char(10)||'%' ORDER BY sequence DESC LIMIT 1").bind(row.id).first();
  const savedCheckpoint=checkpointSelectionSQL({current:'a',inclusive:true,projection:`json_object(
    'attemptId',prior.id,'repository',json_extract(record.value,'$.snapshot.source.repository'),
    'ref',json_extract(record.value,'$.snapshot.source.ref'),'baseRevision',json_extract(record.value,'$.snapshot.revision'),
    'files',COALESCE(json_array_length(record.value,'$.changeSet.changes'),json_array_length(record.value,'$.previousCheckpoint.changes')))`});
  const prior=await db.prepare(`SELECT s.error,json_extract(s.result_json,'$.blockers') AS blockers,
    (${savedCheckpoint}) AS checkpoint FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id
    WHERE a.task_id=? ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1`).bind(row.id).first();
  if(prior)prior.checkpoint=JSON.parse(prior.checkpoint??'null');
  const agentNotes=await db.prepare("SELECT substr(body,1,1600) AS body FROM native_task_notes WHERE task_id=? AND author_type='agent' ORDER BY sequence DESC LIMIT 5").bind(row.id).all();
  const planningBlocker=await db.prepare("SELECT body FROM native_task_notes WHERE task_id=? AND author_id='intake-planner' ORDER BY sequence DESC LIMIT 1").bind(row.id).first();
  const context={previousPlan:previous?.body??null,previousPlanningDecision:planningBlocker?.body??null,previousImplementation:prior,title:row.title,data:JSON.parse(row.data_json),dependencies:dependencies.results,
    referencedTasks:await referencedTasks(db,row),
    recentImplementationNotes:agentNotes.results.reverse().map(n=>n.body),
    recentHumanComments:comments.results.reverse().map(n=>n.body.slice(0,2000))};
  const id=crypto.randomUUID();
  await db.batch([
    db.prepare(`INSERT INTO standalone_tasks (id,instructions,state,executor,verification)
      SELECT ?,?,'queued','codex','intake_plan_v1' ${candidateFrom} WHERE t.id=? AND t.version=? AND ${eligible} AND ${admission} AND NOT EXISTS(SELECT 1 FROM runtime_release_hold WHERE expires_at>unixepoch())`).bind(id,row.brief,row.id,row.version,...params),
    db.prepare('INSERT INTO native_planning_runs(id,task_id,context_json,force_request_id) SELECT ?,?,?,? WHERE changes()=1').bind(id,row.id,JSON.stringify(context),forceRequestId),
    db.prepare("UPDATE native_tasks SET planning_run_id=?,scheduling_wait=NULL,version=version+1 WHERE id=? AND changes()=1").bind(id,row.id),
  ]);
}

async function settle(env,row){
  const {id,task_id:taskId}=row;
  const result=JSON.parse(row.result_json??'null'),reason=row.error?.replace(/^Cloud runtime: /,'');
  const approved=row.state==='completed'&&result?.taskId===id&&result.containerStopped===true&&result.credentialCheckin==='confirmed';
  const snapshot=JSON.parse(row.references_json??'null');
  const sources=snapshot?.references??[];
  const prior=sources.length?null:JSON.parse(row.context_json).previousPlan;
  const decision=approved?readIntakePlan(result.intake,prior):null;
  const now=Math.floor(Date.now()/1000);
  // A deployment can briefly serve the previous container image. Its ordinary
  // execution receipt has no intake decision. Retry once after verified cleanup.
  const legacyReceipt=approved && !Object.hasOwn(result,'intake') && typeof result.finalMessage==='string';
  const retryLegacy=legacyReceipt && row.failures===0;
  // Intake is read-only. Give a timed-out first pass one fresh attempt only
  // when the stopped runner returned its credential without executing commands.
  const retryTimeout=reason==='execution_timeout'&&row.failures===0&&result?.containerStopped===true&&
    result.credentialCheckin==='confirmed'&&result.commandCount===0&&
    result.executionProgress?.lastCommand===null&&Array.isArray(result.executionProgress.commands)&&result.executionProgress.commands.length===0&&
    (result.artifactsCredentialRevocation==null||result.artifactsCredentialRevocation==='confirmed');
  if(!decision&&now-(row.failure_since??now)<recoveryPolicy(env).budget&&(retryLegacy||retryTimeout||transientReceipt({reason,result}))){
    await env.DB.prepare(`UPDATE native_tasks SET planning_run_id=NULL,planning_failures=planning_failures+1,planning_failure_since=COALESCE(planning_failure_since,unixepoch()),
      planning_retry_at=unixepoch()+?,scheduling_wait='service_retry',version=version+1 WHERE id=? AND planning_run_id=?`)
      .bind(recoveryDelay(env,row.failures),taskId,id).run();
    return;
  }
  const manifest=sources.map(source=>source.url+' @ '+source.commit+'\n'+source.files.map(file=>'  '+file.path).join('\n')).join('\n');
  const plannerFailure={
    intake_shell_command_observed:'The planning runner attempted a shell command. Retry with the supplied references and planning tools.',
    intake_response_not_json:'The planning runner returned unreadable JSON. Retry the planning pass.',
    intake_decision_invalid:'The planning response did not meet the execution-plan requirements. Review the outcome, steps, acceptance checks and any unresolved questions.',
  }[reason];
  const text=snapshot?.error??decision?.text??plannerFailure??('Planning could not produce a verified execution plan. '+(reason??(legacyReceipt?'The runner returned a standard execution receipt without an intake decision':'Invalid or incomplete planner receipt'))+'.');
  const ready=!snapshot?.error&&decision?.decision==='ready';
  const plan=ready&&manifest?text+'\n\nPinned GitHub sources\n'+manifest:text;
  const blocker=ready?null:JSON.stringify({tag:'blocked: planning',reason:text,required_intervention:'Clarify the brief or resolve the planner failure, then unblock to plan again.'});
  await env.DB.batch([
    env.DB.prepare(`UPDATE native_tasks SET execution_plan=?,reference_plan_id=?,scheduling_blocker_json=?,planning_run_id=NULL,
      scheduling_wait=NULL,planning_failures=0,planning_failure_since=NULL,planning_retry_at=NULL,version=version+1,updated_at=unixepoch()
      WHERE id=? AND planning_run_id=? AND phase='ready' AND archived_at IS NULL`).bind(ready?plan:null,ready&&sources.length?id:null,blocker,taskId,id),
    env.DB.prepare(`INSERT INTO native_task_notes(task_id,author_id,author_type,request_id,body)
      SELECT ?,'intake-planner','automation',?,? WHERE changes()=1`).bind(taskId,id,(ready&&manifest?plan:decision?.note??text).slice(0,10000)),
  ]);
}

export async function executePlanning(env,id,attempts=1,delivery=null){
  const row=await env.DB.prepare(`SELECT p.context_json,p.references_json,s.instructions,t.planning_run_id,t.archived_at,s.state
    FROM native_planning_runs p JOIN native_tasks t ON t.id=p.task_id JOIN standalone_tasks s ON s.id=p.id WHERE p.id=?`).bind(id).first();
  if(!row)return;
  const deliveryToken=crypto.randomUUID();
  if(['queued','running'].includes(row.state)){
    // Duplicate queue deliveries must not race a valid in-flight runtime receipt.
    const claimed=await env.DB.prepare(`UPDATE native_planning_runs SET delivery_until=unixepoch()+600,delivery_token=?
      WHERE id=? AND (? IS NULL OR (force_request_id IS NOT NULL)=?)
      AND (delivery_until IS NULL OR delivery_until<=unixepoch())`).bind(deliveryToken,id,delivery,Number(delivery==='direct')).run();
    if(!claimed.meta.changes)return;
  }
  if(row.state==='queued'&&(row.planning_run_id!==id||row.archived_at!==null)){
    await env.DB.prepare("UPDATE standalone_tasks SET state='blocked',error='Planning input changed before dispatch',result_json='{\"containerStopped\":true}' WHERE id=? AND state='queued'").bind(id).run();
  }else if(['queued','running'].includes(row.state)){
    try{
      const context=JSON.parse(row.context_json);
      const links=githubSourceLinks([row.instructions,...(context.recentHumanComments??[]),...(context.dependencies??[]).map(d=>d.brief),JSON.stringify(context.data)]);
      let snapshot=JSON.parse(row.references_json??'null');
      if(links.length&&!snapshot&&row.state==='queued'){
        try{snapshot=await env.CODEX_RUNTIME.readPlanningReferences(links);}
        catch(error){
          if(attempts<4)throw error;
          snapshot={error:'GitHub dependency reader unavailable for '+links.join(', ')+'. Retry planning once the service is available.'};
        }
        // A redelivery must use the first persisted revision, even if a branch advances.
        const saved=await env.DB.prepare('UPDATE native_planning_runs SET references_json=? WHERE id=? AND delivery_token=? AND references_json IS NULL')
          .bind(JSON.stringify(snapshot),id,deliveryToken).run();
        if(!saved.meta.changes)return;
      }
      if(snapshot?.error){
        await env.DB.prepare("UPDATE standalone_tasks SET state='blocked',error='GitHub dependency unavailable during planning' WHERE id=? AND state='queued'").bind(id).run();
      }else{
        if(snapshot?.references?.length){
          context.githubReferences=snapshot.references;
          // A previously approved plan could describe an older dependency revision.
          context.previousPlan=null;
        }
        await executeStandaloneCodex(env,id,attempts,{planningContext:context});
      }
    }
    finally{await env.DB.prepare('UPDATE native_planning_runs SET delivery_until=NULL,delivery_token=NULL WHERE id=? AND delivery_token=?').bind(id,deliveryToken).run();}
  }
  await finalizePlanning(env);
}
async function finalizePlanning(env){
  const {results}=await env.DB.prepare(`SELECT s.id,s.state,s.error,s.result_json,p.context_json,p.references_json,t.id AS task_id,t.planning_failure_since AS failure_since,t.planning_failures AS failures
    FROM native_tasks t JOIN standalone_tasks s ON s.id=t.planning_run_id JOIN native_planning_runs p ON p.id=s.id WHERE s.state IN ('completed','blocked','failed')`).all();
  for(const row of results)await settle(env,row);
  const {continueManualStarts}=await import('./native-tasks.mjs');
  await continueManualStarts(env);
}
export async function reconcilePlanning(env){
  if(!planningRequired(env))return;
  await finalizePlanning(env);
  const pending=await env.DB.prepare(`SELECT m.id,m.task_id FROM native_manual_starts m JOIN native_tasks t ON t.id=m.task_id
    WHERE m.force_immediate=1 AND m.state='pending' AND t.execution_plan IS NULL AND t.planning_run_id IS NULL
    AND (t.planning_retry_at IS NULL OR t.planning_retry_at<=unixepoch()) ORDER BY m.rowid LIMIT 3`).all();
  for(const request of pending.results)await claimPlanner(env,request.task_id,request.id);
  await claimPlanner(env);
  const due=`FROM native_planning_runs p JOIN standalone_tasks s ON s.id=p.id
    WHERE s.state IN ('queued','running') AND (p.delivery_until IS NULL OR p.delivery_until<=unixepoch()) AND (p.sent_at IS NULL OR p.sent_at<=unixepoch()-180) `;
  const forced=await env.DB.prepare(`SELECT p.id ${due} AND p.force_request_id IS NOT NULL ORDER BY s.created_at LIMIT 3`).all();
  for(const run of forced.results)await deliverForcedPlan(env,run.id).catch(()=>{});
  const row=await env.DB.prepare(`SELECT p.id ${due} AND p.force_request_id IS NULL ORDER BY s.created_at LIMIT 1`).first();
  if(row){
    await env.PLANNING_QUEUE.send({type:'native_planning',taskId:row.id});
    await env.DB.prepare('UPDATE native_planning_runs SET sent_at=unixepoch() WHERE id=?').bind(row.id).run();
  }
}

async function deliverForcedPlan(env,id){
  await startExecutionWorkflow(env,id,{id,stage:'planning'},true);
  await env.DB.prepare('UPDATE native_planning_runs SET sent_at=unixepoch() WHERE id=?').bind(id).run();
}

// A planner already running for this task keeps its original delivery identity.
export async function requestManualPlanning(env,task,requestId,email,force){
  await env.DB.prepare(`INSERT OR IGNORE INTO native_manual_starts(id,task_id,requested_by,force_immediate)
    SELECT ?,t.id,?,? ${candidateFrom} WHERE t.id=? AND t.version=?
      AND t.phase='ready' AND t.archived_at IS NULL AND t.recovered_review_json IS NULL
      AND t.scheduling_blocker_json IS NULL
      ${force?`AND ${forceCapacityAvailableSQL} AND NOT EXISTS(SELECT 1 FROM runtime_release_hold WHERE expires_at>unixepoch())`:''}
      AND ${dependenciesCompleteSQL}
      AND (${pendingReworkSQL} OR s.id IS NULL OR (s.id=t.manual_unblocked_attempt_id AND s.state IN ('blocked','failed')
        AND (json_extract(s.result_json,'$.containerStopped')=1 OR json_extract(s.result_json,'$.runnerRetired')=1)))`)
    .bind(requestId,email,Number(force),task.id,task.version,...(force?[FORCE_RUNNER_LIMIT]:[])).run();
  const accepted=await env.DB.prepare('SELECT * FROM native_manual_starts WHERE id=? AND task_id=? AND requested_by=? AND force_immediate=?').bind(requestId,task.id,email,Number(force)).first();
  if(!accepted)return false;
  await claimPlanner(env,task.id,force?requestId:null);
  const run=await env.DB.prepare('SELECT planning_run_id AS id FROM native_tasks WHERE id=?').bind(task.id).first();
  if(run?.id){
    // Duplicate notifications are safe: executePlanning claims a delivery lease.
    if(force){
      await env.DB.prepare(`UPDATE native_planning_runs SET force_request_id=?,sent_at=NULL
        WHERE id=? AND task_id=? AND force_request_id IS NULL AND delivery_token IS NULL
        AND EXISTS(SELECT 1 FROM standalone_tasks WHERE id=? AND state='queued')`).bind(requestId,run.id,task.id,run.id).run();
      const plan=await env.DB.prepare('SELECT force_request_id FROM native_planning_runs WHERE id=?').bind(run.id).first();
      if(plan?.force_request_id)await deliverForcedPlan(env,run.id).catch(()=>{});
    }else await env.PLANNING_QUEUE.send({type:'native_planning',taskId:run.id}).catch(()=>{});
  }
  return true;
}
