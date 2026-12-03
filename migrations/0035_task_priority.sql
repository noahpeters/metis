-- Preserve the former default list order, including its rowid tie breaker.
ALTER TABLE native_tasks ADD COLUMN priority_rank INTEGER NOT NULL DEFAULT 0;
WITH ranked AS (
  SELECT id,ROW_NUMBER() OVER (ORDER BY created_at DESC,rowid DESC) AS rank FROM native_tasks
)
UPDATE native_tasks SET priority_rank=(SELECT rank FROM ranked WHERE ranked.id=native_tasks.id);
CREATE INDEX native_task_priority ON native_tasks(priority_rank);
CREATE TABLE native_task_order (
  id INTEGER PRIMARY KEY CHECK(id=1),
  version INTEGER NOT NULL DEFAULT 1,
  mutation_token TEXT
);
INSERT INTO native_task_order(id) VALUES(1);
-- Inserts are serialized by SQLite, so concurrent captures append distinctly.
CREATE TRIGGER native_task_priority_append AFTER INSERT ON native_tasks BEGIN
  UPDATE native_tasks SET priority_rank=(SELECT COALESCE(MAX(priority_rank),0)+1 FROM native_tasks WHERE id<>NEW.id) WHERE id=NEW.id;
  UPDATE native_task_order SET version=version+1 WHERE id=1;
END;
CREATE TRIGGER native_task_priority_delete AFTER DELETE ON native_tasks BEGIN
  UPDATE native_task_order SET version=version+1 WHERE id=1;
END;
-- Archival membership changes both the active queue and Ready eligibility.
CREATE TRIGGER native_task_priority_archive AFTER UPDATE OF archived_at ON native_tasks
WHEN OLD.archived_at IS NOT NEW.archived_at BEGIN
  UPDATE native_task_order SET version=version+1 WHERE id=1;
END;
