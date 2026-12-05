-- Keep manual continuation durable across queue redelivery and planner retries.
CREATE TABLE native_manual_starts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES native_tasks(id),
  requested_by TEXT NOT NULL,
  force_immediate INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','finished','stopped')),
  attempt_id TEXT REFERENCES native_task_attempts(id)
);
CREATE UNIQUE INDEX native_manual_start_pending ON native_manual_starts(task_id) WHERE state='pending';
-- A persistent blocker requires a fresh authorization after Unblock.
CREATE TRIGGER stop_blocked_manual_start AFTER UPDATE OF scheduling_blocker_json ON native_tasks
WHEN NEW.scheduling_blocker_json IS NOT NULL
BEGIN
  UPDATE native_manual_starts SET state='stopped' WHERE task_id=NEW.id AND state='pending';
END;
CREATE TRIGGER stop_revoked_manual_start AFTER UPDATE OF phase,archived_at ON native_tasks
WHEN NEW.phase!='ready' OR NEW.archived_at IS NOT NULL
BEGIN
  UPDATE native_manual_starts SET state='stopped' WHERE task_id=NEW.id AND state='pending';
END;
