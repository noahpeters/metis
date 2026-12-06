import {startExecutionWorkflow} from './workflow-dispatch.mjs';
import {attachPlanningGithubReview} from './planning-github-review.mjs';
import {readIntakePlan} from './intake-plan.mjs';
import {planningRequired,planGate,requestManualPlanning} from './native-planning.mjs';
import {attachRecoveredReview,textDigest} from './recovered-cabinitron-review.mjs';
import {pendingReworkSQL,reworkReplay,enqueueRework,dispatchRework} from './native-rework.mjs';
import {observeCredentials} from './credential-observation.mjs';
import {priorityFilter,matchingQueueSQL,movePriority} from './native-task-priority.mjs';

import {taskNotes,recoveryBudgetNote} from './task-notes.mjs';
import {codexCapacity,codexCapacityAvailableSQL,FORCE_RUNNER_LIMIT,forceCapacityAvailableSQL,pendingForceSQL} from './codex-capacity.mjs';
import { latestAttemptSQL as latestSQL, repositoryBindingSQL as bindingSQL, taskBoard, taskStateSQL, dependenciesCompleteSQL, dependencySatisfiedSQL, eligibilitySQL, legacyUiEvidenceDetail, legacyUiEvidenceSQL, reviewAttentionDetail } from './native-task-board.mjs';
import { emailAllowed } from './ui/auth.mjs';
import { executeStandaloneCodex } from './standalone-codex.mjs';
import {recoveryDelay,recoveryPolicy,planNativeRpcRecovery} from './native-recovery.mjs';
import {uiEvidenceRequired} from './repository-adapters/ui-evidence.mjs';
import {safeExecutionProgress} from './repository-adapters/progress.mjs';
import {recoveryCandidateSQL,executionRecovery} from './execution-recovery.mjs';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const json = (body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json','cache-control':'no-store'}});
const fail = (message,status=400)=>json({error:{message}},status);
const attemptsSQL = `SELECT a.*,(${recoveryCandidateSQL}) AS recovery_candidate_json,
  json_object('invalidRecord',r.value IS NOT NULL AND NOT json_valid(r.value),
    'sourcePresent',CASE WHEN json_valid(r.value) THEN json_type(r.value,'$.changeSet')='object' OR json_type(r.value,'$.previousCheckpoint')='object' ELSE 0 END,
    'checkpointConflict',s.error IN ('Cloud runtime: repository_checkpoint_conflict','Cloud runtime: repository_checkpoint_merge_conflict')) AS recovery_evidence_json,s.state,s.error,CASE WHEN a.force_immediate=0 THEN s.created_at END AS queued_at,s.execution_started_at,s.updated_at,s.result_json,p.value AS progress_json,CASE WHEN json_extract(s.result_json,'$.repository.publication.reason')='${uiEvidenceRequired}'
  AND json_extract(s.result_json,'$.repository.publication.detail') IS NULL THEN
    ${legacyUiEvidenceSQL}
  END AS evidence_record_json,p.updated_at AS progress_updated_at,
  CASE WHEN json_valid(r.value) THEN json_object('state',json_extract(r.value,'$.state'),
    'executionSlice',json_extract(r.value,'$.slice'),'updatedAt',r.updated_at) END AS execution_record_json,
  CASE WHEN json_valid(c.value) THEN json_object('status',json_extract(c.value,'$.status'),
    'executionSlice',json_extract(c.value,'$.executionSlice'),'startedAtMs',json_extract(c.value,'$.startedAtMs'),
    'endedAtMs',json_extract(c.value,'$.endedAtMs')) END AS checkpoint_json,
  (SELECT j.state FROM repository_publication_jobs j WHERE j.attempt_id=a.id ORDER BY j.created_at DESC,j.rowid DESC LIMIT 1) AS publication_job_state,(SELECT j.retry_at FROM repository_publication_jobs j WHERE j.attempt_id=a.id AND j.state IN ('queued','running')) AS publication_retry_at FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id LEFT JOIN repository_records p ON p.key='progress:'||a.id
  LEFT JOIN repository_records r ON r.key='execution:'||a.id
  LEFT JOIN repository_records c ON c.key=(SELECT key FROM repository_records
    WHERE key>='checkpoint:'||a.id||':' AND key<'checkpoint:'||a.id||';'
    ORDER BY updated_at DESC,CAST(substr(key,length('checkpoint:00000000-0000-0000-0000-000000000000:')+1) AS INTEGER) DESC LIMIT 1)`;
const tasksSQL = `SELECT t.*,s.state AS execution_state,s.error,json_object('containerStopped',json_extract(s.result_json,'$.containerStopped'),'runnerRetired',json_extract(s.result_json,'$.runnerRetired'),'blockers',json_extract(s.result_json,'$.blockers'),'credentialCheckin',json_extract(s.result_json,'$.credentialCheckin')) AS blocker_evidence_json,s.id AS attempt_id,${taskStateSQL} AS effective_state,${eligibilitySQL} AS waiting_reason FROM native_tasks t LEFT JOIN standalone_tasks s ON s.id=${latestSQL}`;
const bindingPattern = /^[a-z][a-z0-9_-]{0,63}$/;
const taskLimit = 200;

function taskView(row) {
  const {data_json,recovered_review_json,mutation_token,effective_state,blocker_evidence_json,...task}=row;
  const tag=['blocked','failed'].includes(effective_state)?(JSON.parse(task.scheduling_blocker_json??'null')?.tag??'blocked: implementing'):null;
  return {...task,tags:tag?[tag]:[],recovered_review:recovered_review_json?JSON.parse(recovered_review_json):null,archived:task.archived_at!==null,data:JSON.parse(data_json),state:effective_state,blocker:task.scheduling_blocker_json?JSON.parse(task.scheduling_blocker_json):['blocked','failed'].includes(effective_state)?{reason:task.error,attempt_id:task.attempt_id,evidence:JSON.parse(blocker_evidence_json),required_intervention:'Inspect evidence, resolve the condition, then Unblock. Runner retirement is required before dispatch.'}:null};
}
function attemptView(row) {
  const {result_json,progress_json,progress_updated_at,evidence_record_json,repository_authority_json,execution_record_json,checkpoint_json,recovery_candidate_json,recovery_evidence_json,...attempt}=row;
  const result=result_json?JSON.parse(result_json):null;
  const publication=result?.repository?.publication;
  if(publication?.reason===uiEvidenceRequired&&!publication.detail)publication.detail=legacyUiEvidenceDetail(row.id,evidence_record_json?JSON.parse(evidence_record_json):null);
  if(publication?.observation&&!publication.detail)publication.detail=reviewAttentionDetail(publication.observation,row.id);
  let progress=null;try{progress=safeExecutionProgress(JSON.parse(progress_json));}catch{}
  const observed_progress=progress?{...progress,updated_at:progress_updated_at,running:row.state==='running'}:null;
  const execution_record=execution_record_json?JSON.parse(execution_record_json):null;
  const checkpoint=checkpoint_json?JSON.parse(checkpoint_json):null;
  const recovery=executionRecovery({state:row.state,result,observed_progress,execution_record,checkpoint,
    evidence:JSON.parse(recovery_evidence_json),candidate:recovery_candidate_json?JSON.parse(recovery_candidate_json):null});
  return {...attempt,result,observed_progress,recovery,execution_record,checkpoint,
    thread_id:result?.threadId??observed_progress?.threadId??null,url:`/tasks/${row.task_id}/attempts/${row.id}`};
}
export async function nativeTasksForIdentity(email,method,path,body,env,repositoryBinding=null,{initialPhase='draft',includeCreationState=false,query=null,archival='unarchived',search='',status='',limit=taskLimit,offset=0,continuation=false}={}) {
  if (!emailAllowed(email)) return fail('A verified from-trees.com identity is required',403);
  email=email.trim().toLowerCase();
  const parts=path.split('/').filter(Boolean);
  if (parts[0]!=='api'||parts[1]!=='tasks'||parts.length>4) return fail('Not found',404);
  let id=parts[2];
  const action=parts[3];
  if (method === 'GET' && id === 'board' && !action) return json(await taskBoard(env.DB, taskLimit, env));
  if(method==='GET'&&id&&/^[1-9][0-9]*$/.test(id)&&Number.isSafeInteger(Number(id))) {
    const found=await env.DB.prepare('SELECT id FROM native_tasks WHERE number=?').bind(Number(id)).first();
    if(!found)return fail('Task not found',404);
    id=found.id;
  }
  if(id&&!uuid.test(id)) return fail('Invalid task ID',400);
  if(action==='notes')return taskNotes(email,method,id,body,env);
  if(method==='GET'&&!action) {
    if(!id) {
      let filter;
      try{filter=priorityFilter({repositoryBinding,query,archival,search,status});}catch(error){return fail(error.message);}
      if(!Number.isSafeInteger(limit)||limit<1||limit>taskLimit||!Number.isSafeInteger(offset)||offset<0)return fail('Invalid pagination');
      const [rows,bindings,order,count]=await env.DB.batch([
        env.DB.prepare(`SELECT tasks.*,q.previous_id,q.next_id FROM (${tasksSQL}) tasks JOIN (${matchingQueueSQL(filter)}) q ON q.id=tasks.id ORDER BY tasks.priority_rank LIMIT ? OFFSET ?`).bind(...filter.args,limit,offset),
        env.DB.prepare(`SELECT DISTINCT ${bindingSQL} AS binding FROM native_tasks t WHERE ${bindingSQL} IS NOT NULL ORDER BY binding`),
        env.DB.prepare('SELECT version FROM native_task_order WHERE id=1'),
        env.DB.prepare(`SELECT count(*) AS total FROM (${matchingQueueSQL(filter)})`).bind(...filter.args)
      ]);
      return json({tasks:rows.results.map(taskView),limit,offset,total:count.results[0].total,order_version:order.results[0].version,bindings:bindings.results.map(row=>row.binding).filter(binding=>bindingPattern.test(binding))});
    }
    const row=await env.DB.prepare(tasksSQL+' WHERE t.id=?').bind(id).first();
    if(!row)return fail('Task not found',404);
    row.intake_required=planningRequired(env);
    const dependencies=await env.DB.prepare(`SELECT t.id,t.number,t.title,t.archived_at,t.archived_by,COALESCE(${dependencySatisfiedSQL},0) AS satisfied,
      (SELECT p.review_id FROM native_child_diff_parents p WHERE p.task_id=d.task_id AND p.dependency_id=t.id) AS parent_review_id,${taskStateSQL} AS state FROM native_task_dependencies d JOIN native_tasks t ON t.id=d.dependency_id LEFT JOIN standalone_tasks s ON s.id=${latestSQL} WHERE d.task_id=? ORDER BY t.title`).bind(id).all();
    const attempts=await env.DB.prepare(attemptsSQL+' WHERE a.task_id=? ORDER BY a.created_at DESC,a.rowid DESC').bind(id).all();
    if(!attempts.results.length&&JSON.parse(row.scheduling_blocker_json??'null')?.tag==='blocked: planning'){
      row.brief_sha256=await textDigest(row.instructions);
    }
    const history=await env.DB.prepare('SELECT * FROM native_task_history WHERE task_id=? ORDER BY sequence').bind(id).all();
    const events=await env.DB.prepare('SELECT e.* FROM standalone_task_events e JOIN native_task_attempts a ON a.id=e.task_id WHERE a.task_id=? ORDER BY e.sequence').bind(id).all();
    const rework=await env.DB.prepare('SELECT * FROM native_rework_requests WHERE task_id=? ORDER BY created_at DESC,rowid DESC').bind(id).all();
    return json({rework_requests:rework.results,task:taskView(row),dependencies:dependencies.results,attempts:await Promise.all(attempts.results.map(async row=>({...attemptView(row),credential_observation:await observeCredentials(env,row)}))),events:events.results,history:history.results,notes:{url:'/api/tasks/'+id+'/notes'}});
  }
  if(method!=='POST'||!body||typeof body!=='object'||Array.isArray(body))return fail('Invalid request');
  if(action==='move'&&id) {
    try {
      const changed=await movePriority(env.DB,id,body);
      return changed?json({id}):fail('Queue changed or matching neighbor changed; refresh before moving',409);
    }catch(error){return fail(error.message);}
  }
  if(!id||action==='edit') {
    if(!uuid.test(body.id??id??'')) return fail('A UUID is required');
    const title=typeof body.title==='string'?body.title.trim():'';
    if(!title||title.length>200||typeof body.instructions!=='string'||!body.instructions.trim()||body.instructions.length>10000)return fail('Title and instructions are required (200 / 10000 characters maximum)');
    if(!body.data||typeof body.data!=='object'||Array.isArray(body.data))return fail('Task data must be a JSON object');
    const data=JSON.stringify(body.data);
    if(new TextEncoder().encode(data).length>16000)return fail('Task data exceeds 16 KB');
    if(!id) {
      if(!['draft','ready'].includes(initialPhase))return fail('Invalid initial task phase');
      await env.DB.prepare('INSERT OR IGNORE INTO native_tasks(id,title,instructions,data_json,created_by,phase) VALUES (?,?,?,?,?,?)').bind(body.id,title,body.instructions,data,email,initialPhase).run();
      const existing=await env.DB.prepare('SELECT * FROM native_tasks WHERE id=?').bind(body.id).first();
      if(existing.title!==title||existing.instructions!==body.instructions||existing.data_json!==data||existing.created_by!==email)return fail('Task ID already exists with different content',409);
      return json({id:body.id,number:existing.number,...(includeCreationState&&{phase:existing.phase,version:existing.version})},201);
    }
    const changed=await env.DB.prepare("UPDATE native_tasks SET title=?,instructions=?,data_json=?,version=version+1,updated_at=unixepoch() WHERE id=? AND version=? AND phase='draft' AND archived_at IS NULL").bind(title,body.instructions,data,id,body.version??0).run();
    return changed.meta.changes?json({id}):fail('Task changed or is no longer a draft',409);
  }
  const task=await env.DB.prepare('SELECT * FROM native_tasks WHERE id=?').bind(id).first();
  if(!task)return fail('Task not found',404);
  if(action==='archive'||action==='restore') {
    if(!Number.isInteger(body.version))return fail('A task version is required');
    if(!uuid.test(body.request_id??''))return fail('A request UUID is required');
    const kind=action==='archive'?'archived':'restored';
    const previous=await env.DB.prepare("SELECT actor,kind FROM native_task_history WHERE task_id=? AND json_extract(evidence_json,'$.request_id')=? AND kind IN ('archived','restored')").bind(id,body.request_id).first();
    if(previous)return previous.actor===email&&previous.kind===kind?json({id}):fail('Archival request conflict',409);
    const result=await env.DB.batch([
      env.DB.prepare(`UPDATE native_tasks AS t SET archived_at=${action==='archive'?'unixepoch()':'NULL'},archived_by=${action==='archive'?'?':'NULL'},
        mutation_token=?,version=version+1,updated_at=unixepoch()
        WHERE t.id=? AND t.version=? AND t.archived_at IS ${action==='restore'?'NOT ':''}NULL
        ${action==='archive'?`AND NOT EXISTS (SELECT 1 FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id WHERE a.task_id=t.id AND
          (s.state IN ('queued','running') OR (s.state IN ('blocked','failed') AND COALESCE(json_extract(s.result_json,'$.containerStopped'),0)<>1 AND COALESCE(json_extract(s.result_json,'$.runnerRetired'),0)<>1)))
        AND t.planning_run_id IS NULL AND NOT ${pendingReworkSQL}
        AND NOT EXISTS (SELECT 1 FROM repository_publication_jobs j JOIN native_task_attempts a ON a.id=j.attempt_id WHERE a.task_id=t.id AND j.state IN ('queued','running'))`:''}`)
        .bind(...(action==='archive'?[email]:[]),body.request_id,id,body.version),
      env.DB.prepare(`INSERT INTO native_task_history(task_id,kind,actor,evidence_json)
        SELECT id,?,?,json_object('request_id',?,'previous_version',?) FROM native_tasks WHERE id=? AND mutation_token=? AND changes()=1`)
        .bind(kind,email,body.request_id,body.version,id,body.request_id)
    ]);
    if(result[0].meta.changes)return json({id});
    const replay=await env.DB.prepare("SELECT actor,kind FROM native_task_history WHERE task_id=? AND json_extract(evidence_json,'$.request_id')=? AND kind IN ('archived','restored')").bind(id,body.request_id).first();
    return replay?.actor===email&&replay.kind===kind?json({id}):fail('Task changed, archival state differs, or background work is active. Refresh; wait for execution/publication and confirmed runner retirement before archiving.',409);
  }
  if(action==='revise-held') {
    const {instructions,version,request_id:requestId,plan}=body;
    if(!Number.isInteger(version)||!uuid.test(requestId??'')||
      typeof instructions!=='string'||!instructions.trim()||instructions.length>10000)
      return fail('Enter revised instructions, a task version and a request UUID.');
    const reviewed=plan===undefined?null:readIntakePlan(plan);
    if(plan!==undefined&&reviewed?.decision!=='ready')return fail('Enter a reviewed outcome, steps and acceptance checks.');
    const prior=()=>env.DB.prepare("SELECT actor FROM native_task_history WHERE task_id=? AND kind='held_brief_revised' AND json_extract(evidence_json,'$.request_id')=?").bind(id,requestId).first();
    const replay=await prior();
    if(replay)return replay.actor===email?json({id}):fail('Brief revision request conflict',409);
    const [,changed]=await env.DB.batch([
      env.DB.prepare(`INSERT INTO native_task_history(task_id,kind,actor,evidence_json)
        SELECT t.id,'held_brief_revised',?,json_object('request_id',?,'previous_version',t.version,'plan_replaced',?)
        FROM native_tasks t WHERE t.id=? AND t.version=? AND t.archived_at IS NOT NULL AND t.phase='ready'
        AND (t.execution_plan IS NOT NULL OR (?=1 AND EXISTS (SELECT 1 FROM native_task_history h WHERE h.task_id=t.id AND h.kind='held_brief_revised')))
        AND t.recovered_review_json IS NULL AND t.planning_run_id IS NULL
        AND NOT ${pendingReworkSQL}
        AND NOT EXISTS (SELECT 1 FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id
          WHERE a.task_id=t.id AND (s.state IN ('queued','running','completed') OR
            (s.state IN ('blocked','failed') AND COALESCE(json_extract(s.result_json,'$.containerStopped'),0)<>1
              AND COALESCE(json_extract(s.result_json,'$.runnerRetired'),0)<>1)))`)
        .bind(email,requestId,Number(!!reviewed),id,version,Number(!!reviewed)),
      env.DB.prepare(`UPDATE native_tasks SET instructions=?,execution_plan=?,reference_plan_id=NULL,planning_failures=0,
        planning_failure_since=NULL,planning_retry_at=NULL,scheduling_wait=NULL,scheduling_retry_at=NULL,
        scheduling_failure_since=NULL,scheduling_failures=0,version=version+1,updated_at=unixepoch()
        WHERE id=? AND changes()=1`).bind(instructions,reviewed?.text??null,id),
      ...(reviewed?[env.DB.prepare(`INSERT INTO native_task_notes(task_id,author_id,author_type,request_id,body)
        SELECT ?,?,'human',?,? WHERE changes()=1`).bind(id,email,requestId,reviewed.text)]:[]),
    ]);
    if(changed.meta.changes||(await prior())?.actor===email)return json({id});
    return fail('Revision requires a held task and no live or completed implementation.',409);
  }
  if(task.archived_at!==null&&action!=='observe'&&!(action==='attach-review'&&body.restore_with_review===true))return fail('Task is archived; restore it before changing or executing it. Restoring Ready tasks permits automatic dispatch.',409);
  if(action==='attach-review')return attachRecoveredReview(env,task,body,email);
  if(action==='attach-github-review')return attachPlanningGithubReview(env,task,body,email);
  if(task.recovered_review_json&&['unblock','start','force-run','rework'].includes(action))return fail('This task is tracking a recovered review.',409);
  if(action==='unblock') {
    // Legacy callers may omit version; the snapshot is still checked atomically.
    const version=body.version??task.version;
    if(!Number.isInteger(version))return fail('A task version is required');
    if(body.request_id&&!uuid.test(body.request_id))return fail('Invalid request ID');
    const instructions=body.instructions;
    if(instructions!==undefined&&(typeof instructions!=='string'||!instructions.trim()||instructions.length>10000))
      return fail('Retry instructions must be 1 to 10000 characters.');
    const token=body.request_id??`unblock:${id}:${version}`;
    const previous=await env.DB.prepare("SELECT actor,evidence_json FROM native_task_history WHERE task_id=? AND kind='unblocked' AND json_extract(evidence_json,'$.request_id')=?").bind(id,token).first();
    if(previous)return previous.actor===email?json({id,state:'ready'}):fail('Unblock request conflict',409);
    const result=await env.DB.batch([
      env.DB.prepare(`UPDATE native_tasks AS t SET phase='ready',instructions=COALESCE(?,instructions),scheduling_blocker_json=NULL,
        execution_plan=NULL,planning_run_id=NULL,planning_failures=0,planning_failure_since=NULL,planning_retry_at=NULL,
        scheduling_wait=NULL,scheduling_retry_at=NULL,scheduling_failure_since=NULL,scheduling_failures=0,
        mutation_token=?,manual_unblocked_attempt_id=${latestSQL},manual_unblocked_by=?,manual_unblocked_at=unixepoch(),
        version=version+1,updated_at=unixepoch() WHERE t.id=? AND t.version=? AND t.archived_at IS NULL AND (t.scheduling_blocker_json IS NOT NULL OR EXISTS (SELECT 1 FROM standalone_tasks s WHERE s.id=${latestSQL} AND s.state IN ('blocked','failed') AND s.id IS NOT t.manual_unblocked_attempt_id AND NOT EXISTS (SELECT 1 FROM native_task_attempts a WHERE a.id=s.id AND a.retry_at IS NOT NULL)))`)
        .bind(instructions??null,token,email,id,version),
      env.DB.prepare(`INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json)
        SELECT id,manual_unblocked_attempt_id,'unblocked',?,json_object('request_id',?,'previous_version',?,'instructions_revised',?)
        FROM native_tasks WHERE id=? AND mutation_token=? AND changes()=1`).bind(email,token,version,Number(instructions!==undefined),id,token),
      env.DB.prepare(`UPDATE native_rework_requests SET execution_instructions=? WHERE task_id=? AND state='queued' AND ? IS NOT NULL AND changes()=1`).bind(instructions??null,id,instructions??null)
    ]);
    if(result[0].meta.changes)return json({id,state:'ready'});
    const replay=await env.DB.prepare("SELECT actor FROM native_task_history WHERE task_id=? AND kind='unblocked' AND json_extract(evidence_json,'$.request_id')=?").bind(id,token).first();
    return replay?.actor===email?json({id,state:'ready'}):fail('Task changed or is not blocked',409);
  }

  if(action==='rework') {
    const replay=await reworkReplay(env,id,body,email);
    if(replay)return replay;
  }
  let force=action==='force-run';
  if(force&&body.confirmed!==true)return fail('Confirm Force Immediate Run before starting execution.');
  if(['start','force-run'].includes(action)&&uuid.test(body.attempt_id??'')) {
    const existing=await env.DB.prepare('SELECT task_id FROM native_task_attempts WHERE id=?').bind(body.attempt_id).first();
    if(existing)return existing.task_id===id?executionAdmission(env,id,body.attempt_id):fail('Attempt ID conflict',409);
  }
  if(['start','force-run'].includes(action)&&uuid.test(body.attempt_id??'')) {
    const manual=await env.DB.prepare('SELECT * FROM native_manual_starts WHERE id=?').bind(body.attempt_id).first();
    if(manual&&!continuation)return manual.task_id===id&&manual.requested_by===email&&manual.force_immediate===Number(force)
      ?executionAdmission(env,id,manual.attempt_id,manual):fail('Start request ID conflict',409);
  }
  if(!Number.isInteger(body.version)||body.version!==task.version)return fail('Task changed; refresh before acting',409);
  if(action==='dependencies') {
    if(!Array.isArray(body.dependencies)||body.dependencies.length>40||body.dependencies.some(d=>!uuid.test(d)||d===id)||new Set(body.dependencies).size!==body.dependencies.length)return fail('Supply up to 40 distinct dependency IDs, excluding this task');
    // Validate and mutate in one D1 transaction. The recursive CTE terminates
    // even on corrupt input; a concurrent edge edit cannot introduce a cycle.
    const deps=body.dependencies;
    const eligible=`EXISTS (SELECT 1 FROM native_tasks WHERE id=? AND version=? AND phase='draft')`;
    const valid=deps.length?` AND (SELECT count(*) FROM native_tasks WHERE id IN (${deps.map(()=>'?')}))=${deps.length} AND NOT EXISTS (WITH RECURSIVE ancestors(id) AS (SELECT dependency_id FROM native_task_dependencies WHERE task_id IN (${deps.map(()=>'?')}) UNION SELECT d.dependency_id FROM native_task_dependencies d JOIN ancestors a ON d.task_id=a.id) SELECT 1 FROM ancestors WHERE id=?)`:'';
    const conditions=[id,body.version,...deps,...deps,...(deps.length?[id]:[])];
    const mutation=crypto.randomUUID();
    const result=await env.DB.batch([
      env.DB.prepare(`UPDATE native_tasks SET mutation_token=?,version=version+1,updated_at=unixepoch() WHERE id=? AND ${eligible}${valid}`).bind(mutation,id,...conditions),
      env.DB.prepare(`DELETE FROM native_task_dependencies WHERE task_id=? AND EXISTS (SELECT 1 FROM native_tasks WHERE id=? AND mutation_token=? AND phase='draft')`).bind(id,id,mutation),
      ...deps.map(d=>env.DB.prepare(`INSERT INTO native_task_dependencies(task_id,dependency_id) SELECT ?,? WHERE EXISTS (SELECT 1 FROM native_tasks WHERE id=? AND mutation_token=? AND phase='draft')`).bind(id,d,id,mutation))
    ]);
    return result[0].meta.changes?json({id}):fail('Draft changed, missing dependency, or dependency cycle',409);
  }
  if(action==='ready'||action==='cancel') {
    const result=await env.DB.prepare(`UPDATE native_tasks SET phase=?,version=version+1,updated_at=unixepoch() WHERE id=? AND version=? AND phase IN ('draft','ready') AND NOT EXISTS (SELECT 1 FROM native_task_attempts WHERE task_id=?)`).bind(action==='ready'?'ready':'cancelled',id,body.version,id).run();
    return result.meta.changes?json({id}):fail('Only unexecuted tasks can change readiness',409);
  }
  if(['publish','observe','recover-evidence','reconcile-review'].includes(action)) {
    const {attempt_id:attemptId,publication_id:publicationId,review_number:reviewNumber}=body;
    if(!uuid.test(attemptId??'')||!uuid.test(publicationId??''))return fail('Attempt and publication UUIDs are required');
    const reconcile=action==='reconcile-review';
    const observe=action==='observe';
    const mode=reconcile?'reconcile':observe?'observe':'publish';
    if(reconcile&&(!Number.isSafeInteger(reviewNumber)||reviewNumber<1))return fail('A GitHub pull request number is required');
    const previous=await env.DB.prepare(`SELECT j.attempt_id,j.mode,
      (SELECT json_extract(evidence_json,'$.review_number') FROM native_task_history
        WHERE attempt_id=j.attempt_id AND kind='review_reconciliation_requested' AND json_extract(evidence_json,'$.publication_id')=j.id) AS review_number
      FROM repository_publication_jobs j WHERE j.id=?`).bind(publicationId).first();
    if(previous)return previous.attempt_id===attemptId&&previous.mode===mode&&(!reconcile||previous.review_number===reviewNumber)
      && await env.DB.prepare('SELECT 1 FROM native_task_attempts WHERE id=? AND task_id=?').bind(attemptId,id).first()
      ?json({id,publication_id:publicationId},202):fail('Publication request conflict',409);
    if(body.version!==undefined&&body.version!==task.version)return fail('Task changed',409);
    const run=await env.DB.prepare(`SELECT s.result_json,json_extract(r.value,'$.intent.snapshot.source.adapter') AS adapter
      FROM native_tasks t JOIN standalone_tasks s ON s.id=${latestSQL}
      LEFT JOIN repository_records r ON r.key='execution:'||s.id
      WHERE s.id=? AND t.id=? AND s.state='completed' AND json_extract(s.result_json,'$.containerStopped')=1`).bind(attemptId,id).first();
    const publication=run?JSON.parse(run.result_json)?.repository?.publication:null;
    if(!publication||(observe?publication.state!=='published':!['blocked','recovering'].includes(publication.state)||publication.retryable===false))
      return fail('No eligible repository publication for this action',409);
    if(action==='recover-evidence'&&publication.reason!==uiEvidenceRequired)return fail('No missing UI review evidence to recover',409);
    if(reconcile&&(run.adapter!=='github'||publication.state!=='blocked'))return fail('Reconciliation requires a saved GitHub change and blocked publication',409);
    const insert=env.DB.prepare(`INSERT OR IGNORE INTO repository_publication_jobs(id,attempt_id,mode)
      SELECT ?,?,? FROM native_tasks t JOIN standalone_tasks s ON s.id=${latestSQL}
      WHERE t.id=? AND t.version=? AND s.id=? AND s.state='completed' AND s.result_json=? ${observe?'':'AND t.archived_at IS NULL'}`)
      .bind(publicationId,attemptId,mode,id,task.version,attemptId,run.result_json);
    const [inserted]=await env.DB.batch([insert,...(reconcile?[
      env.DB.prepare(`INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json)
        SELECT ?,?,'review_reconciliation_requested',?,json_object('publication_id',?,'review_number',?) WHERE changes()=1`)
        .bind(id,attemptId,email,publicationId,reviewNumber),
    ]:[])]);
    if(!inserted.meta.changes){
      const replay=await env.DB.prepare(`SELECT 1 FROM repository_publication_jobs j WHERE j.id=? AND j.attempt_id=? AND j.mode=?
        AND (? IS NULL OR EXISTS (SELECT 1 FROM native_task_history h WHERE h.attempt_id=j.attempt_id AND h.kind='review_reconciliation_requested'
          AND json_extract(h.evidence_json,'$.publication_id')=j.id AND json_extract(h.evidence_json,'$.review_number')=?))`).bind(publicationId,attemptId,mode,reviewNumber??null,reviewNumber??null).first();
      return replay?json({id,publication_id:publicationId},202):fail('Publication is already queued or running, or the task changed',409);
    }
    await env.DISPATCH_QUEUE.send({type:'native_repository_publish',taskId:publicationId}).catch(()=>{});
    return json({id,publication_id:publicationId},202);
  }
  if(action==='rework') {
    const accepted=await enqueueRework(env,task,body,email);
    if(!accepted.ok)return accepted;
    await reconcileNativeTasks(env).catch(()=>{});
    return await reworkReplay(env,id,body,email)??accepted;
  }
  if(action==='start'||force) {
    const prior=await env.DB.prepare('SELECT a.id,a.force_immediate,a.retry_at,a.recovery_started_at,a.retry_count,a.rework_reason,a.rework_target_json,s.instructions FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id WHERE a.task_id=? ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1').bind(id).first();
    const directRetry=prior?.force_immediate===1&&prior.retry_at!=null&&prior.retry_at<=Math.floor(Date.now()/1000)&&prior.id!==task.manual_unblocked_attempt_id;
    force=force||directRetry;
    if(force&&!env.REPOSITORY_EXECUTION)return fail('Direct execution is unavailable',503);
    if(prior?.rework_reason){
      const revised=task.manual_unblocked_attempt_id===prior.id&&await env.DB.prepare(`SELECT 1 FROM native_task_history
        WHERE task_id=? AND attempt_id=? AND kind='unblocked' AND json_extract(evidence_json,'$.request_id')=?
          AND json_extract(evidence_json,'$.instructions_revised')=1`).bind(id,prior.id,task.mutation_token).first();
      body.instructions=revised?task.instructions:prior.instructions;
    }
    const data=JSON.parse(task.data_json);
    let repositoryAuthority=null;
    if(data.repositoryBinding){
      if(typeof data.repositoryBinding!=='string'||!/^[a-z][a-z0-9_-]{0,63}$/.test(data.repositoryBinding))return fail('Invalid repository binding');
      try{const capability=await env.CODEX_RUNTIME?.repositoryCapabilities(data.repositoryBinding);if(!capability?.configured)return fail('Repository binding is not configured',503);repositoryAuthority=capability.repositoryAuthority??null;}catch{return fail('Repository runtime capabilities unavailable',503);}
    }
    if(env.STANDALONE_CODEX_ENABLED!=='true'||!env.CODEX_RUNTIME)return fail('Cloud Codex runtime is unavailable',503);
    if(!uuid.test(body.attempt_id??''))return fail('An attempt UUID is required');
    const existing=await env.DB.prepare('SELECT task_id FROM native_task_attempts WHERE id=?').bind(body.attempt_id).first();
    if(existing)return existing.task_id===id?executionAdmission(env,id,body.attempt_id):fail('Attempt ID conflict',409);
    if(await env.DB.prepare('SELECT id FROM standalone_tasks WHERE id=?').bind(body.attempt_id).first())return fail('Attempt ID conflict',409);
    if(planningRequired(env)&&!task.execution_plan){
      const accepted=await requestManualPlanning(env,task,body.attempt_id,email,force);
      if(accepted){
        await continueManualStarts(env,id);
        const manual=await env.DB.prepare('SELECT * FROM native_manual_starts WHERE id=?').bind(body.attempt_id).first();
        return executionAdmission(env,id,manual.attempt_id,manual);
      }
      return executionAdmission(env,id,null,null,409,force);
    }
    if((force||continuation)&&await env.DB.prepare("SELECT 1 FROM native_rework_requests WHERE task_id=? AND state='queued'").bind(id).first()){
      const dispatched=await dispatchRework(env,task,{id:body.attempt_id,email,force});
      if(dispatched?.blocker||dispatched?.wait)return fail(dispatched.blocker??dispatched.wait,409);
      if(!dispatched)return executionAdmission(env,id,null,null,409,force);
      if(force)await launchForcedAttempt(env,dispatched.attempt_id);
      else await sendNativeAttempt(env,dispatched.attempt_id);
      return executionAdmission(env,id,dispatched.attempt_id);
    }
    const limit=force?FORCE_RUNNER_LIMIT:codexCapacity(env);
    const capacity=force?forceCapacityAvailableSQL:codexCapacityAvailableSQL;
    const eligiblePrior=force&&!directRetry?`prior.id=t.manual_unblocked_attempt_id AND
      (json_extract(prior.result_json,'$.containerStopped')=1 OR json_extract(prior.result_json,'$.runnerRetired')=1)`
      : `(prior.id=t.manual_unblocked_attempt_id OR EXISTS (SELECT 1 FROM native_task_attempts a WHERE a.id=prior.id AND a.retry_at<=unixepoch())) AND (json_extract(prior.result_json,'$.containerStopped')=1 OR json_extract(prior.result_json,'$.runnerRetired')=1)`;
    const credentialsExpired=`MAX(
      COALESCE(json_extract(prior.result_json,'$.credentialRecovery.leaseExpiresAtMs'),0),
      COALESCE(json_extract(prior.result_json,'$.credentialRecovery.capabilityExpiresAtMs'),0)
    )<unixepoch()*1000`;
    const state=force?'running':'queued';
    const result=await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO standalone_tasks(id,instructions,state,executor) SELECT ?,${prior?.rework_reason?'?':'instructions'},'${state}','codex' FROM native_tasks t WHERE t.id=? AND t.version=? AND t.phase='ready' AND t.recovered_review_json IS NULL AND t.archived_at IS NULL AND (? IS NULL OR (SELECT version FROM native_task_order WHERE id=1)=?) AND t.scheduling_blocker_json IS NULL AND NOT ${pendingReworkSQL} AND NOT EXISTS (SELECT 1 FROM native_rework_requests WHERE id=?) AND (NOT EXISTS (SELECT 1 FROM native_task_attempts WHERE task_id=t.id) OR EXISTS (SELECT 1 FROM standalone_tasks prior WHERE prior.id=${latestSQL} AND prior.state IN ('blocked','failed') AND prior.error IS NOT 'Cloud runtime: credential_return_unconfirmed' AND ${credentialsExpired} AND ${eligiblePrior})) AND NOT EXISTS(SELECT 1 FROM native_manual_starts m WHERE m.task_id=t.id AND m.force_immediate=1 AND m.state='pending' AND m.id<>?) AND ${capacity} AND NOT EXISTS(SELECT 1 FROM runtime_release_hold WHERE expires_at>unixepoch()) AND ${planGate(env)} AND ${dependenciesCompleteSQL}`).bind(body.attempt_id,...(prior?.rework_reason?[body.instructions]:[]),id,body.version,body.order_version??null,body.order_version??null,body.attempt_id,body.attempt_id,limit),
      env.DB.prepare(`INSERT OR IGNORE INTO native_task_attempts(id,task_id,requested_by,rework_reason,rework_target_json,repository_authority_json,force_immediate)
        SELECT id,?,?,?,?,json_patch(?,COALESCE((SELECT json_object('parentReview',json_object('id',review_id,'head',review_head))
          FROM native_child_diff_parents WHERE task_id=?),'{}')),? FROM standalone_tasks WHERE id=? AND changes()=1`)
        .bind(id,email,prior?.rework_reason??null,prior?.rework_target_json??null,repositoryAuthority?JSON.stringify(repositoryAuthority):null,id,Number(force),body.attempt_id),
      env.DB.prepare(`UPDATE native_task_attempts SET retry_count=COALESCE((SELECT retry_count+1 FROM native_task_attempts WHERE id=?),0),recovery_started_at=(SELECT recovery_started_at FROM native_task_attempts WHERE id=?) WHERE id=?`).bind((prior?.retry_at&&task.manual_unblocked_attempt_id!==prior.id?prior.id:null),(prior?.retry_at&&task.manual_unblocked_attempt_id!==prior.id?prior.id:null),body.attempt_id),
      // Consume the old retry intent only after admission and lineage copy.
      // Its deadline remains in history; it must not later expire a recovered task.
      env.DB.prepare('UPDATE native_task_attempts SET retry_at=NULL WHERE id=? AND EXISTS (SELECT 1 FROM native_task_attempts next WHERE next.id=? AND next.task_id=?)').bind(prior?.id??null,body.attempt_id,id),
      env.DB.prepare('UPDATE native_tasks SET scheduling_wait=NULL,scheduling_retry_at=NULL,scheduling_failure_since=NULL,scheduling_failures=0,version=version+1,updated_at=unixepoch() WHERE id=? AND EXISTS (SELECT 1 FROM native_task_attempts WHERE id=? AND task_id=?) AND version=?').bind(id,body.attempt_id,id,body.version)
    ]);
    if(!result[0].meta.changes) {
      const duplicate=await env.DB.prepare('SELECT task_id FROM native_task_attempts WHERE id=?').bind(body.attempt_id).first();
      if(duplicate?.task_id===id)return executionAdmission(env,id,body.attempt_id);
      return executionAdmission(env,id,null,null,409,force);
    }
    if(force)await launchForcedAttempt(env,body.attempt_id);
    else await sendNativeAttempt(env,body.attempt_id).catch(()=>{});
    return executionAdmission(env,id,body.attempt_id);
  }
  return fail('Not found',404);
}
// Report the persisted stage, including replays after planning has finished.
async function executionAdmission(env,id,attemptId=null,manual=null,httpStatus=202,force=false){
  force=force||!!manual?.force_immediate;
  const task=await env.DB.prepare(tasksSQL+' WHERE t.id=?').bind(id).first();
  if(!attemptId&&manual){
    manual=await env.DB.prepare('SELECT * FROM native_manual_starts WHERE id=?').bind(manual.id).first();
    attemptId=manual?.attempt_id;
  }
  const active=httpStatus>=400&&['queued','running'].includes(task.execution_state);
  if(active)attemptId=task.attempt_id;
  const attempt=attemptId?await env.DB.prepare('SELECT state,error FROM standalone_tasks WHERE id=?').bind(attemptId).first():null;
  const stage=attempt||task.execution_plan||!planningRequired(env)?'implementation':'planning';
  let blocker=taskView(task).blocker;
  if(active)blocker={reason:'active_attempt',required_intervention:'This task already has an active implementation. Follow the existing attempt instead of starting another.'};
  let status=attempt?.state??(task.planning_run_id?'queued':'waiting');
  if(blocker)status='blocked';
  if(manual?.state==='stopped'&&!blocker){
    status='stopped';
    blocker={reason:'request_stopped',required_intervention:'This manual request stopped. Refresh the task and submit a new start request after resolving its blocker.'};
  }
  if(!blocker&&!attempt){
    const checks=await env.DB.prepare(`SELECT ${dependenciesCompleteSQL} AS dependencies,
      EXISTS(SELECT 1 FROM runtime_release_hold WHERE expires_at>unixepoch()) AS deploying,
      ${force?forceCapacityAvailableSQL:codexCapacityAvailableSQL} AS capacity FROM native_tasks t WHERE t.id=?`).bind(force?FORCE_RUNNER_LIMIT:codexCapacity(env),id).first();
    if(!checks.dependencies||!task.planning_run_id){
      const reason=!checks.dependencies?'dependencies':checks.deploying?'runtime_deployment'
        :task.planning_retry_at||task.scheduling_wait==='service_retry'?'service_retry'
        :force&&!checks.capacity?'force_capacity':stage==='planning'?'planning_capacity':!checks.capacity?'capacity':'task_changed_or_active';
      const intervention=reason==='dependencies'?'Complete the task dependencies before starting.'
        :reason==='force_capacity'?'All three independent runners are occupied. Retry when one finishes.'
        :reason==='runtime_deployment'?'A runtime deployment is holding new starts. Retry after the deployment finishes.'
        :reason==='task_changed_or_active'?'Refresh the task and inspect active execution or approval state.'
        :httpStatus>=400?'Wait for service or worker availability, then retry.'
        :'Wait for service or worker availability; the accepted request will retry automatically.';
      blocker={reason,required_intervention:intervention};
    }
  }
  if(manual?.state==='pending'&&blocker&&!task.scheduling_blocker_json){
    await env.DB.prepare('UPDATE native_tasks SET scheduling_wait=? WHERE id=? AND version=?').bind(blocker.reason,id,task.version).run();
  }
  if(task.planning_run_id){
    const planning=await env.DB.prepare('SELECT state FROM standalone_tasks WHERE id=?').bind(task.planning_run_id).first();
    status=planning?.state??status;
  }
  const body={id,request_id:manual?.id??attemptId,stage,status,state:task.effective_state,
    ...(attemptId&&{attempt_id:attemptId}),...(task.planning_run_id&&{planning_run_id:task.planning_run_id}),blocker};
  if(httpStatus>=400)body.error={message:blocker?.required_intervention??'Task changed; refresh and inspect execution history.'};
  return json(body,httpStatus);
}

export async function continueManualStarts(env,taskId=null){
  const {results}=await env.DB.prepare(`SELECT m.*,t.version,t.execution_plan FROM native_manual_starts m
    JOIN native_tasks t ON t.id=m.task_id WHERE m.state='pending' AND t.execution_plan IS NOT NULL
      AND t.scheduling_blocker_json IS NULL AND t.archived_at IS NULL AND (? IS NULL OR t.id=?)`).bind(taskId,taskId).all();
  for(const manual of results){
    // A scheduler may have won admission. Adopt that attempt rather than retrying
    // a completed implementation or creating another run.
    let attempt=await env.DB.prepare(`SELECT a.id FROM native_task_attempts a
      WHERE a.task_id=? ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1`).bind(manual.task_id).first();
    const task=await env.DB.prepare('SELECT manual_unblocked_attempt_id FROM native_tasks WHERE id=?').bind(manual.task_id).first();
    if(attempt?.id===task.manual_unblocked_attempt_id||await env.DB.prepare("SELECT 1 FROM native_rework_requests WHERE task_id=? AND state='queued'").bind(manual.task_id).first())attempt=null;
    if(!attempt){
      const response=await nativeTasksForIdentity(manual.requested_by,'POST',`/api/tasks/${manual.task_id}/${manual.force_immediate?'force-run':'start'}`,
        {version:manual.version,attempt_id:manual.id,confirmed:true},env,null,{continuation:true});
      if(!response.ok){
        const result=await response.json();
        await env.DB.prepare('UPDATE native_tasks SET scheduling_wait=? WHERE id=? AND version=?').bind(result.blocker?.reason??'service_retry',manual.task_id,manual.version).run();
      }
      attempt=await env.DB.prepare('SELECT id FROM native_task_attempts WHERE id=?').bind(manual.id).first();
    }
    if(attempt)await env.DB.prepare("UPDATE native_manual_starts SET state='finished',attempt_id=? WHERE id=? AND state='pending'").bind(attempt.id,manual.id).run();
  }
}

async function launchForcedAttempt(env,id){
  try{
    await startExecutionWorkflow(env,id);
    await env.DB.prepare('UPDATE native_task_attempts SET sent_at=unixepoch() WHERE id=?').bind(id).run();
  }catch{
    await env.DB.prepare('UPDATE native_task_attempts SET rpc_execution_slice=0 WHERE id=? AND rpc_execution_slice IS NULL').bind(id).run();
    const native=await env.DB.prepare('SELECT * FROM native_task_attempts WHERE id=?').bind(id).first();
    await planNativeRpcRecovery(env,native);
  }
}

async function sendNativeAttempt(env,id) {
  try {await env.DISPATCH_QUEUE.send({type:'native_codex',taskId:id});}
  catch {
    const native=await env.DB.prepare('SELECT * FROM native_task_attempts WHERE id=?').bind(id).first();
    await planNativeRpcRecovery(env,native);
    return;
  }
  await env.DB.prepare('UPDATE native_task_attempts SET sent_at=unixepoch() WHERE id=?').bind(id).run();
}
// Releasing capacity is independent of authorizing a retry. An unknown
// execution outcome stays blocked even after its runner is retired.
export async function reconcileNativeRunnerStops(env) {
  if(!env.CODEX_RUNTIME)return;
  const prefix='Cloud runtime: ';
  const rows=await env.DB.prepare(`SELECT s.id,s.state,s.error FROM standalone_tasks s
    JOIN native_task_attempts a ON a.id=s.id
    WHERE s.executor='codex' AND s.state IN ('blocked','failed')
      AND COALESCE(json_extract(s.result_json,'$.containerStopped'),0)<>1
      AND COALESCE(json_extract(s.result_json,'$.runnerRetired'),0)<>1
      AND COALESCE(json_type(s.result_json),'null') IN ('null','object')
    ORDER BY COALESCE(a.runner_stop_checked_at,0),s.updated_at,s.id LIMIT 16`).all();
  for(const {id,state,error} of rows.results) {
    // An unavailable/unknown runner must not starve later retirement checks.
    // Persist the cursor before the RPC so crashes and outages rotate too.
    await env.DB.prepare('UPDATE native_task_attempts SET runner_stop_checked_at=unixepoch() WHERE id=?').bind(id).run();
    const reason=error?.startsWith(prefix)?error.slice(prefix.length):null;
    let retirement;
    try {retirement=await env.CODEX_RUNTIME.reconcileStoppedRunner(id,reason);}catch{continue;}
    if(typeof retirement?.retrySafe!=='boolean')continue;
    const evidence={runnerRetired:true,containerStopVerifiedBy:'runtime_reconciliation',
      ...(retirement.retrySafe&&{containerStopped:true})};
    await env.DB.prepare(`UPDATE standalone_tasks
      SET result_json=json_patch(COALESCE(NULLIF(result_json,'null'),'{}'),?)
      WHERE id=? AND state=? AND error IS ?
        AND COALESCE(json_extract(result_json,'$.containerStopped'),0)<>1
        AND COALESCE(json_extract(result_json,'$.runnerRetired'),0)<>1
        AND COALESCE(json_type(result_json),'null') IN ('null','object')`).bind(JSON.stringify(evidence),id,state,error).run();
  }
}
// A non-native Codex submission can also lose its supervisor. Only a
// runtime-confirmed retirement releases an ambiguous terminal reservation.
export async function reconcileStandaloneReleaseSlots(env) {
  if(!env.CODEX_RUNTIME)return;
  const {results}=await env.DB.prepare(`SELECT s.id FROM runtime_active_slices active
    JOIN standalone_tasks s ON s.id=active.attempt_id AND s.state IN ('blocked','failed')
    WHERE NOT EXISTS (SELECT 1 FROM native_task_attempts a WHERE a.id=s.id)`).all();
  for(const {id} of results){
    const retired=await env.CODEX_RUNTIME.reconcileStoppedRunner(id,null).catch(()=>null);
    if(typeof retired?.retrySafe!=='boolean')continue;
    await env.DB.prepare(`UPDATE standalone_tasks SET result_json=json_set(
      COALESCE(NULLIF(result_json,'null'),'{}'),'$.runnerRetired',json('true'))
      WHERE id=? AND state IN ('blocked','failed') AND EXISTS (
        SELECT 1 FROM runtime_active_slices WHERE attempt_id=standalone_tasks.id)`).bind(id).run();
  }
}
export async function expireUnstartedForceRuns(env) {
  // Recover a crash between admission and Workflow creation using the same
  // identity. A slow Workflow gets the configured remediation window, rather
  // than becoming a persistent blocker after a fixed two-minute threshold.
  const rows=await env.DB.prepare(`SELECT a.* FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id
    WHERE s.state='running' AND s.execution_started_at IS NULL AND s.updated_at<=unixepoch()-120
    AND a.force_immediate=1 AND (a.rpc_retry_at IS NULL OR a.rpc_failure_since+?<=unixepoch())`).bind(recoveryPolicy(env).budget).all();
  for(const native of rows.results) {
    await env.DB.prepare('UPDATE native_task_attempts SET rpc_execution_slice=COALESCE(rpc_execution_slice,0) WHERE id=?').bind(native.id).run();
    await planNativeRpcRecovery(env,native,native.rpc_execution_slice??0);
  }
}
export async function flushNativeOutbox(env) {
  const rows=await env.DB.prepare("SELECT a.* FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id JOIN native_tasks t ON t.id=a.task_id WHERE t.archived_at IS NULL AND s.state IN ('queued','running') AND (a.rpc_retry_at IS NULL OR a.rpc_retry_at<=unixepoch()) AND (a.sent_at IS NULL OR a.sent_at<unixepoch()-60) ORDER BY COALESCE(a.sent_at,0),a.created_at,a.rowid LIMIT 10").all();
  for(const row of rows.results){
    if(!row.force_immediate){await sendNativeAttempt(env,row.id).catch(()=>{});continue;}
    try{
      await startExecutionWorkflow(env,row.id,{id:row.id},true);
      await env.DB.prepare('UPDATE native_task_attempts SET sent_at=unixepoch() WHERE id=?').bind(row.id).run();
    }catch{await planNativeRpcRecovery(env,row);}
  }
}
export async function executeNativeAttempt(env,id,attempts,executionSlice) {
  const row=await env.DB.prepare('SELECT a.id,a.task_id,a.force_immediate,a.rework_reason,a.rework_target_json,a.repository_authority_json,t.title,t.data_json FROM native_task_attempts a JOIN native_tasks t ON t.id=a.task_id WHERE a.id=? AND t.archived_at IS NULL').bind(id).first();
  if(row) {
    // A queue message emitted by the previous release may still be in flight.
    // The forced attempt already has a durable Workflow and outbox.
    if(row.force_immediate&&executionSlice===undefined)return;
    const data=JSON.parse(row.data_json);
    const repositoryTask=data.repositoryBinding?{repositoryBinding:data.repositoryBinding,logicalTaskId:row.task_id,reworkReason:row.rework_reason??null,reworkTarget:JSON.parse(row.rework_target_json??'null'),repositoryAuthority:JSON.parse(row.repository_authority_json??'null'),review:{title:row.title,description:typeof data.reviewDescription==='string'?data.reviewDescription:row.title}}:null;
    const recovery=await env.DB.prepare('SELECT rpc_execution_slice,rpc_retry_at FROM native_task_attempts WHERE id=?').bind(id).first();
    // A delayed Workflow step must not conflict with a newer slice already
    // recovered by the outbox. Returning true lets the Workflow catch up.
    if(executionSlice!==undefined&&recovery?.rpc_execution_slice>executionSlice)return true;
    if(recovery?.rpc_retry_at>Math.floor(Date.now()/1000))return;
    if(executionSlice===undefined&&recovery?.rpc_execution_slice!=null)executionSlice=recovery.rpc_execution_slice;
    if(repositoryTask&&executionSlice===undefined&&env.REPOSITORY_EXECUTION){
      const task=await env.DB.prepare("SELECT state FROM standalone_tasks WHERE id=?").bind(id).first();
      if(!['queued','running'].includes(task?.state))return;
      try {await startExecutionWorkflow(env,id);}
      catch {
        await env.DB.prepare('UPDATE native_task_attempts SET rpc_execution_slice=COALESCE(rpc_execution_slice,0) WHERE id=?').bind(id).run();
        const native=await env.DB.prepare('SELECT * FROM native_task_attempts WHERE id=?').bind(id).first();
        await planNativeRpcRecovery(env,native);
      }
      return;
    }
    const continuing=await executeStandaloneCodex(env,id,attempts,repositoryTask&&executionSlice!==undefined?{...repositoryTask,executionSlice}:repositoryTask);
    if(continuing)await env.DB.prepare('UPDATE native_task_attempts SET rpc_execution_slice=?,rpc_retry_at=unixepoch() WHERE id=? AND (rpc_execution_slice IS NULL OR rpc_execution_slice<=?)').bind(executionSlice+1,id,executionSlice).run();
    return continuing;
  }
}

async function wakeRecoveredSignInWait(env) {
  // Wake only a proven pre-grant wait with an existing retry. The usual
  // admission transaction still enforces ordering, dependencies and capacity.
  const candidates=`FROM native_tasks t JOIN native_task_attempts a ON a.id=${latestSQL}
    JOIN standalone_tasks s ON s.id=a.id
    WHERE t.phase='ready' AND t.recovered_review_json IS NULL AND t.archived_at IS NULL AND t.scheduling_blocker_json IS NULL
      AND a.retry_at>unixepoch() AND s.state='blocked' AND s.error='Cloud runtime: credential_reauthorization_required'
      AND json_extract(s.result_json,'$.credentialWait.outcome')='credential_reauthorization_required'
      AND json_extract(s.result_json,'$.containerStopped')=1 AND ${dependenciesCompleteSQL}`;
  if(!await env.DB.prepare(`SELECT 1 ${candidates} AND ${codexCapacityAvailableSQL} LIMIT 1`).bind(codexCapacity(env)).first())return;
  let availableAt;
  try{availableAt=await env.CODEX_RUNTIME.latestAvailableCredentialAt();}catch{return;}
  if(!Number.isSafeInteger(availableAt)||availableAt<=0||availableAt>Date.now())return;
  // Older receipts lack precise wait timestamps. Use the end of the recorded
  // second for those so a stale availability report cannot trigger a new run.
  await env.DB.prepare(`UPDATE native_task_attempts SET retry_at=unixepoch() WHERE id=(
    SELECT a.id ${candidates} AND COALESCE((
      SELECT MAX(json_extract(h.evidence_json,'$.endedAtMs')) FROM native_task_history h
      WHERE h.attempt_id=a.id AND h.kind='credential_wait'
    ),(s.updated_at+1)*1000)<? ORDER BY t.priority_rank LIMIT 1)`).bind(availableAt).run();
}

// Reconciliation is intentionally level triggered: Ready rows survive missed
// events/restarts. Admission's transactional version and capacity predicates
// serialize competing schedulers, manual starts and duplicate deliveries.
export async function reconcileNativeTasks(env) {
  await continueManualStarts(env);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json) SELECT task_id,id,'retry_budget_exhausted','scheduler',json_object('budget_seconds',?,'required_intervention','Inspect the repeated failure, restore service, then Unblock.') FROM native_task_attempts WHERE retry_at IS NOT NULL AND EXISTS (SELECT 1 FROM native_tasks t WHERE t.id=task_id AND t.archived_at IS NULL) AND recovery_started_at+?<=unixepoch()`).bind(recoveryPolicy(env).budget,recoveryPolicy(env).budget),
    env.DB.prepare(`UPDATE native_tasks AS t SET scheduling_blocker_json=(
      SELECT json_object('reason','Automatic execution recovery budget exhausted','attempt_id',a.id,
        'evidence',json_object('last_error',s.error,'failure_since',a.recovery_started_at,'retry_count',a.retry_count,'budget_seconds',?),
        'required_intervention','Inspect the repeated failure, restore service, then Unblock.')
      FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id WHERE a.id=${latestSQL}),version=version+1,updated_at=unixepoch()
      WHERE t.archived_at IS NULL AND t.scheduling_blocker_json IS NULL AND EXISTS (SELECT 1 FROM native_task_attempts a
        WHERE a.id=${latestSQL} AND a.retry_at IS NOT NULL AND a.recovery_started_at+?<=unixepoch())`)
      .bind(recoveryPolicy(env).budget,recoveryPolicy(env).budget),
    env.DB.prepare(`UPDATE native_task_attempts SET retry_at=NULL WHERE retry_at IS NOT NULL AND EXISTS (SELECT 1 FROM native_tasks t WHERE t.id=task_id AND t.archived_at IS NULL) AND recovery_started_at+?<=unixepoch()`).bind(recoveryPolicy(env).budget),
    recoveryBudgetNote(env.DB)
  ]);
  await wakeRecoveredSignInWait(env);
  const {results}=await env.DB.prepare(`SELECT t.*,(SELECT version FROM native_task_order WHERE id=1) AS order_version,s.id AS prior_id,
    (SELECT retry_at FROM native_task_attempts WHERE id=s.id) AS retry_at,
    EXISTS(SELECT 1 FROM native_task_attempts a WHERE a.id=s.id AND a.force_immediate=1 AND a.retry_at<=unixepoch() AND a.id IS NOT t.manual_unblocked_attempt_id) AS direct_retry,
    ${dependenciesCompleteSQL} AS dependencies_complete
    FROM native_tasks t LEFT JOIN standalone_tasks s ON s.id=${latestSQL}
    WHERE t.phase='ready' AND t.archived_at IS NULL AND t.scheduling_blocker_json IS NULL
      AND NOT ${pendingForceSQL} AND ${planGate(env)} AND (t.scheduling_retry_at IS NULL OR t.scheduling_retry_at<=unixepoch())
      AND (${pendingReworkSQL} OR s.id IS NULL OR (s.state IN ('blocked','failed') AND
        (json_extract(s.result_json,'$.containerStopped')=1 OR json_extract(s.result_json,'$.runnerRetired')=1) AND
        (s.id=t.manual_unblocked_attempt_id OR EXISTS (SELECT 1 FROM native_task_attempts a WHERE a.id=s.id AND a.retry_at<=unixepoch()))))
    ORDER BY (${dependenciesCompleteSQL}) DESC,t.priority_rank`).all();
  for(const task of results) {
    if(!task.dependencies_complete){await schedulingWait(env,task,'dependencies');continue;}
    const {available,deploying}=await env.DB.prepare(`SELECT ${task.direct_retry?forceCapacityAvailableSQL:codexCapacityAvailableSQL} AS available,
      EXISTS(SELECT 1 FROM runtime_release_hold WHERE expires_at>unixepoch()) AS deploying FROM native_tasks t WHERE t.id=?`).bind(task.direct_retry?FORCE_RUNNER_LIMIT:codexCapacity(env),task.id).first();
    if(deploying){await schedulingWait(env,task,'runtime_deployment');continue;}
    if(!available){await schedulingWait(env,task,task.direct_retry?'force_capacity':'capacity');continue;}
    if(await env.DB.prepare(`SELECT ${pendingReworkSQL} AS pending FROM native_tasks t WHERE t.id=?`).bind(task.id).first().then(row=>row?.pending)) {
      try {
        const dispatched=await dispatchRework(env,task);
        if(dispatched?.attempt_id)await sendNativeAttempt(env,dispatched.attempt_id).catch(()=>{});
        else if(dispatched?.blocker) {
          const evidence=JSON.stringify({reason:dispatched.blocker,required_intervention:'Resolve the review condition, then Unblock the task.'});
          await env.DB.batch([
            env.DB.prepare('UPDATE native_tasks SET scheduling_blocker_json=?,version=version+1 WHERE id=? AND version=?').bind(evidence,task.id,task.version),
            env.DB.prepare("INSERT INTO native_task_history(task_id,kind,actor,evidence_json) SELECT ?,'rework_blocked','scheduler',? WHERE changes()=1").bind(task.id,evidence)
          ]);
        } else if(!dispatched?.resolved)await schedulingWait(env,task,dispatched?.wait??'runner_or_concurrent_admission');
      } catch {
        await env.DB.prepare("UPDATE native_tasks SET scheduling_wait='service_retry',scheduling_retry_at=unixepoch()+? WHERE id=? AND version=?").bind(recoveryDelay(env,task.scheduling_failures),task.id,task.version).run();
      }
      continue;
    }
    const response=await nativeTasksForIdentity('scheduler@from-trees.com','POST',`/api/tasks/${task.id}/start`,
      {version:task.version,order_version:task.order_version,attempt_id:crypto.randomUUID()},env);
    if(response.ok)continue;
    const error=(await response.json()).error?.message??'Scheduling unavailable';
    if(response.status===409){await schedulingWait(env,task,'runner_or_concurrent_admission');continue;}
    const now=Math.floor(Date.now()/1000),since=task.scheduling_failure_since??now;
    // Capability probes can report configured:false during a broker/service
    // outage. Only locally proven invalid input warrants immediate blocking.
    const permanent=error==='Invalid repository binding';
    if(permanent||now-since>=recoveryPolicy(env).budget) {
      const evidence=JSON.stringify({reason:error,required_intervention:'Restore repository/runtime configuration or service availability, then Unblock.',attempt_id:task.prior_id,since});
      await env.DB.batch([
        env.DB.prepare(`UPDATE native_tasks SET scheduling_blocker_json=?,version=version+1 WHERE id=? AND version=?`).bind(evidence,task.id,task.version),
        env.DB.prepare(`INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json) SELECT ?,?,'scheduling_blocked','scheduler',? WHERE changes()=1`).bind(task.id,task.prior_id,evidence)
      ]);
    } else {
      await env.DB.prepare(`UPDATE native_tasks SET scheduling_wait='service_retry',scheduling_retry_at=unixepoch()+?,scheduling_failure_since=COALESCE(scheduling_failure_since,unixepoch()),scheduling_failures=scheduling_failures+1 WHERE id=? AND version=?`)
        .bind(recoveryDelay(env,task.scheduling_failures),task.id,task.version).run();
    }
  }
}
async function schedulingWait(env,task,reason) {
  await env.DB.prepare('UPDATE native_tasks SET scheduling_wait=? WHERE id=? AND version=?').bind(reason,task.id,task.version).run();
}
