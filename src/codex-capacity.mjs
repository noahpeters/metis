export function codexCapacity(env) {
  const capacity=Number(env.NATIVE_CODEX_CAPACITY??1);
  return Number.isSafeInteger(capacity)&&capacity>=1&&capacity<=16?capacity:1;
}

export const FORCE_RUNNER_LIMIT=3;
// Ambiguous native shutdowns continue to reserve capacity until verified.
export const codexCapacityAvailableSQL=`(SELECT COUNT(*) FROM standalone_tasks
  WHERE executor='codex' AND (state IN ('queued','running') OR (
    id IN (SELECT id FROM native_task_attempts) AND state IN ('blocked','failed')
    AND COALESCE(json_extract(result_json,'$.containerStopped'),0)<>1
    AND COALESCE(json_extract(result_json,'$.runnerRetired'),0)<>1))) < ?`;

// Immediate runs use a larger admission ceiling, with the same runner accounting.
export const forceCapacityAvailableSQL=codexCapacityAvailableSQL;
