import {validateChangeSet} from './repository-adapters/contract.mjs';

// This selector governs both retry admission and its read-only status projection.
// inclusive describes a prospective retry after the displayed attempt.
export function checkpointSelectionSQL({current='current',inclusive=false,projection='prior.id'}={}) {
  const boundary=inclusive?'<=':'<';
  const record="CASE WHEN json_valid(record.value) THEN record.value ELSE '{}' END";
  // A running continuation carries the previous completed slice's immutable manifest.
  const slice="json_extract("+record+",'$.slice')";
  const savedSlice=`CASE json_extract(${record},'$.state') WHEN 'checkpointed' THEN ${slice}
    WHEN 'running' THEN CASE WHEN ${slice}>0 THEN ${slice}-1 END END`;
  const safeProjection=projection.replaceAll('record.value',record);
  return `SELECT ${safeProjection} FROM native_task_attempts prior
    JOIN standalone_tasks run ON run.id=prior.id
    JOIN repository_records record ON record.key='execution:'||prior.id
    WHERE prior.task_id=${current}.task_id AND prior.rowid${boundary}${current}.rowid
      ${inclusive?'':`AND ${current}.rework_reason IS NULL`} AND prior.rework_reason IS NULL
      AND run.state IN ('blocked','failed') AND (json_extract(run.result_json,'$.containerStopped')=1 OR (
        run.error='Cloud runtime: execution_acceptance_ambiguous'
        AND json_extract(run.result_json,'$.runnerRetired')=1
        AND json_extract(run.result_json,'$.containerStopVerifiedBy')='runtime_reconciliation'
        AND json_type(${record},'$.slice')='integer' AND ${slice}>=0
        AND NOT EXISTS (SELECT 1 FROM repository_publication_jobs j WHERE j.attempt_id=prior.id)
        AND EXISTS (SELECT 1 FROM repository_records marker
          WHERE marker.key='checkpoint:'||prior.id||':'||(${savedSlice})
            AND CASE WHEN json_valid(marker.value) THEN json_extract(marker.value,'$.status')='saved'
              AND json_extract(marker.value,'$.executionSlice')=(${savedSlice}) END)))
      AND ((json_extract(${record},'$.state') IN ('blocked','failed','checkpointed') AND json_type(${record},'$.changeSet')='object')
        OR (json_extract(${record},'$.state')='running' AND json_type(${record},'$.previousCheckpoint')='object'))
      AND NOT EXISTS (
        SELECT 1 FROM native_task_attempts intervening JOIN standalone_tasks outcome ON outcome.id=intervening.id
        WHERE intervening.task_id=${current}.task_id AND intervening.rowid>prior.rowid AND intervening.rowid${boundary}${current}.rowid
          AND (outcome.state='completed' OR (
            outcome.state='blocked' AND (
              outcome.error='Cloud runtime: repository_checkpoint_merge_conflict'
              OR (outcome.error='Cloud runtime: repository_checkpoint_conflict' AND EXISTS (
                SELECT 1 FROM native_task_attempts later JOIN repository_records started ON started.key='execution:'||later.id
                WHERE later.task_id=intervening.task_id AND later.rowid>intervening.rowid AND later.rowid${boundary}${current}.rowid
              ))
            )
            AND json_extract(outcome.result_json,'$.containerStopped')=1
          ))
      ) ORDER BY prior.rowid DESC LIMIT 1`;
}

export const recoveryCandidateSQL=checkpointSelectionSQL({current:'a',inclusive:true,projection:`json_object(
  'attemptId',prior.id,'executionSlice',CASE WHEN json_extract(record.value,'$.state')='running'
    THEN CASE WHEN json_extract(record.value,'$.slice')>0 THEN json_extract(record.value,'$.slice')-1 END
    ELSE json_extract(record.value,'$.slice') END,
  'updatedAt',CASE WHEN json_extract(record.value,'$.state')='running' THEN (
    SELECT marker.updated_at FROM repository_records marker
    WHERE marker.key='checkpoint:'||prior.id||':'||(json_extract(record.value,'$.slice')-1)
      AND CASE WHEN json_valid(marker.value) THEN json_extract(marker.value,'$.status')='saved' END
  ) ELSE record.updated_at END,
  'snapshot',json_extract(record.value,'$.snapshot'),
  'changeSet',CASE WHEN json_extract(record.value,'$.state')='running' THEN json_extract(record.value,'$.previousCheckpoint') ELSE json_extract(record.value,'$.changeSet') END)`});

export function executionRecovery({state,result,observed_progress,execution_record,checkpoint,candidate,evidence}) {
  const telemetryRetained=Boolean(result?.threadId||result?.executionProgress||observed_progress);
  const stopped=result?.containerStopped===true;
  const terminal=['blocked','failed'].includes(state);
  const reset=stopped&&evidence?.checkpointConflict;
  const uncertain=!reset&&(evidence?.invalidRecord||evidence?.sourcePresent||checkpoint?.status==='started'||checkpoint?.status==='saved');
  let verified=false;
  if(candidate)try{validateChangeSet(candidate.changeSet,candidate.snapshot);verified=true;}catch{}
  const retired=result?.runnerRetired===true&&result.containerStopVerifiedBy==='runtime_reconciliation';
  const checkpointStatus=verified?'available':candidate||uncertain?'unknown':'missing';
  const retryMode=!terminal||!(stopped||(retired&&verified))||checkpointStatus==='unknown'?'unknown':candidate?'resume_checkpoint':'start_fresh';
  const limitations=[
    'Telemetry and thread IDs do not establish recoverability.',
    'Model session state, running processes and installed dependencies are not checkpointed; execution uses a new workspace and session.',
    'Only source changes included in the selected checkpoint can be restored. Later edits may be lost.',
  ];
  if(candidate)limitations.push('Restore still validates source, base files and stored content; conflicts or unavailable content can block recovery.');
  if(!stopped&&retired)limitations.push('The runtime verified retirement. The earlier execution outcome remains unresolved.');
  else if(!stopped)limitations.push('Runner shutdown is not confirmed; retry readiness is unknown.');
  return {
    telemetryRetained,checkpointStatus,retryMode,
    checkpointVerification:verified?'manifest_verified':'not_verified',
    workingTree:checkpointStatus==='available'?'checkpointed_source_only':checkpointStatus==='missing'?'not_preserved':'unknown',
    sessionState:'not_preserved',
    checkpoint:candidate?{attemptId:candidate.attemptId,executionSlice:candidate.executionSlice,updatedAt:candidate.updatedAt}:null,
    latestCheckpointAttempt:checkpoint??null,
    executionRecordPresent:Boolean(execution_record),limitations,
  };
}
