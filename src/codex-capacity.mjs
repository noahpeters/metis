export function codexCapacity(env) {
  if(env.NATIVE_TASK_PLANNING==='required')return 1;
  const capacity=Number(env.NATIVE_CODEX_CAPACITY??1);
  return Number.isSafeInteger(capacity)&&capacity>=1&&capacity<=16?capacity:1;
}

export const FORCE_RUNNER_LIMIT=3;
// Keep an uncertain shutdown charged to the pool that actually ran it.
const activeImplementation = `(s.state IN ('queued','running') OR (a.id IS NOT NULL
  AND s.state IN ('blocked','failed') AND COALESCE(json_extract(s.result_json,'$.containerStopped'),0)<>1
  AND COALESCE(json_extract(s.result_json,'$.runnerRetired'),0)<>1))`;
export const codexCapacityAvailableSQL=`(SELECT COUNT(*) FROM standalone_tasks s
  LEFT JOIN native_task_attempts a ON a.id=s.id WHERE s.executor='codex' AND s.verification IS NOT 'intake_plan_v1'
  AND COALESCE(a.force_immediate,0)=0 AND ${activeImplementation}) < ?`;

// A pending request retains its slot between planning and implementation.
// UNION also covers a stopped request whose original planning runner still lives.
export const forceCapacityAvailableSQL=`(SELECT COUNT(*) FROM (
  SELECT m.task_id FROM native_manual_starts m WHERE m.state='pending' AND m.force_immediate=1
    AND m.rowid<COALESCE((SELECT own.rowid FROM native_manual_starts own
      WHERE own.task_id=t.id AND own.state='pending' AND own.force_immediate=1),9223372036854775807)
  UNION SELECT p.task_id FROM native_planning_runs p JOIN standalone_tasks s ON s.id=p.id
    WHERE p.force_request_id IS NOT NULL AND (s.state IN ('queued','running')
      OR EXISTS(SELECT 1 FROM runtime_active_slices active WHERE active.attempt_id=p.id))
  UNION SELECT a.task_id FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id
    WHERE a.force_immediate=1 AND ${activeImplementation}
) reserved) < ?`;

export const pendingForceSQL=`EXISTS(SELECT 1 FROM native_manual_starts m WHERE m.task_id=t.id
  AND m.force_immediate=1 AND m.state='pending')`;
