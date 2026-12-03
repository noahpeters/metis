-- Archival is independent of lifecycle and retains every task relationship.
ALTER TABLE native_tasks ADD COLUMN archived_at INTEGER;
ALTER TABLE native_tasks ADD COLUMN archived_by TEXT;
CREATE INDEX native_tasks_archival ON native_tasks(archived_at,created_at);
