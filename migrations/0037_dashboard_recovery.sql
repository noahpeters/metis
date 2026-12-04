-- Immutable recovery outcomes, captured with the authoritative state transition.
-- Historical charts derive the same cohort from retained events and retries.
CREATE TRIGGER native_recovery_outcome AFTER UPDATE OF state ON standalone_tasks
WHEN OLD.state<>NEW.state AND NEW.state IN ('completed','blocked','failed')
BEGIN
  INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json)
  SELECT a.task_id,a.id,'recovery_outcome','runtime',json_object('state',NEW.state)
  FROM native_task_attempts a WHERE a.id=NEW.id AND (
    EXISTS (SELECT 1 FROM native_task_history h WHERE h.attempt_id=a.id AND h.kind='receipt_retry_scheduled')
    OR (SELECT s.state FROM native_task_attempts prior JOIN standalone_tasks s ON s.id=prior.id
        WHERE prior.task_id=a.task_id AND (prior.created_at<a.created_at OR (prior.created_at=a.created_at AND prior.rowid<a.rowid))
        ORDER BY prior.created_at DESC,prior.rowid DESC LIMIT 1) IN ('blocked','failed'));
END;
CREATE INDEX native_history_metric ON native_task_history(kind,attempt_id);
