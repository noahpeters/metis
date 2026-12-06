import {loadRegistration} from './repository-registration.mjs';
import {pendingReworkSQL} from './native-task-board.mjs';
import {textDigest} from './recovered-cabinitron-review.mjs';

const fail=(message,status)=>Response.json({error:{message}},{status});
const latestPlan="(SELECT p.id FROM native_planning_runs p WHERE p.task_id=t.id ORDER BY p.rowid DESC LIMIT 1)";
const eligible=`t.phase='ready' AND t.archived_at IS NULL AND t.recovered_review_json IS NULL
  AND t.planning_run_id IS NULL AND t.planning_retry_at IS NULL AND t.execution_plan IS NULL
  AND json_extract(t.scheduling_blocker_json,'$.tag')='blocked: planning'
  AND NOT EXISTS(SELECT 1 FROM native_task_attempts a WHERE a.task_id=t.id) AND NOT ${pendingReworkSQL}
  AND EXISTS(SELECT 1 FROM standalone_tasks s WHERE s.id=${latestPlan} AND s.state IN ('failed','blocked','completed')
    AND (json_extract(s.result_json,'$.containerStopped')=1 OR json_extract(s.result_json,'$.runnerRetired')=1))
  AND NOT EXISTS(SELECT 1 FROM native_planning_runs p JOIN runtime_active_slices x ON x.attempt_id=p.id WHERE p.task_id=t.id)`;
const source='planning_operator';
const accepted=['in_review','awaiting_deployment','deployed'];

export async function attachPlanningGithubReview(env,task,input,actor){
  const number=input.review_number,head=input.review_head;
  if(!Number.isSafeInteger(number)||number<=0||number>9999999999||typeof head!=='string'||!/^[a-f0-9]{40}$/.test(head))
    return fail('Enter the pull request number and its full reviewed commit.',400);
  const existing=JSON.parse(task.recovered_review_json??'null');
  if(existing?.source===source&&existing.number===String(number)&&existing.head===head)return Response.json({id:task.id});
  const row=await env.DB.prepare(`SELECT ${latestPlan} AS planningRunId FROM native_tasks t WHERE t.id=? AND t.version=? AND ${eligible}`)
    .bind(task.id,input.version).first();
  if(!row)return fail('Recovery requires a stopped planning pass, its current blocker and no implementation attempts.',409);
  const binding=JSON.parse(task.data_json).repositoryBinding;
  const registration=binding&&await loadRegistration(env.DB,binding);
  if(!registration||binding==='cabinitron')return fail('This action requires an enrolled GitHub repository.',409);
  const briefSha256=await textDigest(task.instructions);
  const url='https://github.com/'+registration.repository+'/pull/'+number;
  const proof={provider:'github',source,id:url,url,binding,repository:registration.repository,targetRef:registration.ref,
    requiredChecks:registration.requiredChecks??[],requiredDeploymentWorkflows:registration.requiredDeploymentWorkflows??[],
    number:String(number),head,taskId:task.id,briefSha256,planningRunId:row.planningRunId,actor};
  let observation;
  try{observation=await env.CODEX_RUNTIME.inspectPlanningGithubReview(binding,proof);}
  catch{return fail('GitHub review verification is unavailable. Retry after repository access returns.',503);}
  if(!accepted.includes(observation.state))return fail('GitHub could not verify the exact review, task link, brief fingerprint or check outcome.',409);
  const encoded=JSON.stringify({...proof,...observation});
  const [result]=await env.DB.batch([
    env.DB.prepare(`UPDATE OR IGNORE native_tasks AS t SET recovered_review_json=?,review_checked_at=unixepoch(),
      scheduling_blocker_json=NULL,scheduling_wait=NULL,version=version+1,updated_at=unixepoch()
      WHERE id=? AND version=? AND ${eligible} AND ${latestPlan}=? AND EXISTS(
        SELECT 1 FROM repository_registrations WHERE binding=? AND version=?)`)
      .bind(encoded,task.id,input.version,row.planningRunId,binding,registration.version),
    env.DB.prepare("INSERT INTO native_task_history(task_id,kind,actor,evidence_json) SELECT ?,'recovered_review_attached',?,? WHERE changes()=1")
      .bind(task.id,actor,JSON.stringify({review:JSON.parse(encoded),previousBlocker:JSON.parse(task.scheduling_blocker_json)})),
  ]);
  return result.meta.changes?Response.json({id:task.id}):fail('The task, enrollment or review changed. Refresh before attaching.',409);
}

export async function refreshPlanningGithubReviews(env){
  const {results}=await env.DB.prepare(`SELECT id,recovered_review_json FROM native_tasks
    WHERE json_extract(recovered_review_json,'$.source')=? AND json_extract(recovered_review_json,'$.state')!='deployed'
      AND archived_at IS NULL AND review_checked_at<=unixepoch()-60 ORDER BY review_checked_at,id LIMIT 5`).bind(source).all();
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
