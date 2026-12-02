export const latestAttemptSQL = `(SELECT a.id FROM native_task_attempts a WHERE a.task_id=t.id ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1)`;
export const repositoryBindingSQL = "NULLIF(CASE WHEN json_type(t.data_json,'$.repositoryBinding')='text' THEN json_extract(t.data_json,'$.repositoryBinding') END,'')";

const hasReviewSQL = `json_extract(s.result_json,'$.repository.publication.state')='published'
  AND json_extract(s.result_json,'$.repository.publication.receipt.review.id') IS NOT NULL`;
const observation = field => `json_extract(s.result_json,'$.repository.publication.observation.${field}')`;
const deployedSQL = `(${observation('review.state')}='integrated'
  AND ${observation('integration.state')}='integrated'
  AND ${observation('deployment.state')}='succeeded'
  AND ${observation('deployment.revision')}=${observation('integration.revision')})`;

export const taskStateSQL = `CASE
  WHEN s.id=t.manual_unblocked_attempt_id AND s.state IN ('blocked','failed') THEN 'ready'
  ELSE COALESCE(s.state,t.phase)
END`;

const laneSQL = `CASE
  WHEN (${taskStateSQL})='ready' THEN 'ready'
  WHEN s.state IN ('queued','running') THEN 'in_progress'
  WHEN s.state IN ('blocked','failed') THEN 'attention'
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
    SELECT t.id,t.title,${repositoryBindingSQL} AS repositoryBinding,${laneSQL} AS lane,
      COALESCE(s.execution_started_at,s.created_at,t.updated_at) AS updated_at,t.rowid AS ordinal
    FROM native_tasks t LEFT JOIN standalone_tasks s ON s.id=${latestAttemptSQL}
  ), ranked AS (
    SELECT id,title,repositoryBinding,lane,
      ROW_NUMBER() OVER (PARTITION BY lane ORDER BY updated_at DESC,ordinal DESC) AS position
    FROM cards WHERE lane IS NOT NULL
  )
  SELECT id,title,repositoryBinding,lane FROM ranked WHERE position<=? ORDER BY lane,position`).bind(limit).all();
  return { cards: results };
}

export async function scheduleBoardObservations(env) {
  // Reuse the publication outbox. The ten-minute cron takes the least
  // recently scheduled reviews first, independently of board views.
  const { results } = await env.DB.prepare(`SELECT s.id FROM native_tasks t JOIN standalone_tasks s ON s.id=${latestAttemptSQL}
    WHERE s.state='completed' AND ${hasReviewSQL} AND NOT COALESCE(${deployedSQL},0)
      AND NOT EXISTS (SELECT 1 FROM repository_publication_jobs j WHERE j.attempt_id=s.id AND
        (j.state IN ('queued','running') OR (j.mode='observe' AND j.created_at>unixepoch()-600)))
    ORDER BY COALESCE((SELECT MAX(j.created_at) FROM repository_publication_jobs j
      WHERE j.attempt_id=s.id AND j.mode='observe'),0),s.updated_at,t.rowid
    LIMIT 10`).all();
  if (!results.length) return;
  await env.DB.batch(results.map(({ id }) => env.DB.prepare(`INSERT OR IGNORE INTO repository_publication_jobs(id,attempt_id,mode)
    SELECT ?,?,'observe' WHERE NOT EXISTS (SELECT 1 FROM repository_publication_jobs
      WHERE attempt_id=? AND mode='observe' AND created_at>unixepoch()-600)`).bind(crypto.randomUUID(),id,id)));
}
