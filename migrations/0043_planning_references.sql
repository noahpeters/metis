-- Store one dependency snapshot per planning run. Attempt rows only carry its ID.
ALTER TABLE native_planning_runs ADD COLUMN references_json TEXT;
ALTER TABLE native_tasks ADD COLUMN reference_plan_id TEXT REFERENCES native_planning_runs(id);
ALTER TABLE native_task_attempts ADD COLUMN reference_plan_id TEXT REFERENCES native_planning_runs(id);

CREATE TRIGGER native_attempt_references AFTER INSERT ON native_task_attempts
BEGIN
  UPDATE native_task_attempts SET reference_plan_id=(
    SELECT reference_plan_id FROM native_tasks WHERE id=NEW.task_id AND execution_plan IS NOT NULL
  ) WHERE id=NEW.id;
END;
