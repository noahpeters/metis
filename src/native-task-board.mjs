export const latestAttemptSQL = `(SELECT a.id FROM native_task_attempts a WHERE a.task_id=t.id ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1)`;
export const repositoryBindingSQL = "NULLIF(CASE WHEN json_type(t.data_json,'$.repositoryBinding')='text' THEN json_extract(t.data_json,'$.repositoryBinding') END,'')";

const hasReviewSQL = `json_extract(s.result_json,'$.repository.publication.state')='published'
  AND json_extract(s.result_json,'$.repository.publication.receipt.review.id') IS NOT NULL`;
const observation = field => `json_extract(s.result_json,'$.repository.publication.observation.${field}')`;
export const deployedSQL = `(${observation('review.state')}='integrated'
  AND ${observation('integration.state')}='integrated'
  AND ${observation('deployment.state')}='succeeded'
  AND ${observation('deployment.revision')}=${observation('integration.revision')})`;

// A dependency uses only its latest attempt and the repository lifecycle.
export const completedTaskSQL = `(s.state='completed' AND
  ((${repositoryBindingSQL} IS NULL AND json_extract(s.result_json,'$.repository') IS NULL)
    OR (${hasReviewSQL} AND ${deployedSQL})))`;
export const dependenciesCompleteSQL = `NOT EXISTS (SELECT 1 FROM native_task_dependencies d
  WHERE d.task_id=t.id AND NOT EXISTS (SELECT 1 FROM native_tasks t
    JOIN standalone_tasks s ON s.id=${latestAttemptSQL}
    WHERE t.id=d.dependency_id AND ${completedTaskSQL}))`;
export const taskStateSQL = `CASE
  WHEN t.scheduling_blocker_json IS NOT NULL THEN 'blocked'
  WHEN s.id=t.manual_unblocked_attempt_id AND s.state IN ('blocked','failed') THEN 'ready'
  WHEN s.state IN ('blocked','failed') AND EXISTS (SELECT 1 FROM native_task_attempts a WHERE a.id=s.id AND a.retry_at IS NOT NULL) THEN 'retry_wait'
  ELSE COALESCE(s.state,t.phase)
END`;
export const eligibilitySQL = `CASE
  WHEN (${taskStateSQL})='ready' THEN CASE WHEN NOT (${dependenciesCompleteSQL}) THEN 'dependencies'
    WHEN s.id=t.manual_unblocked_attempt_id AND s.state IN ('blocked','failed') AND COALESCE(json_extract(s.result_json,'$.containerStopped'),0)<>1 AND COALESCE(json_extract(s.result_json,'$.runnerRetired'),0)<>1 THEN 'runner_retirement'
    ELSE COALESCE(t.scheduling_wait,'scheduler') END
  WHEN (${taskStateSQL})='retry_wait' THEN 'transient_retry'
  WHEN s.state IN ('queued','running') AND EXISTS (SELECT 1 FROM native_task_attempts a WHERE a.id=s.id AND a.rpc_retry_at IS NOT NULL) THEN 'receipt_retry'
END`;

const laneSQL = `CASE
  WHEN (${taskStateSQL}) IN ('ready','retry_wait') THEN 'ready'
  WHEN t.scheduling_blocker_json IS NOT NULL THEN 'attention'
  WHEN s.state IN ('queued','running') THEN 'in_progress'
  WHEN s.state IN ('blocked','failed') THEN 'attention'
  WHEN EXISTS (SELECT 1 FROM repository_publication_jobs j WHERE j.attempt_id=s.id AND j.state='blocked'
    AND j.id=(SELECT latest.id FROM repository_publication_jobs latest WHERE latest.attempt_id=s.id ORDER BY latest.created_at DESC,latest.rowid DESC LIMIT 1)) THEN 'attention'
  WHEN s.state='completed' AND json_extract(s.result_json,'$.repository.publication.state')='blocked' THEN 'attention'
  WHEN s.state='completed' AND ${hasReviewSQL} THEN
    CASE WHEN ${deployedSQL} THEN NULL
      WHEN ${observation('review.state')}='closed' OR ${observation('review.approval')}='changes_requested'
        OR ${observation('checks.state')}='failed' OR ${observation('deployment.state')}='failed' THEN 'attention'
      ELSE 'completed'
    END
END`;

export async function taskBoard(db, limit) {
  const { results } = await db.prepare(`WITH cards AS (
    SELECT t.id,t.number,t.title,t.version,${taskStateSQL} AS state,${eligibilitySQL} AS waiting_reason,
      COALESCE(t.scheduling_blocker_json,CASE WHEN (${taskStateSQL}) IN ('blocked','failed') THEN json_object('reason',s.error,'attempt_id',s.id,'required_intervention','Resolve the condition, then Unblock; runner retirement is required before dispatch.') END) AS blocker_json,${repositoryBindingSQL} AS repositoryBinding,${laneSQL} AS lane,
      COALESCE(s.execution_started_at,s.created_at,t.updated_at) AS updated_at,t.rowid AS ordinal
    FROM native_tasks t LEFT JOIN standalone_tasks s ON s.id=${latestAttemptSQL}
    WHERE t.archived_at IS NULL
  ), ranked AS (
    SELECT id,number,title,version,state,waiting_reason,blocker_json,repositoryBinding,lane,
      COUNT(*) OVER (PARTITION BY lane) AS lane_total,
      ROW_NUMBER() OVER (PARTITION BY lane ORDER BY updated_at DESC,ordinal DESC) AS position
    FROM cards WHERE lane IS NOT NULL
  )
  SELECT id,number,title,version,state,waiting_reason,blocker_json,repositoryBinding,lane,lane_total FROM ranked WHERE position<=? ORDER BY lane,position`).bind(limit).all();
  return { counts:Object.fromEntries(['ready','in_progress','attention','completed'].map(lane=>[lane,results.find(row=>row.lane===lane)?.lane_total??0])), cards: results.map(({blocker_json,lane_total,...card})=>({...card,blocker:blocker_json?JSON.parse(blocker_json):null})) };
}

export async function scheduleBoardObservations(env) {
  // Reuse the publication outbox. The ten-minute cron takes the least
  // recently scheduled reviews first, independently of board views.
  const { results } = await env.DB.prepare(`SELECT s.id FROM native_tasks t JOIN standalone_tasks s ON s.id=${latestAttemptSQL}
    WHERE s.state='completed' AND ${hasReviewSQL} AND NOT COALESCE(${deployedSQL},0)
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
