ALTER TABLE native_tasks ADD COLUMN execution_plan TEXT;
ALTER TABLE native_tasks ADD COLUMN planning_run_id TEXT;
ALTER TABLE native_tasks ADD COLUMN planning_retry_at INTEGER;
ALTER TABLE native_tasks ADD COLUMN planning_failure_since INTEGER;
ALTER TABLE native_tasks ADD COLUMN planning_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE native_task_attempts ADD COLUMN execution_plan TEXT;

CREATE TABLE native_planning_runs (
  id TEXT PRIMARY KEY REFERENCES standalone_tasks(id),
  task_id TEXT NOT NULL REFERENCES native_tasks(id),
  context_json TEXT NOT NULL,
  delivery_until INTEGER,
  delivery_token TEXT,
  sent_at INTEGER
);
CREATE INDEX native_planning_by_task ON native_planning_runs(task_id);

-- Attempt records freeze the published plan even across a retry or a later edit.
CREATE TRIGGER native_attempt_plan AFTER INSERT ON native_task_attempts
BEGIN
  UPDATE native_task_attempts SET execution_plan=(SELECT execution_plan FROM native_tasks WHERE id=NEW.task_id) WHERE id=NEW.id;
END;
CREATE TRIGGER invalidate_edited_task_plan AFTER UPDATE OF title,instructions,data_json,phase ON native_tasks
WHEN OLD.title!=NEW.title OR OLD.instructions!=NEW.instructions OR OLD.data_json!=NEW.data_json OR OLD.phase!=NEW.phase
BEGIN
  UPDATE native_tasks SET execution_plan=NULL,planning_run_id=NULL,planning_failures=0,planning_failure_since=NULL,planning_retry_at=NULL WHERE id=NEW.id;
END;
CREATE TRIGGER invalidate_rework_plan AFTER INSERT ON native_rework_requests
BEGIN
  UPDATE native_tasks SET execution_plan=NULL,planning_run_id=NULL,planning_failures=0,planning_failure_since=NULL,planning_retry_at=NULL WHERE id=NEW.task_id;
END;
