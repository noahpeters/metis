import {credentialLabel} from './credential-label.mjs';
import * as stylex from '@stylexjs/stylex';
import { Button, Panel, Section, Status, gap, layout } from '@from-trees/ui';
import { uiEvidenceRequired } from '../src/repository-adapters/ui-evidence.mjs';
import { dateTime, styles } from './workspace.jsx';

const seconds = ms => Math.round(ms / 1000) + 's';

export function AttemptPanel({ attempt, events, latest, busy, archived, post, onRework }) {
  const repository = attempt.result?.repository;
  const publication = repository?.publication;
  const publicationPending = ['queued', 'running'].includes(attempt.publication_job_state);
  const reviewUrl = publication?.receipt?.review?.url;
  const hasReview = reviewUrl?.startsWith('https://');
  const observed = publication?.observation;
  const recoverEvidence = publication?.reason === uiEvidenceRequired && publication.detail?.evidence?.stage;
  const options = () => ({ attempt_id: attempt.id, publication_id: crypto.randomUUID() });

  return <Panel title="Attempt details">
    <div id={'attempt-' + attempt.id} {...stylex.props(layout.stack, gap.md)}>
      <p {...stylex.props(styles.text)}><a href={attempt.url} {...stylex.props(styles.link)}>Attempt {attempt.id}</a></p>
      <p {...stylex.props(styles.text)}>{attempt.state} · queued {dateTime(attempt.queued_at)} · admitted {dateTime(attempt.execution_started_at)}</p>
      {attempt.error && <Status tone="warning">{attempt.error}</Status>}
      {!!attempt.result?.blockers?.length && <Status tone="warning">{attempt.result.blockers.join(' · ')}</Status>}
      {publication && <>
        <p {...stylex.props(styles.text)}>Repository publication: {publication.state}{publication.reason && ' · ' + publication.reason}</p>
        {observed && <p {...stylex.props(styles.text)}>Review: {observed.review.state} · checks: {observed.checks.state} · deployment: {observed.deployment.state}</p>}
        {publication.detail && <div {...stylex.props(styles.text)}>
          <p>{publication.detail.message}</p>
          {publication.detail.evidence?.code && <p>{[publication.detail.evidence.stage, publication.detail.evidence.code].filter(Boolean).join(' · ')}</p>}
          {publication.detail.whyAutomationStopped && <p>{publication.detail.whyAutomationStopped}</p>}
          {publication.detail.requiredAction && <p>{publication.detail.requiredAction}</p>}
        </div>}
        {publication.state === 'recovering' && <p {...stylex.props(styles.text)}>Automatic publication recovery</p>}
        {publicationPending && <p {...stylex.props(styles.text)}>Publication retry {attempt.publication_job_state}</p>}
        <div {...stylex.props(layout.row, layout.wrap, layout.alignCenter, gap.sm)}>
          {hasReview && <a href={reviewUrl} {...stylex.props(styles.link)}>Open submitted change</a>}
          {hasReview && latest && !publicationPending && <Button isDisabled={busy} onPress={() => post('observe', options())}>Refresh review status</Button>}
          {!archived && publication.state === 'blocked' && latest && publication.retryable !== false && !publicationPending &&
            <Button isDisabled={busy} onPress={() => post(recoverEvidence ? 'recover-evidence' : 'publish', options())}>{recoverEvidence ? 'Recover review evidence' : 'Retry publication'}</Button>}
          {!archived && publication.state === 'published' && repository.canRework && latest &&
            <Button isDisabled={busy} onPress={onRework}>Rework change</Button>}
        </div>
      </>}
      <AttemptRecovery recovery={attempt.recovery} />
      {attempt.credential_observation && <Section title="Credential checkout">
        <p {...stylex.props(styles.text)}>{credentialLabel(attempt.credential_observation)}</p>
        {attempt.credential_observation.waitMs != null && <>
          <p {...stylex.props(styles.text)}>Credential wait {seconds(attempt.credential_observation.waitMs)} · transport attempt {attempt.credential_observation.transportAttempt}/3 · phase recorded {Math.max(0, Math.round((Date.now() - attempt.credential_observation.updatedAt) / 1000))}s ago</p>
          {!attempt.credential_observation.endedAt && <p {...stylex.props(styles.text)}>{attempt.credential_observation.active ? 'Last known phase only; an old observation may be stale.' : 'Retained observation; checkout completion was not observed.'}</p>}
        </>}
      </Section>}
      {attempt.result?.credentialWait && <p {...stylex.props(styles.text)}>Recorded credential checkout: {attempt.result.credentialWait.outcome} · {seconds(attempt.result.credentialWait.waitMs)}</p>}
      <AttemptProgress attempt={attempt} />
      <p {...stylex.props(styles.text)}>{attempt.thread_id ? 'Codex thread: ' + attempt.thread_id : 'No Codex thread observed yet.'}</p>
      <p {...stylex.props(styles.text)}>Retained telemetry is diagnostic history; a thread ID does not preserve the workspace or session.</p>
      {!!events.length && <Section title="Attempt history" collapsible>
        <ol>{events.map(event => <li key={event.sequence}>{event.state} · {dateTime(event.created_at)}</li>)}</ol>
      </Section>}
      {attempt.result && <Section title="Saved execution result" collapsible>
        <pre {...stylex.props(styles.code)}>{JSON.stringify(attempt.result, null, 2)}</pre>
      </Section>}
    </div>
  </Panel>;
}

function AttemptProgress({ attempt }) {
  const observation = attempt.observed_progress;
  const progress = attempt.result?.executionProgress ?? observation?.executionProgress;
  if (!progress) return null;
  const age = observation && Math.max(0, Math.floor(Date.now() / 1000) - observation.updated_at);
  const active = progress.commands?.filter(command => command.status === 'running') ?? [];
  return <Section title={observation?.running ? 'Execution progress' : 'Retained execution progress'}>
    <div {...stylex.props(layout.stack, gap.sm)}>
      {observation && <p {...stylex.props(styles.text)}>Last observation {age}s ago{age > 15 && observation.running && ' · updates may be stale'}</p>}
      <p {...stylex.props(styles.text)}>{seconds(progress.elapsedMs)} CLI execution elapsed · {progress.idleMs == null ? 'unknown time' : seconds(progress.idleMs)} since last CLI event</p>
      <p {...stylex.props(styles.text)}>{active.length
        ? 'Reported running: ' + active.map(command => `${command.hint} (${seconds(command.elapsedMs)})`).join(', ')
        : 'Last CLI event: ' + (progress.lastEvent ?? 'not yet observed')}</p>
      <Section title="Command timeline and diagnostic output" collapsible>
        <p>CLI observations do not establish that required checks passed.</p>
        <ol>{progress.commands?.map((command, index) => <li key={index}>
          {command.hint} · {command.status} · began at {seconds(command.startedMs)} · duration {seconds(command.elapsedMs)}
          {command.outputTail && <pre {...stylex.props(styles.code)}>{command.outputTail}</pre>}
        </li>)}</ol>
        {!!progress.commandsTruncated && <p>{progress.commandsTruncated} older command observations omitted.</p>}
      </Section>
    </div>
  </Section>;
}

export function AttemptRecovery({ recovery }) {
  if (!recovery) return null;
  const mode = {resume_checkpoint:'Retry will restore the selected checkpoint, subject to restore validation.',start_fresh:'Retry will start fresh.',unknown:'Retry recovery is unknown.'};
  return <Section title="Execution recovery">
    <div {...stylex.props(layout.stack, gap.sm)}>
      <p>For a new execution retry after this attempt: {mode[recovery.retryMode]}</p>
      <p>Durable checkpoint: {recovery.checkpointStatus} · telemetry {recovery.telemetryRetained ? 'retained' : 'not observed'}</p>
      <p>Durable working tree recovery: {recovery.workingTree.replaceAll('_', ' ')} · session state: {recovery.sessionState.replaceAll('_', ' ')}</p>
      {recovery.checkpoint && <p>Selected checkpoint ({recovery.checkpointVerification === 'manifest_verified' ? 'manifest verified' : 'unverified'}): attempt {recovery.checkpoint.attemptId} · slice {recovery.checkpoint.executionSlice ?? 'unknown'} · recorded {dateTime(recovery.checkpoint.updatedAt)}</p>}
      {recovery.latestCheckpointAttempt && <p>Latest checkpoint collection: {recovery.latestCheckpointAttempt.status} · slice {recovery.latestCheckpointAttempt.executionSlice ?? 'unknown'} · started {dateTime(recovery.latestCheckpointAttempt.startedAtMs == null ? null : recovery.latestCheckpointAttempt.startedAtMs / 1000)} · ended {dateTime(recovery.latestCheckpointAttempt.endedAtMs == null ? null : recovery.latestCheckpointAttempt.endedAtMs / 1000)}</p>}
      <ul>{recovery.limitations.map(text => <li key={text}>{text}</li>)}</ul>
    </div>
  </Section>;
}
