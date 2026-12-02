-- Approval is durable queue intent. Recovery is separate from execution receipts.
ALTER TABLE native_tasks ADD COLUMN scheduling_state TEXT NOT NULL DEFAULT 'eligible' CHECK(scheduling_state IN ('eligible','retry_wait','blocked'));
ALTER TABLE native_tasks ADD COLUMN blocker_json TEXT;
ALTER TABLE native_tasks ADD COLUMN retry_at INTEGER;
ALTER TABLE native_tasks ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE native_tasks ADD COLUMN retry_started_at INTEGER;
ALTER TABLE native_tasks ADD COLUMN recovery_attempt_id TEXT;
ALTER TABLE native_tasks ADD COLUMN scheduler_checked_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE native_tasks ADD COLUMN queue_condition TEXT NOT NULL DEFAULT 'scheduler';
CREATE TABLE native_task_history (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES native_tasks(id),
  attempt_id TEXT,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  request_id TEXT UNIQUE,
  detail_json TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX native_schedule ON native_tasks(phase,scheduling_state,retry_at);
-- Preserve every existing terminal failure as an intervention-required blocker.
-- Operators must explicitly release these, even if a new policy would retry it.
UPDATE native_tasks SET scheduling_state='blocked',blocker_json=json_object(
  'reason','legacy_execution_requires_review','evidence','Existing blocked or failed attempt retained during scheduler migration',
  'intervention','Inspect the previous attempt and runner, resolve the condition, then Unblock',
  'attempt_id',(SELECT a.id FROM native_task_attempts a WHERE a.task_id=native_tasks.id ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1))
WHERE (SELECT s.state FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id WHERE a.task_id=native_tasks.id ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1) IN ('blocked','failed')
OR (SELECT json_extract(s.result_json,'$.repository.publication.state') FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id WHERE a.task_id=native_tasks.id ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1)='blocked'
OR EXISTS (SELECT 1 FROM repository_publication_jobs j WHERE j.state='blocked' AND j.attempt_id=(SELECT a.id FROM native_task_attempts a WHERE a.task_id=native_tasks.id ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1));
UPDATE native_tasks SET recovery_attempt_id=json_extract(blocker_json,'$.attempt_id') WHERE scheduling_state='blocked';
INSERT INTO native_task_history(task_id,attempt_id,kind,actor,detail_json)
SELECT id,json_extract(blocker_json,'$.attempt_id'),'blocked','migration:0028',blocker_json FROM native_tasks WHERE scheduling_state='blocked';
-- Publication RPCs use the same durable retry policy and preserve job identity.
ALTER TABLE repository_publication_jobs ADD COLUMN sent_at INTEGER;
