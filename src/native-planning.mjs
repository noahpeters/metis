import {latestAttemptSQL,pendingReworkSQL} from './native-task-board.mjs';
import {executeStandaloneCodex} from './standalone-codex.mjs';
import {readIntakePlan} from './intake-plan.mjs';
import {transientReceipt,recoveryDelay,recoveryPolicy} from './native-recovery.mjs';

export const planningRequired=env=>env.NATIVE_TASK_PLANNING==='required';
export const planGate=env=>planningRequired(env)?'t.execution_plan IS NOT NULL':'1';
const eligible=`t.phase='ready' AND t.archived_at IS NULL AND t.recovered_review_json IS NULL
  AND t.scheduling_blocker_json IS NULL AND t.execution_plan IS NULL AND t.planning_run_id IS NULL
  AND (t.planning_retry_at IS NULL OR t.planning_retry_at<=unixepoch())
  AND (${pendingReworkSQL} OR s.id IS NULL OR (s.state IN ('blocked','failed')
    AND (s.id=t.manual_unblocked_attempt_id OR EXISTS(SELECT 1 FROM native_task_attempts a WHERE a.id=s.id AND a.retry_at<=unixepoch()))))`;
const candidateFrom=`FROM native_tasks t LEFT JOIN standalone_tasks s ON s.id=${latestAttemptSQL}`;
const slotFree=`NOT EXISTS(SELECT 1 FROM standalone_tasks r WHERE r.verification='intake_plan_v1'
  AND (r.state IN ('queued','running') OR EXISTS(SELECT 1 FROM runtime_active_slices a WHERE a.attempt_id=r.id)))`;

async function claimPlanner(env){
  const db=env.DB;
  const row=await db.prepare(`SELECT t.*,COALESCE((SELECT execution_instructions FROM native_rework_requests
    WHERE task_id=t.id AND state='queued'),t.instructions) AS brief ${candidateFrom}
    WHERE ${eligible} AND ${slotFree} AND NOT EXISTS(SELECT 1 FROM runtime_release_hold WHERE expires_at>unixepoch())
    ORDER BY t.priority_rank LIMIT 1`).first();
  if(!row)return;
  const comments=await db.prepare("SELECT body FROM native_task_notes WHERE task_id=? AND author_type='human' ORDER BY sequence DESC LIMIT 12").bind(row.id).all();
  const dependencies=await db.prepare('SELECT p.id,p.number,p.title,substr(p.instructions,1,1500) AS brief FROM native_task_dependencies d JOIN native_tasks p ON p.id=d.dependency_id WHERE d.task_id=? ORDER BY p.number').bind(row.id).all();
  const previous=await db.prepare("SELECT body FROM native_task_notes WHERE task_id=? AND author_id='intake-planner' AND body LIKE 'Execution plan'||char(10)||'%' ORDER BY sequence DESC LIMIT 1").bind(row.id).first();
  const prior=await db.prepare(`SELECT s.error,json_extract(s.result_json,'$.blockers') AS blockers FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id WHERE a.task_id=? ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1`).bind(row.id).first();
  const planningBlocker=await db.prepare("SELECT body FROM native_task_notes WHERE task_id=? AND author_id='intake-planner' ORDER BY sequence DESC LIMIT 1").bind(row.id).first();
  const context={previousPlan:previous?.body??null,previousPlanningDecision:planningBlocker?.body??null,previousImplementation:prior,title:row.title,data:JSON.parse(row.data_json),dependencies:dependencies.results,
    recentHumanComments:comments.results.reverse().map(n=>n.body.slice(0,2000))};
  const id=crypto.randomUUID();
  await db.batch([
    db.prepare(`INSERT INTO standalone_tasks (id,instructions,state,executor,verification)
      SELECT ?,?,'queued','codex','intake_plan_v1' ${candidateFrom} WHERE t.id=? AND t.version=? AND ${eligible} AND ${slotFree}`).bind(id,row.brief,row.id,row.version),
    db.prepare('INSERT INTO native_planning_runs(id,task_id,context_json) SELECT ?,?,? WHERE changes()=1').bind(id,row.id,JSON.stringify(context)),
    db.prepare("UPDATE native_tasks SET planning_run_id=?,scheduling_wait=NULL,version=version+1 WHERE id=? AND changes()=1").bind(id,row.id),
  ]);
}

async function settle(env,row){
  const {id,task_id:taskId}=row;
  const result=JSON.parse(row.result_json??'null'),reason=row.error?.replace(/^Cloud runtime: /,'');
  const approved=row.state==='completed'&&result?.taskId===id&&result.containerStopped===true&&result.credentialCheckin==='confirmed';
  const decision=approved?readIntakePlan(result.intake,JSON.parse(row.context_json).previousPlan):null;
  const now=Math.floor(Date.now()/1000);
  if(!decision&&now-(row.failure_since??now)<recoveryPolicy(env).budget&&transientReceipt({reason,result})){
    await env.DB.prepare(`UPDATE native_tasks SET planning_run_id=NULL,planning_failures=planning_failures+1,planning_failure_since=COALESCE(planning_failure_since,unixepoch()),
      planning_retry_at=unixepoch()+?,scheduling_wait='service_retry',version=version+1 WHERE id=? AND planning_run_id=?`)
      .bind(recoveryDelay(env,row.failures),taskId,id).run();
    return;
  }
  const text=decision?.text??('Planning could not produce a verified execution plan. '+(reason??'Invalid or incomplete planner receipt')+'.');
  const ready=decision?.decision==='ready';
  const blocker=ready?null:JSON.stringify({tag:'blocked: planning',reason:text,required_intervention:'Clarify the brief or resolve the planner failure, then unblock to plan again.'});
  await env.DB.batch([
    env.DB.prepare(`UPDATE native_tasks SET execution_plan=?,scheduling_blocker_json=?,planning_run_id=NULL,
      scheduling_wait=NULL,planning_failures=0,planning_failure_since=NULL,planning_retry_at=NULL,version=version+1,updated_at=unixepoch()
      WHERE id=? AND planning_run_id=? AND phase='ready' AND archived_at IS NULL`).bind(ready?text:null,blocker,taskId,id),
    env.DB.prepare(`INSERT INTO native_task_notes(task_id,author_id,author_type,request_id,body)
      SELECT ?,'intake-planner','automation',?,? WHERE changes()=1`).bind(taskId,id,decision?.note??text),
  ]);
}

export async function executePlanning(env,id,attempts=1){
  const row=await env.DB.prepare(`SELECT p.context_json,t.planning_run_id,t.archived_at,s.state
    FROM native_planning_runs p JOIN native_tasks t ON t.id=p.task_id JOIN standalone_tasks s ON s.id=p.id WHERE p.id=?`).bind(id).first();
  if(!row)return;
  const deliveryToken=crypto.randomUUID();
  if(['queued','running'].includes(row.state)){
    // Duplicate queue deliveries must not race a valid in-flight runtime receipt.
    const claimed=await env.DB.prepare(`UPDATE native_planning_runs SET delivery_until=unixepoch()+600,delivery_token=?
      WHERE id=? AND (delivery_until IS NULL OR delivery_until<=unixepoch())`).bind(deliveryToken,id).run();
    if(!claimed.meta.changes)return;
  }
  if(row.state==='queued'&&(row.planning_run_id!==id||row.archived_at!==null)){
    await env.DB.prepare("UPDATE standalone_tasks SET state='blocked',error='Planning input changed before dispatch',result_json='{\"containerStopped\":true}' WHERE id=? AND state='queued'").bind(id).run();
  }else{
    try{await executeStandaloneCodex(env,id,attempts,{planningContext:JSON.parse(row.context_json)});}
    finally{await env.DB.prepare('UPDATE native_planning_runs SET delivery_until=NULL,delivery_token=NULL WHERE id=? AND delivery_token=?').bind(id,deliveryToken).run();}
  }
  await finalizePlanning(env);
}
async function finalizePlanning(env){
  const {results}=await env.DB.prepare(`SELECT s.id,s.state,s.error,s.result_json,p.context_json,t.id AS task_id,t.planning_failure_since AS failure_since,t.planning_failures AS failures
    FROM native_tasks t JOIN standalone_tasks s ON s.id=t.planning_run_id JOIN native_planning_runs p ON p.id=s.id WHERE s.state IN ('completed','blocked','failed')`).all();
  for(const row of results)await settle(env,row);
}
export async function reconcilePlanning(env){
  if(!planningRequired(env))return;
  await finalizePlanning(env);
  await claimPlanner(env);
  const row=await env.DB.prepare(`SELECT p.id FROM native_planning_runs p JOIN standalone_tasks s ON s.id=p.id
    WHERE s.state IN ('queued','running') AND (p.delivery_until IS NULL OR p.delivery_until<=unixepoch()) AND (p.sent_at IS NULL OR p.sent_at<=unixepoch()-180) ORDER BY s.created_at LIMIT 1`).first();
  if(row){
    await env.DISPATCH_QUEUE.send({type:'native_planning',taskId:row.id});
    await env.DB.prepare('UPDATE native_planning_runs SET sent_at=unixepoch() WHERE id=?').bind(row.id).run();
  }
}
