-- The deployment and the execution claim write to the same D1 primary.
-- Triggers cover claims from the previous Worker during the first rollout.
CREATE TABLE runtime_release_hold (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  cleanup_failure TEXT
);
CREATE TABLE runtime_active_slices (
  attempt_id TEXT PRIMARY KEY REFERENCES standalone_tasks(id),
  slice INTEGER NOT NULL
);
-- Ready native work remains on the board. Standalone submissions use their
-- existing capacity response until the hold ends. Already accepted standalone
-- jobs keep their original queue delivery and are included in the drain.
CREATE TRIGGER runtime_hold_new_admissions BEFORE INSERT ON standalone_tasks
WHEN NEW.executor='codex' AND EXISTS (SELECT 1 FROM runtime_release_hold WHERE expires_at>unixepoch())
BEGIN
  SELECT RAISE(IGNORE);
END;

-- Adopt live calls and native runners still awaiting verified retirement.
INSERT INTO runtime_active_slices(attempt_id,slice)
SELECT s.id,COALESCE(a.rpc_execution_slice,0)
FROM standalone_tasks s LEFT JOIN native_task_attempts a ON a.id=s.id
WHERE s.executor='codex' AND (
  (s.state='running' AND s.execution_started_at IS NOT NULL)
  OR (a.id IS NOT NULL AND s.state IN ('failed','blocked')
    AND COALESCE(json_extract(s.result_json,'$.containerStopped'),0)<>1
    AND COALESCE(json_extract(s.result_json,'$.runnerRetired'),0)<>1)
);

CREATE TRIGGER runtime_defer_slice BEFORE UPDATE OF execution_started_at ON standalone_tasks
WHEN NEW.executor='codex' AND NEW.state='running'
  AND EXISTS (SELECT 1 FROM runtime_release_hold WHERE expires_at>unixepoch())
  AND EXISTS (SELECT 1 FROM native_task_attempts WHERE id=NEW.id)
  AND NOT EXISTS (SELECT 1 FROM runtime_active_slices active JOIN native_task_attempts a ON a.id=active.attempt_id
    WHERE active.attempt_id=NEW.id AND active.slice=COALESCE(a.rpc_execution_slice,0))
BEGIN
  SELECT RAISE(ABORT,'metis_runtime_deployment_hold');
END;
CREATE TRIGGER runtime_claim_slice AFTER UPDATE OF execution_started_at ON standalone_tasks
WHEN NEW.executor='codex' AND NEW.state='running'
BEGIN
  INSERT OR IGNORE INTO runtime_active_slices VALUES(NEW.id,
    COALESCE((SELECT rpc_execution_slice FROM native_task_attempts WHERE id=NEW.id),0));
END;

-- The outbox advances exactly one slice after the supervisor has verified
-- shutdown, Codex check-in and repository credential cleanup.
CREATE TRIGGER runtime_slice_boundary AFTER UPDATE OF rpc_execution_slice,rpc_retry_at ON native_task_attempts
WHEN OLD.rpc_retry_at IS NULL AND NEW.rpc_retry_at IS NOT NULL AND NEW.rpc_execution_slice=COALESCE(OLD.rpc_execution_slice,0)+1
BEGIN
  DELETE FROM runtime_active_slices WHERE attempt_id=NEW.id AND slice<NEW.rpc_execution_slice;
END;

CREATE TRIGGER runtime_finish_slice AFTER UPDATE OF state,result_json ON standalone_tasks
WHEN NEW.state IN ('completed','blocked','failed') AND (
  json_extract(NEW.result_json,'$.containerStopped')=1 OR json_extract(NEW.result_json,'$.runnerRetired')=1)
  AND EXISTS (SELECT 1 FROM runtime_active_slices WHERE attempt_id=NEW.id)
BEGIN
  -- An interrupted credential handoff during this drain fails this release.
  -- Retiring a lost runner never turns its credential return into a success.
  UPDATE runtime_release_hold SET cleanup_failure=COALESCE(cleanup_failure,NEW.id)
    WHERE expires_at>unixepoch() AND (
      json_extract(NEW.result_json,'$.credentialCheckin')='unconfirmed'
      OR (json_extract(NEW.result_json,'$.credentialCheckin') IS NOT 'confirmed'
        AND COALESCE(json_extract(NEW.result_json,'$.credentialWait.outcome'),'') NOT IN
          ('credential_pool_busy','credential_validation_failed','credential_reauthorization_required'))
      OR json_extract(NEW.result_json,'$.artifactsCredentialRevocation')='pending'
      OR (json_extract(NEW.result_json,'$.runnerRetired')=1
        AND COALESCE(json_extract(NEW.result_json,'$.containerStopped'),0)<>1));
  DELETE FROM runtime_active_slices WHERE attempt_id=NEW.id;
END;

CREATE VIEW runtime_release_pending AS
SELECT attempt_id FROM runtime_active_slices
UNION
SELECT s.id FROM standalone_tasks s WHERE s.executor='codex' AND s.state IN ('queued','running')
 AND NOT EXISTS (SELECT 1 FROM native_task_attempts WHERE id=s.id);
