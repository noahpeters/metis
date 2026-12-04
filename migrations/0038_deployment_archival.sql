-- Zero is the inactive rank; active ranks are positive and append on restore.
-- Repair ordering metadata only, without archiving any legacy task.
UPDATE native_tasks SET priority_rank=0 WHERE archived_at IS NOT NULL;
DROP TRIGGER native_task_priority_append;
CREATE TRIGGER native_task_priority_append AFTER INSERT ON native_tasks BEGIN
  UPDATE native_tasks SET priority_rank=CASE WHEN NEW.archived_at IS NOT NULL THEN 0
    ELSE (SELECT COALESCE(MAX(priority_rank),0)+1 FROM native_tasks WHERE id<>NEW.id AND archived_at IS NULL) END WHERE id=NEW.id;
  UPDATE native_task_order SET version=version+1 WHERE id=1;
END;
DROP TRIGGER native_task_priority_archive;
CREATE TRIGGER native_task_priority_archive AFTER UPDATE OF archived_at ON native_tasks
WHEN OLD.archived_at IS NOT NEW.archived_at BEGIN
  UPDATE native_tasks SET priority_rank=CASE WHEN NEW.archived_at IS NOT NULL THEN 0
    ELSE (SELECT COALESCE(MAX(priority_rank),0)+1 FROM native_tasks WHERE id<>NEW.id AND archived_at IS NULL) END WHERE id=NEW.id;
  UPDATE native_task_order SET version=version+1 WHERE id=1;
END;
UPDATE native_task_order SET version=version+1 WHERE id=1;

-- Only newly committed evidence triggers archival, never a migration-time sweep.
-- Both direct execution receipts and publication/observation receipts use this path.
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
