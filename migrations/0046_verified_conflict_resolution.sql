-- Extend the existing state constraint while preserving requests, request IDs and order.
CREATE TABLE replacement_rework_requests (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES native_tasks(id),
  target_attempt_id TEXT NOT NULL REFERENCES native_task_attempts(id),
  target_json TEXT NOT NULL,
  repository_authority_json TEXT,
  reason TEXT NOT NULL CHECK(reason IN ('fix_issues','resolve_conflicts','refresh_base')),
  instructions TEXT NOT NULL,
  execution_instructions TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','dispatched','resolved')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  dispatched_at INTEGER,
  resolution_json TEXT CHECK(resolution_json IS NULL OR json_valid(resolution_json)),
  resolution_checked_at INTEGER
);
INSERT INTO replacement_rework_requests(id,task_id,target_attempt_id,target_json,repository_authority_json,reason,instructions,execution_instructions,requested_by,state,created_at,dispatched_at)
SELECT id,task_id,target_attempt_id,target_json,repository_authority_json,reason,instructions,execution_instructions,requested_by,state,created_at,dispatched_at FROM native_rework_requests ORDER BY rowid;
DROP VIEW native_child_diff_parents;
DROP TRIGGER native_task_deployment_archive;
DROP TABLE native_rework_requests;
ALTER TABLE replacement_rework_requests RENAME TO native_rework_requests;
CREATE UNIQUE INDEX native_rework_pending ON native_rework_requests(task_id) WHERE state='queued';
-- Restore the dependent view and triggers with their original definitions.
CREATE VIEW native_child_diff_parents AS
WITH candidates AS (
  SELECT d.task_id, parent.id AS dependency_id,
    CASE WHEN parent.recovered_review_json IS NOT NULL
      THEN json_extract(parent.recovered_review_json,'$.id')
      ELSE json_extract(run.result_json,'$.repository.publication.receipt.review.id') END AS review_id,
    CASE WHEN parent.recovered_review_json IS NOT NULL
      THEN json_extract(parent.recovered_review_json,'$.head')
      ELSE json_extract(run.result_json,'$.repository.publication.receipt.review.revision') END AS review_head
  FROM native_task_dependencies d
  JOIN native_tasks child ON child.id=d.task_id
  JOIN native_tasks parent ON parent.id=d.dependency_id
  JOIN standalone_tasks run ON run.id=(SELECT a.id FROM native_task_attempts a
    WHERE a.task_id=parent.id ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1)
  WHERE json_extract(child.data_json,'$.repositoryBinding')='cabinitron'
    AND json_extract(parent.data_json,'$.repositoryBinding')='cabinitron'
    AND NOT EXISTS (SELECT 1 FROM native_task_dependencies other JOIN native_tasks p ON p.id=other.dependency_id
      WHERE other.task_id=child.id AND p.id!=parent.id AND json_extract(p.data_json,'$.repositoryBinding')='cabinitron')
    AND parent.scheduling_blocker_json IS NULL
    AND NOT EXISTS (SELECT 1 FROM native_rework_requests q WHERE q.task_id=parent.id AND q.state='queued')
    AND ((json_extract(parent.recovered_review_json,'$.attemptId')=run.id
      AND json_extract(parent.recovered_review_json,'$.state') IN ('in_review','awaiting_deployment','deployed'))
      OR (parent.recovered_review_json IS NULL AND run.state='completed'
        AND json_extract(run.result_json,'$.repository.publication.state')='published'
        AND json_extract(run.result_json,'$.repository.publication.receipt.adapter')='artifacts'
        AND json_extract(run.result_json,'$.repository.publication.receipt.repository')='from-trees/cabinitron'
        AND json_extract(run.result_json,'$.repository.publication.receipt.targetRef')='main'
        AND json_extract(run.result_json,'$.repository.publication.receipt.taskId')=parent.id
        AND json_extract(run.result_json,'$.repository.publication.receipt.attemptId')=run.id
        AND COALESCE(json_extract(run.result_json,'$.repository.publication.observation.review.state'),'open')!='closed'))
)
SELECT task_id,dependency_id,review_id,review_head FROM candidates
WHERE length(review_id)=32 AND review_id NOT GLOB '*[^0-9a-f]*'
  AND length(review_head)=40 AND review_head NOT GLOB '*[^0-9a-f]*';

CREATE TRIGGER native_task_deployment_archive AFTER UPDATE OF state,result_json ON standalone_tasks
WHEN NEW.state='completed'
  AND json_extract(NEW.result_json,'$.repository.publication.state')='published'
  AND json_extract(NEW.result_json,'$.repository.publication.receipt.review.id') IS NOT NULL
  AND json_extract(NEW.result_json,'$.repository.publication.observation.review.state')='integrated'
  AND json_extract(NEW.result_json,'$.repository.publication.observation.integration.state')='integrated'
  AND length(json_extract(NEW.result_json,'$.repository.publication.observation.integration.revision'))>0
  AND json_extract(NEW.result_json,'$.repository.publication.observation.deployment.state')='succeeded'
  AND json_extract(NEW.result_json,'$.repository.publication.observation.deployment.revision')=
      json_extract(NEW.result_json,'$.repository.publication.observation.integration.revision')
BEGIN
  INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json)
    SELECT t.id,NEW.id,'archived','repository-tracking',json_object(
      'request_id','deployment:'||NEW.id,'reason','deployment_confirmed',
      'previous_version',t.version,'publication',json_extract(NEW.result_json,'$.repository.publication'))
    FROM native_tasks t WHERE t.archived_at IS NULL
      AND NEW.id=(SELECT a.id FROM native_task_attempts a WHERE a.task_id=t.id ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM native_task_history h WHERE h.task_id=t.id AND h.attempt_id=NEW.id
        AND h.kind='archived' AND h.actor='repository-tracking')
      AND NOT EXISTS (SELECT 1 FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id
        WHERE a.task_id=t.id AND s.state IN ('queued','running'))
      AND NOT EXISTS (SELECT 1 FROM native_rework_requests q WHERE q.task_id=t.id AND q.state='queued')
      AND NOT EXISTS (SELECT 1 FROM repository_publication_jobs j JOIN native_task_attempts a ON a.id=j.attempt_id
        WHERE a.task_id=t.id AND j.state IN ('queued','running'));
  UPDATE native_tasks SET archived_at=unixepoch(),archived_by='repository-tracking',
    mutation_token='deployment:'||NEW.id,version=version+1,updated_at=unixepoch()
    WHERE changes()=1 AND id=(SELECT task_id FROM native_task_attempts WHERE id=NEW.id) AND archived_at IS NULL;
END;

CREATE TRIGGER invalidate_rework_plan AFTER INSERT ON native_rework_requests
BEGIN
  UPDATE native_tasks SET execution_plan=NULL,planning_run_id=NULL,planning_failures=0,planning_failure_since=NULL,planning_retry_at=NULL WHERE id=NEW.task_id;
END;
