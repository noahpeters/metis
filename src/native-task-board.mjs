import {safeCredentialWait,observeCredentials} from './credential-observation.mjs';
import {uiEvidenceRequired} from './repository-adapters/ui-evidence.mjs';
export const latestAttemptSQL = `(SELECT a.id FROM native_task_attempts a WHERE a.task_id=t.id ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1)`;
export const repositoryBindingSQL = "NULLIF(CASE WHEN json_type(t.data_json,'$.repositoryBinding')='text' THEN json_extract(t.data_json,'$.repositoryBinding') END,'')";

const hasReviewSQL = `json_extract(s.result_json,'$.repository.publication.state')='published'
  AND json_extract(s.result_json,'$.repository.publication.receipt.review.id') IS NOT NULL`;
const observation = field => `json_extract(s.result_json,'$.repository.publication.observation.${field}')`;
const integratedSQL = `(${observation('review.state')}='integrated'
  AND ${observation('integration.state')}='integrated'
  AND length(${observation('integration.revision')})>0)`;
export const deployedSQL = `(${integratedSQL}
  AND ${observation('deployment.state')}='succeeded'
  AND ${observation('deployment.revision')}=${observation('integration.revision')})`;

// A dependency uses only its latest attempt and the repository lifecycle.
const recoveredState="json_extract(t.recovered_review_json,'$.state')";
const planningRecovery="(json_extract(t.recovered_review_json,'$.source')='planning_operator' AND s.id IS NULL)";
const recoveredDeployed=`(${recoveredState}='deployed' AND (json_extract(t.recovered_review_json,'$.attemptId')=s.id OR ${planningRecovery}) AND length(json_extract(t.recovered_review_json,'$.deployedRevision'))=40)`;
export const completedTaskSQL = `(COALESCE(${recoveredDeployed},0) OR (s.state='completed' AND NOT EXISTS (SELECT 1 FROM native_rework_requests q WHERE q.task_id=t.id AND q.state='queued') AND
  ((${repositoryBindingSQL} IS NULL AND json_extract(s.result_json,'$.repository') IS NULL)
    OR (${hasReviewSQL} AND ${deployedSQL}))))`;
export const dependencySatisfiedSQL = `(${completedTaskSQL} OR EXISTS (
  SELECT 1 FROM native_child_diff_parents p WHERE p.task_id=d.task_id AND p.dependency_id=d.dependency_id))`;
export const dependenciesCompleteSQL = `NOT EXISTS (SELECT 1 FROM native_task_dependencies d
  WHERE d.task_id=t.id AND NOT EXISTS (SELECT 1 FROM native_tasks t
    LEFT JOIN standalone_tasks s ON s.id=${latestAttemptSQL}
    WHERE t.id=d.dependency_id AND ${dependencySatisfiedSQL}))`;
export const pendingReworkSQL="EXISTS (SELECT 1 FROM native_rework_requests q WHERE q.task_id=t.id AND q.state='queued')";
export const taskStateSQL = `CASE
  WHEN ${recoveredDeployed} THEN 'completed'
  WHEN t.recovered_review_json IS NOT NULL THEN 'in_review'
  WHEN t.scheduling_blocker_json IS NOT NULL THEN 'blocked'
  WHEN t.planning_run_id IS NOT NULL THEN 'planning'
  WHEN t.execution_plan IS NOT NULL AND (${pendingReworkSQL} OR (t.phase='ready' AND s.id IS NULL)
    OR (s.id=t.manual_unblocked_attempt_id AND s.state IN ('blocked','failed'))) THEN 'plan_ready'
  WHEN t.execution_plan IS NOT NULL AND s.state IN ('queued','running') THEN 'implementing'
  WHEN ${pendingReworkSQL} AND EXISTS(SELECT 1 FROM native_planning_runs pr WHERE pr.task_id=t.id) THEN 'ready'
  WHEN ${pendingReworkSQL} THEN 'queued_rework'
  WHEN s.id=t.manual_unblocked_attempt_id AND s.state IN ('blocked','failed') THEN 'ready'
  WHEN s.state IN ('blocked','failed') AND EXISTS (SELECT 1 FROM native_task_attempts a WHERE a.id=s.id AND a.retry_at IS NOT NULL) THEN 'retry_wait'
  WHEN t.execution_plan IS NOT NULL AND s.state IN ('blocked','failed') THEN 'blocked'
  ELSE COALESCE(s.state,t.phase)
END`;
export const eligibilitySQL = `CASE
  WHEN s.state IN ('queued','running') AND EXISTS (SELECT 1 FROM runtime_release_hold WHERE expires_at>unixepoch())
    AND NOT EXISTS (SELECT 1 FROM runtime_active_slices WHERE attempt_id=s.id) THEN 'runtime_deployment'
  WHEN (${taskStateSQL}) IN ('ready','plan_ready','queued_rework') THEN CASE WHEN NOT (${dependenciesCompleteSQL}) THEN 'dependencies'
    WHEN s.id=t.manual_unblocked_attempt_id AND s.state IN ('blocked','failed') AND COALESCE(json_extract(s.result_json,'$.containerStopped'),0)<>1 AND COALESCE(json_extract(s.result_json,'$.runnerRetired'),0)<>1 THEN 'runner_retirement'
    ELSE COALESCE(t.scheduling_wait,'scheduler') END
  WHEN (${taskStateSQL})='retry_wait' THEN 'transient_retry'
  WHEN s.state IN ('queued','running') AND EXISTS (SELECT 1 FROM native_task_attempts a WHERE a.id=s.id AND a.rpc_retry_at IS NOT NULL) THEN 'receipt_retry'
END`;

export const legacyUiEvidenceSQL = `(SELECT json_object(
  'adapter',json_extract(r.value,'$.intent.snapshot.source.adapter'),
  'baseRevision',json_extract(r.value,'$.intent.snapshot.revision'),
  'changeSetDigest',json_extract(r.value,'$.intent.changeSetDigest'),
  'comparisonCount',json_array_length(r.value,'$.intent.review.comparisons'))
  FROM repository_records r WHERE r.key='execution:'||s.id AND json_type(r.value,'$.intent')='object')`;

export function legacyUiEvidenceDetail(attemptId, saved) {
  const {adapter,...manifest}=saved??{};
  return {
    message:'The publisher reported a missing UI comparison.',
    evidence:{attemptId,...manifest,changePackageSaved:!!saved},
    ...(adapter==='artifacts'?{}:{
      whyAutomationStopped:saved?'The previous publisher applied a UI gate that no longer applies to this binding. A review may already exist outside Métis.':'No complete change package is available to the recovery runner.',
      requiredAction:saved?'If an exact matching GitHub pull request already merged, reconcile publication using its number. Otherwise retry publication from the saved change.':'Restore the original completed change package from repository storage before retrying.',
    }),
  };
}

export function reviewAttentionDetail(observation,attemptId) {
  if(!observation)return null;
  const {review,checks,integration,deployment}=observation;
  const reason=review?.state==='closed'?'closed'
    :review?.approval==='changes_requested'?'changes'
    :checks?.state==='failed'?'checks'
    :deployment?.state==='failed'?'deployment':null;
  if(!reason)return null;
  const [message,whyAutomationStopped,requiredAction]={
    closed:['The provider closed the review without merging it.','Métis cannot reopen a closed review.','Ask the repository owner to reopen the review or approve a replacement change.'],
    changes:['The reviewer requested changes.','The reported decision belongs to the reviewer.','Review the feedback and request rework on the submitted change.'],
    checks:['A provider check failed on the submitted head.','Métis cannot attest that a failing provider check passed.','Inspect the provider check on the recorded head and request rework or rerun the failed check there.'],
    deployment:['The required deployment failed for the exact integration revision.','A different deployment revision cannot satisfy this task.','Have the release owner resolve the deployment evidence for the recorded integration revision through the approved release process.'],
  }[reason];
  return {message,whyAutomationStopped,requiredAction,evidence:{attemptId,review,checks,integration,deployment}};
}

const publication = field => `json_extract(s.result_json,'$.repository.publication.${field}')`;
const activePublicationSQL = `EXISTS (SELECT 1 FROM repository_publication_jobs j WHERE j.attempt_id=s.id AND j.state IN ('queued','running'))`;
const publicationRecoverySQL = `(${publication('state')}='recovering' OR
  (${publication('state')}='blocked' AND ${activePublicationSQL})
  OR (${publication('reason')}='${uiEvidenceRequired}' AND ${publication('detail')} IS NULL AND EXISTS
    (SELECT 1 FROM repository_records r WHERE r.key='execution:'||s.id AND json_extract(r.value,'$.intent.snapshot.source.adapter')='artifacts')))`;
const laneSQL = `CASE
  WHEN t.scheduling_blocker_json IS NOT NULL THEN 'attention'
  WHEN t.phase='draft' AND s.id IS NULL THEN 'draft'
  WHEN (${taskStateSQL})='plan_ready' THEN 'plan_ready'
  WHEN t.planning_run_id IS NOT NULL THEN 'planning'
  WHEN ${recoveredState} IN ('deployed','awaiting_deployment') THEN NULL
  WHEN ${recoveredState} IN ('mismatch','checks_failed','deployment_failed','closed') THEN 'attention'
  WHEN t.recovered_review_json IS NOT NULL THEN 'implementing'
  WHEN (${taskStateSQL}) IN ('ready','retry_wait','queued_rework') THEN 'ready'
  WHEN s.state='completed' AND ${repositoryBindingSQL} IS NULL AND json_extract(s.result_json,'$.repository') IS NULL THEN 'completed'
  WHEN s.state='completed' AND ${hasReviewSQL} AND ${integratedSQL} THEN NULL
  WHEN s.state='completed' AND ${hasReviewSQL} THEN 'completed'
  WHEN s.state IN ('queued','running') THEN 'implementing'
  WHEN s.state IN ('blocked','failed') THEN 'attention'
  WHEN EXISTS (SELECT 1 FROM repository_publication_jobs j WHERE j.attempt_id=s.id AND j.state='blocked'
    AND j.id=(SELECT latest.id FROM repository_publication_jobs latest WHERE latest.attempt_id=s.id ORDER BY latest.created_at DESC,latest.rowid DESC LIMIT 1)) THEN 'attention'
  WHEN s.state='completed' AND ${publicationRecoverySQL} THEN 'implementing'
  WHEN s.state='completed' AND ${publication('state')}='blocked' THEN 'attention'

END`;

export async function taskBoard(db, limit, env={}) {
  const { results } = await db.prepare(`WITH cards AS (
    SELECT t.id,t.number,t.title,t.version,${pendingReworkSQL} AS queued_rework,s.id AS attempt_id,(SELECT retry_at FROM native_task_attempts WHERE id=s.id) AS retry_at,
      json_extract(s.result_json,'$.credentialWait') AS credential_wait_json,${taskStateSQL} AS state,${eligibilitySQL} AS waiting_reason,
      COALESCE(t.scheduling_blocker_json,CASE WHEN (${taskStateSQL}) IN ('blocked','failed') THEN json_object('reason',s.error,'attempt_id',s.id,'required_intervention','Resolve the condition, then Unblock; runner retirement is required before dispatch.') END) AS blocker_json,${repositoryBindingSQL} AS repositoryBinding,${laneSQL} AS lane,
      CASE WHEN t.recovered_review_json IS NOT NULL THEN json_object('state',${recoveredState},'source',CASE WHEN json_extract(t.recovered_review_json,'$.source') IN ('planning_operator','implementation_operator') THEN 'operator_recovery' WHEN json_extract(t.recovered_review_json,'$.provider')='github' THEN 'publisher_recovery' ELSE 'operator_recovery' END,'reviewUrl',json_extract(t.recovered_review_json,'$.url')) WHEN ${publication('state')} IS NOT NULL THEN
        json_object('state',${publication('state')},'reason',${publication('reason')},
          'attemptId',s.id,'detail',${publication('detail')},'observation',json(${publication('observation')}),'legacyEvidence',CASE WHEN ${publication('reason')}='${uiEvidenceRequired}' AND ${publication('detail')} IS NULL THEN json(${legacyUiEvidenceSQL}) END) END AS publication_json,
      COALESCE(s.execution_started_at,s.created_at,t.updated_at) AS updated_at,t.rowid AS ordinal
    FROM native_tasks t LEFT JOIN standalone_tasks s ON s.id=${latestAttemptSQL}
    WHERE t.archived_at IS NULL
  ), ranked AS (
    SELECT id,number,title,version,queued_rework,attempt_id,retry_at,credential_wait_json,state,waiting_reason,blocker_json,repositoryBinding,publication_json,lane,
      COUNT(*) OVER (PARTITION BY lane) AS lane_total,
      ROW_NUMBER() OVER (PARTITION BY lane ORDER BY updated_at DESC,ordinal DESC) AS position
    FROM cards WHERE lane IS NOT NULL
  )
  SELECT id,number,title,version,queued_rework,attempt_id,retry_at,credential_wait_json,state,waiting_reason,blocker_json,repositoryBinding,publication_json,lane,lane_total FROM ranked WHERE position<=? ORDER BY lane,position`).bind(limit).all();
  return { counts:Object.fromEntries(['draft','ready','planning','plan_ready','implementing','attention','completed'].map(lane=>[lane,results.find(row=>row.lane===lane)?.lane_total??0])), cards: await Promise.all(results.map(async ({blocker_json,publication_json,credential_wait_json,lane_total,...card})=>{
    const publication=publication_json?JSON.parse(publication_json):null;
    if(publication){
      const {legacyEvidence,observation}=publication;
      delete publication.legacyEvidence;
      delete publication.observation;
      if(publication.reason===uiEvidenceRequired&&!publication.detail)
        publication.detail=legacyUiEvidenceDetail(publication.attemptId,legacyEvidence);
      if(!publication.detail)publication.detail=reviewAttentionDetail(observation,publication.attemptId);
    }
    let lastWait=null;try{lastWait=safeCredentialWait(JSON.parse(credential_wait_json));}catch{}
    const blocker=blocker_json?JSON.parse(blocker_json):null;
    const tag=card.lane==='attention'?(blocker?.tag??'blocked: implementing'):null;
    return {...card,tags:tag?[tag]:[],last_credential_wait:lastWait,credential_observation:['running','implementing'].includes(card.state)?await observeCredentials(env,{id:card.attempt_id,state:card.state}):null,blocker,publication};
  })) };
}

export async function scheduleBoardObservations(env) {
  // Reuse the publication outbox. The ten-minute cron takes the least
  // recently scheduled reviews first, independently of board views.
  const { results } = await env.DB.prepare(`SELECT s.id FROM native_tasks t JOIN standalone_tasks s ON s.id=${latestAttemptSQL}
    WHERE t.archived_at IS NULL AND s.state='completed' AND ${hasReviewSQL} AND NOT COALESCE(${deployedSQL},0)
      AND NOT EXISTS (SELECT 1 FROM repository_publication_jobs j WHERE j.attempt_id=s.id AND
        (j.state IN ('queued','running') OR (j.state='blocked' AND j.id=(SELECT latest.id FROM repository_publication_jobs latest WHERE latest.attempt_id=s.id ORDER BY latest.created_at DESC,latest.rowid DESC LIMIT 1)) OR (j.mode='observe' AND j.created_at>unixepoch()-600)))
    ORDER BY COALESCE((SELECT MAX(j.created_at) FROM repository_publication_jobs j
      WHERE j.attempt_id=s.id AND j.mode='observe'),0),s.updated_at,t.rowid
    LIMIT 10`).all();
  if (!results.length) return;
  await env.DB.batch(results.map(({ id }) => env.DB.prepare(`INSERT OR IGNORE INTO repository_publication_jobs(id,attempt_id,mode)
    SELECT ?,?,'observe' WHERE NOT EXISTS (SELECT 1 FROM repository_publication_jobs
      WHERE attempt_id=? AND mode='observe' AND created_at>unixepoch()-600)`).bind(crypto.randomUUID(),id,id)));
}
