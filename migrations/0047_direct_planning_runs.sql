-- Existing planner deliveries remain owned by their original queue.
ALTER TABLE native_planning_runs ADD COLUMN force_request_id TEXT REFERENCES native_manual_starts(id);
CREATE INDEX native_forced_planning ON native_planning_runs(force_request_id) WHERE force_request_id IS NOT NULL;
