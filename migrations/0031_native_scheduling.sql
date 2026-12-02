-- Ready is durable scheduling intent. Existing terminal blockers stay terminal.
ALTER TABLE native_tasks ADD COLUMN scheduling_blocker_json TEXT;
ALTER TABLE native_tasks ADD COLUMN scheduling_wait TEXT;
ALTER TABLE native_tasks ADD COLUMN scheduling_retry_at INTEGER;
ALTER TABLE native_tasks ADD COLUMN scheduling_failure_since INTEGER;
ALTER TABLE native_tasks ADD COLUMN scheduling_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE native_task_attempts ADD COLUMN retry_at INTEGER;
ALTER TABLE native_task_attempts ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE native_task_attempts ADD COLUMN recovery_started_at INTEGER;
ALTER TABLE native_task_attempts ADD COLUMN rpc_retry_at INTEGER;
ALTER TABLE native_task_attempts ADD COLUMN rpc_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE native_task_attempts ADD COLUMN rpc_failure_since INTEGER;
ALTER TABLE native_task_attempts ADD COLUMN rpc_execution_slice INTEGER;
ALTER TABLE native_task_attempts ADD COLUMN runner_stop_checked_at INTEGER;
ALTER TABLE repository_publication_jobs ADD COLUMN retry_at INTEGER;
ALTER TABLE repository_publication_jobs ADD COLUMN failure_since INTEGER;
ALTER TABLE repository_publication_jobs ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE repository_publication_jobs ADD COLUMN sent_at INTEGER;
CREATE TABLE native_task_history (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES native_tasks(id),
  attempt_id TEXT,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TRIGGER native_blocker_history AFTER UPDATE OF state ON standalone_tasks
WHEN NEW.state IN ('blocked','failed') AND NEW.state<>OLD.state
BEGIN
  INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json)
  SELECT task_id,NEW.id,'execution_stopped','runtime',json_object('reason',NEW.error,'evidence',json(NEW.result_json),'intervention','Inspect the attempt, resolve the condition, then Unblock. An unknown runner must be retired before another attempt.')
  FROM native_task_attempts WHERE id=NEW.id;
END;
CREATE INDEX native_history_task ON native_task_history(task_id,sequence);

-- Preserve and inventory old blockers; never reinterpret them as retryable.
INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json)
SELECT a.task_id,s.id,'legacy_blocker_preserved','migration',
  json_object('reason',s.error,'evidence',json(s.result_json),'required_intervention','Inspect and resolve the historical condition, then explicitly Unblock.')
FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id
WHERE s.state IN ('blocked','failed');
