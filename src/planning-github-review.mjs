import {loadRegistration} from './repository-registration.mjs';
import {latestAttemptSQL,pendingReworkSQL} from './native-task-board.mjs';
import {textDigest} from './recovered-cabinitron-review.mjs';

const fail=(message,status)=>Response.json({error:{message}},{status});
const latestPlan="(SELECT p.id FROM native_planning_runs p WHERE p.task_id=t.id ORDER BY p.rowid DESC LIMIT 1)";
const eligible=`t.phase='ready' AND t.archived_at IS NULL AND t.recovered_review_json IS NULL
  AND t.planning_run_id IS NULL AND t.planning_retry_at IS NULL AND NOT ${pendingReworkSQL}`;
const planning=`t.execution_plan IS NULL AND json_extract(t.scheduling_blocker_json,'$.tag')='blocked: planning'
  AND ${latestAttemptSQL} IS NULL
  AND EXISTS(SELECT 1 FROM standalone_tasks s WHERE s.id=${latestPlan} AND s.state IN ('failed','blocked','completed')
    AND (json_extract(s.result_json,'$.containerStopped')=1 OR json_extract(s.result_json,'$.runnerRetired')=1))
  AND NOT EXISTS(SELECT 1 FROM native_planning_runs p JOIN runtime_active_slices x ON x.attempt_id=p.id WHERE p.task_id=t.id)`;
const implementing=`EXISTS(SELECT 1 FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id
  WHERE a.id=${latestAttemptSQL} AND s.state IN ('failed','blocked') AND a.retry_at IS NULL
    AND t.manual_unblocked_attempt_id IS NOT a.id
    AND (json_extract(s.result_json,'$.containerStopped')=1 OR json_extract(s.result_json,'$.runnerRetired')=1)
    AND NOT EXISTS(SELECT 1 FROM runtime_active_slices x WHERE x.attempt_id=a.id))
  AND (t.scheduling_blocker_json IS NULL OR json_extract(t.scheduling_blocker_json,'$.tag')='blocked: implementing')`;
const accepted=['in_review','awaiting_deployment','deployed'];

export async function attachPlanningGithubReview(env,task,input,actor){
  const number=input.review_number,head=input.review_head;
  if(!Number.isSafeInteger(number)||number<=0||number>9999999999||typeof head!=='string'||!/^[a-f0-9]{40}$/.test(head))
    return fail('Enter the pull request number and its full reviewed commit.',400);
  const attempting=input.attempt_id!==undefined;
  if(attempting&&(typeof input.attempt_id!=='string'||!/^[a-f0-9-]{36}$/.test(input.attempt_id)))
    return fail('Enter the stopped implementation attempt ID.',400);
  const source=attempting?'implementation_operator':'planning_operator';
  const selected=attempting?latestAttemptSQL:latestPlan;
  const condition=attempting?implementing:planning;
  const existing=JSON.parse(task.recovered_review_json??'null');
  if(existing?.source===source&&existing.number===String(number)&&existing.head===head&&(!attempting||existing.attemptId===input.attempt_id))return Response.json({id:task.id});
  const row=await env.DB.prepare(`SELECT ${selected} AS recoveryId FROM native_tasks t WHERE t.id=? AND t.version=? AND ${eligible} AND ${condition}`)
    .bind(task.id,input.version).first();
  if(!row||(attempting&&row.recoveryId!==input.attempt_id))
    return fail(attempting?'Recovery requires the latest stopped implementation with no queued retry.':
      'Recovery requires a stopped planning pass, its current blocker and no implementation attempts.',409);
  const binding=JSON.parse(task.data_json).repositoryBinding;
  const registration=binding&&await loadRegistration(env.DB,binding);
  if(!registration||binding==='cabinitron')return fail('This action requires an enrolled GitHub repository.',409);
  const briefSha256=await textDigest(task.instructions);
  const url='https://github.com/'+registration.repository+'/pull/'+number;
  const proof={provider:'github',source,id:url,url,binding,repository:registration.repository,targetRef:registration.ref,
    requiredChecks:registration.requiredChecks??[],requiredDeploymentWorkflows:registration.requiredDeploymentWorkflows??[],
    number:String(number),head,taskId:task.id,briefSha256,...(attempting?{attemptId:row.recoveryId}:{planningRunId:row.recoveryId}),actor};
  let observation;
  try{observation=await env.CODEX_RUNTIME.inspectPlanningGithubReview(binding,proof);}
  catch{return fail('GitHub review verification is unavailable. Retry after repository access returns.',503);}
  if(!accepted.includes(observation.state))return fail('GitHub could not verify the exact review, task link, brief fingerprint or check outcome.',409);
  const encoded=JSON.stringify({...proof,...observation});
  const [,result]=await env.DB.batch([
    env.DB.prepare(`INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json)
      SELECT t.id,?,'recovered_review_attached',?,? FROM native_tasks t
      WHERE t.id=? AND t.version=? AND ${eligible} AND ${condition} AND ${selected}=? AND EXISTS(
        SELECT 1 FROM repository_registrations WHERE binding=? AND version=?)
      AND NOT EXISTS(SELECT 1 FROM native_tasks other WHERE other.id<>t.id AND json_extract(other.recovered_review_json,'$.id')=?)`)
      .bind(proof.attemptId??null,actor,JSON.stringify({review:JSON.parse(encoded),previousBlocker:JSON.parse(task.scheduling_blocker_json??'null')}),
        task.id,input.version,row.recoveryId,binding,registration.version,url),
    env.DB.prepare(`UPDATE native_tasks SET recovered_review_json=?,review_checked_at=unixepoch(),
      scheduling_blocker_json=NULL,scheduling_wait=NULL,version=version+1,updated_at=unixepoch()
      WHERE id=? AND changes()=1`).bind(encoded,task.id),
  ]);
  return result.meta.changes?Response.json({id:task.id}):fail('The task, enrollment or review changed. Refresh before attaching.',409);
}

export async function refreshPlanningGithubReviews(env){
  const {results}=await env.DB.prepare(`SELECT id,recovered_review_json FROM native_tasks
    WHERE json_extract(recovered_review_json,'$.source') IN ('planning_operator','implementation_operator') AND json_extract(recovered_review_json,'$.state')!='deployed'
      AND archived_at IS NULL AND review_checked_at<=unixepoch()-60 ORDER BY review_checked_at,id LIMIT 5`).all();
  for(const row of results){
    const before=row.recovered_review_json,receipt=JSON.parse(before);
    const claimed=await env.DB.prepare('UPDATE native_tasks SET review_checked_at=unixepoch() WHERE id=? AND recovered_review_json=? AND review_checked_at<=unixepoch()-60')
      .bind(row.id,before).run();
    if(!claimed.meta.changes)continue;
    let next;
    try{next=await env.CODEX_RUNTIME.inspectPlanningGithubReview(receipt.binding,receipt);}
    catch{continue;}
    if(![...accepted,'closed','mismatch','checks_failed','deployment_failed'].includes(next.state))continue;
    const {state,checks,deployedRevision,...proof}=receipt;
    const after=JSON.stringify({...proof,...next});
    if(before===after)continue;
    await env.DB.batch([
      env.DB.prepare('UPDATE native_tasks SET recovered_review_json=?,version=version+1,updated_at=unixepoch() WHERE id=? AND recovered_review_json=?')
        .bind(after,row.id,before),
      env.DB.prepare("INSERT INTO native_task_history(task_id,kind,actor,evidence_json) SELECT ?,'recovered_review_observed','scheduler',? WHERE changes()=1")
        .bind(row.id,after),
    ]);
  }
}
