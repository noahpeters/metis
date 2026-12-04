-- Requests reserve identity, not execution capacity. Existing attempts are immutable history.
CREATE TABLE native_rework_requests (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES native_tasks(id),
  target_attempt_id TEXT NOT NULL REFERENCES native_task_attempts(id),
  target_json TEXT NOT NULL,
  repository_authority_json TEXT,
  reason TEXT NOT NULL CHECK(reason IN ('fix_issues','resolve_conflicts','refresh_base')),
  instructions TEXT NOT NULL,
  execution_instructions TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','dispatched')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  dispatched_at INTEGER
);
CREATE UNIQUE INDEX native_rework_pending ON native_rework_requests(task_id) WHERE state='queued';
ALTER TABLE native_task_attempts ADD COLUMN rework_target_json TEXT;
