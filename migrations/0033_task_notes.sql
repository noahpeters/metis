-- Append-only conversation, deliberately independent of brief versions and attempts.
CREATE TABLE native_task_notes (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES native_tasks(id),
  attempt_id TEXT REFERENCES native_task_attempts(id),
  author_id TEXT NOT NULL,
  author_type TEXT NOT NULL CHECK(author_type IN ('human','agent','automation')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  request_id TEXT NOT NULL,
  body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 10000),
  UNIQUE(task_id,author_id,request_id)
);
CREATE INDEX native_task_notes_order ON native_task_notes(task_id,sequence);
-- Private bearer grants are never returned by task/detail/history APIs.
CREATE TABLE native_task_note_grants (
  attempt_id TEXT PRIMARY KEY REFERENCES native_task_attempts(id),
  token TEXT NOT NULL UNIQUE
);
CREATE TRIGGER native_task_notes_no_update BEFORE UPDATE ON native_task_notes BEGIN SELECT RAISE(ABORT,'Notes are immutable'); END;
CREATE TRIGGER native_task_notes_no_delete BEFORE DELETE ON native_task_notes BEGIN SELECT RAISE(ABORT,'Notes are immutable'); END;
