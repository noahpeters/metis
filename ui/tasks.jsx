import {TaskAttachments} from './task-attachments.jsx';
import {TaskPriorityQueue} from './task-priority.jsx';
import { useEffect, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Badge, Button, TextArea, TextInput, MenuButton, Panel, Section, Select, SidePanel, Status, WorkspaceHeader, gap, layout } from '@from-trees/ui';
import { dateTime, InventoryTable, styles, Workspace } from './workspace.jsx';
import { TaskDialog, ReworkDialog, ForceRunDialog, ArchivalDialog, UnblockWithInstructionsDialog } from './task-dialogs.jsx';
import { AttemptPanel } from './task-attempt.jsx';
import { TaskBoard } from './task-board.jsx';
import { taskStateLabel, waitingReasonLabel } from './waiting-label.mjs';

const stateTone = state => ({ completed: 'success', blocked: 'warning', failed: 'danger' })[state] ?? 'neutral';
const stateColumn = { id: 'state', label: 'Status', kind: 'status', sortable: true, value: row => ({ label: taskStateLabel(row.state), tone: stateTone(row.state) }) };
const attemptColumns = [
  { id: 'attempt', label: 'Attempt', kind: 'text', fillWidth: true, value: row => row.id },
  stateColumn,
  { id: 'queued', label: 'Queued', kind: 'date', sortable: true, value: row => row.queued_at ? row.queued_at * 1000 : null },
  { id: 'started', label: 'Started', kind: 'date', sortable: true, value: row => row.execution_started_at ? row.execution_started_at * 1000 : null },
];

async function request(path = '', { body, signal } = {}) {
  const options = body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal } : { signal };
  const response = await fetch('/api/tasks' + path, options);
  const data = await response.json();
  if (!response.ok) throw Error(data.error?.message ?? 'Task request failed.');
  return data;
}

export function Tasks({ page = 'tasks' }) {
  const isBoard = page === 'operations';
  const [path, setPath] = useState(location.pathname);
  const [, , taskId, , attemptId] = path.split('/');
  const [snapshot, setSnapshot] = useState(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState(false);
  const mutating = useRef(false);
  const refresh = () => setRefreshKey(value => value + 1);

  useEffect(() => {
    const onPop = () => {
      if(location.pathname.split('/')[2]!==taskId)setSnapshot(null);
      setPath(location.pathname); setActionError(''); setDialog(null);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [taskId]);

  useEffect(() => {
    if (!taskId) return;
    const controller = new AbortController();
    let loading = false;
    const run = async () => {
      if (loading || mutating.current) return;
      loading = true;
      try {
        const options = { signal: controller.signal };
        const [{ tasks }, detail] = await Promise.all([request('', options), request('/' + taskId, options)]);
        if (!controller.signal.aborted) {
          setSnapshot({ tasks, detail });
          setLoadError('');
        }
      } catch (error) {
        if (!controller.signal.aborted) setLoadError(error.message);
      } finally { loading = false; }
    };
    void run();
    const timer = setInterval(() => { if (!document.hidden) void run(); }, 5000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [taskId, refreshKey, isBoard]);

  const detail = (snapshot?.detail?.task.id === taskId || String(snapshot?.detail?.task.number) === taskId) ? snapshot?.detail : null;
  const selectedAttempt = detail?.attempts.find(attempt => attempt.id === attemptId) ?? (!attemptId ? detail?.attempts[0] : null);

  useEffect(() => {
    if (attemptId && selectedAttempt?.id === attemptId) document.getElementById('attempt-' + attemptId)?.scrollIntoView({ block: 'start' });
  }, [attemptId, selectedAttempt?.id]);

  function navigate(next) {
    if (!isBoard && location.pathname !== next) history.pushState({}, '', next);
    // Reopening the same task after a list mutation must fetch its current
    // version before rendering actions that use optimistic concurrency.
    if(next.split('/')[2]!==taskId)setSnapshot(null);
    setPath(next);
    setLoadError('');
    setActionError('');
  }

  async function mutate(callback) {
    if (mutating.current) return;
    mutating.current = true;
    setBusy(true);
    setActionError('');
    try { return await callback(); }
    finally { mutating.current = false; setBusy(false); refresh(); }
  }

  const task = detail?.task;
  const post = (action, extra = {}) => request(`/${task.id}/${action}`, { body: { version: task.version, ...extra } });
  const act = (action, extra) => mutate(() => post(action, extra)).catch(error => setActionError(error.message));

  const archiveAction = row => ({id:row.archived_at?'restore':'archive',label:row.archived_at?'Restore':'Archive',disabled:busy,
    onAction:()=>setDialog({kind:'archival',task:row,requestId:crypto.randomUUID()})});
  const createTask = () => setDialog({ kind: 'new' });
  const closeTask = () => navigate(isBoard ? '/' : '/tasks');
  return <Workspace page={page}>
    <WorkspaceHeader title={isBoard ? "Operations" : "Tasks"} label="Task actions" level={1}
      primary={!isBoard && !taskId ? { id: 'new', label: 'New task', onAction: createTask } : undefined} />
    {isBoard && <TaskBoard refreshKey={refreshKey} onOpenTask={id => navigate('/tasks/' + id)} />}
    {!isBoard && <Panel title="Task queue">
      <div {...stylex.props(layout.stack, gap.md)}>
        {actionError && <Status tone="danger">{actionError}</Status>}
        <TaskPriorityQueue refreshKey={refreshKey} archiveAction={archiveAction} onOpenRow={row=>navigate('/tasks/'+row.id)} />
      </div>
    </Panel>}
    {taskId && <SidePanel title={task ? `#${task.number} ${task.title}` : 'Task'} size="workflow" open
      onOpenChange={open => { if (!open) closeTask(); }}
      headerActions={!isBoard && <Button onPress={createTask}>New task</Button>}>
      <div {...stylex.props(layout.stack, gap.lg)}>
        {!isBoard && <div><Button onPress={closeTask}>All tasks</Button></div>}
        {actionError && <Status tone="danger">{actionError}</Status>}
        {loadError && <Status tone="danger">{loadError} <Button onPress={refresh}>Retry</Button></Status>}
        {!detail && !loadError && <Status>Loading task…</Status>}
        {detail && <>
        <TaskOverview detail={detail} busy={busy} archiveAction={archiveAction(task)} onEdit={() => setDialog({ kind: 'edit', task })}
          onRevise={() => setDialog({ kind: 'revise-blocked', task, requestId: crypto.randomUUID() })} onForceRun={() => setDialog({kind:'force-run',task,attemptId:crypto.randomUUID()})} act={act} />
        {detail.rework_requests?.filter(q=>q.state==='queued').map(q=><Panel key={q.id} title="Queued rework">
          <p>{q.reason.replaceAll('_',' ')} · Request {q.id}</p>
          <p>{waitingReasonLabel(task.waiting_reason || 'scheduler', 'Waiting: ')}</p>
          <p>{q.instructions}</p>
          <p>Updates the existing review from attempt {q.target_attempt_id}.</p>
        </Panel>)}
        {detail.rework_requests?.filter(q=>q.state==='resolved').map(q=>{
          const proof=JSON.parse(q.resolution_json);
          return <Panel key={q.id} title="Merge conflicts resolved">
            <p><a href={proof.url}>Pull request #{proof.number}</a> contains the original change and {proof.targetRef} at {proof.base.slice(0,7)}.</p>
            <p>GitHub confirmed mergeability and passing checks on {proof.head.slice(0,7)}.</p>
          </Panel>;
        })}
        <TaskAttachments key={task.id + '-files'} taskId={task.id} archived={task.archived} />
        <TaskNotes key={task.id} taskId={task.id} />
        <Dependencies key={task.id + ':' + task.version} detail={detail} tasks={snapshot.tasks} busy={busy} act={act} />
        <Panel title="Execution attempts">
          {detail.attempts.length ? <InventoryTable label="Execution attempts" columns={attemptColumns} rows={detail.attempts}
            getRowId={row => row.id} getRowLabel={row => 'Attempt ' + row.id} onOpenRow={row => navigate(row.url)} />
            : <p {...stylex.props(styles.text)}>No execution attempts yet.</p>}
        </Panel>
        {!!detail.history?.length && <Panel title="Task history">
          <ol {...stylex.props(layout.stack, gap.sm)}>
            {detail.history.map(event => <li key={event.sequence}>
              {event.kind.replaceAll('_', ' ')} · {event.actor} · {dateTime(event.created_at)}
              {event.attempt_id && <> · Attempt {event.attempt_id}</>}
            </li>)}
          </ol>
        </Panel>}
        {attemptId && !selectedAttempt && <Status tone="warning">This execution attempt is unavailable.</Status>}
        {selectedAttempt && <AttemptPanel key={selectedAttempt.id} attempt={selectedAttempt}
          events={detail.events.filter(event => event.task_id === selectedAttempt.id)} latest={selectedAttempt === detail.attempts[0]}
          busy={busy || detail.rework_requests?.some(q=>q.state==='queued')} archived={!!task.archived_at} post={act} onRework={() => setDialog({ kind: 'rework', task, requestId: crypto.randomUUID() })} />}
        </>}
      </div>
    </SidePanel>}
    {dialog?.kind === 'archival' && <ArchivalDialog task={dialog.task} onClose={()=>setDialog(null)} onConfirm={()=>mutate(async()=>{
      await request('/'+dialog.task.id+'/'+(dialog.task.archived_at?'restore':'archive'),{body:{version:dialog.task.version,request_id:dialog.requestId}});
      setDialog(null);
    })} />}
    {dialog?.kind === 'rework' && <ReworkDialog onClose={() => setDialog(null)} onSave={fields => mutate(async () => {
      await request('/' + dialog.task.id + '/rework', { body: { ...fields, attempt_id: dialog.requestId, version: dialog.task.version } });
      setDialog(null);
      navigate('/tasks/' + dialog.task.id);
    })} />}
    {dialog?.kind === 'revise-blocked' && <UnblockWithInstructionsDialog task={dialog.task}
      onClose={() => setDialog(null)} onSave={(instructions,plan) => mutate(async () => {
        await request('/' + dialog.task.id + (dialog.task.archived_at?'/revise-held':'/unblock'), { body: {
          version: dialog.task.version, request_id: dialog.requestId, instructions, ...(plan&&{plan}),
        } });
        setDialog(null);
      })} />}
    {dialog?.kind === 'force-run' && <ForceRunDialog intakeRequired={dialog.task.intake_required} hasPlan={!!dialog.task.execution_plan} onClose={() => setDialog(null)} onConfirm={() => mutate(async () => {
      await request('/' + dialog.task.id + '/force-run', {body:{version:dialog.task.version, attempt_id:dialog.attemptId, confirmed:true}});
      setDialog(null);
    })} />}
    {dialog && ['new','edit'].includes(dialog.kind) && <TaskDialog task={dialog.task} onClose={() => setDialog(null)} onSave={fields => mutate(async () => {
      const editing = dialog.task;
      const result = await request(editing ? '/' + editing.id + '/edit' : '', { body: { ...fields, id: editing?.id ?? crypto.randomUUID(), version: editing?.version } });
      setDialog(null);
      navigate('/tasks/' + result.id);
    })} />}
  </Workspace>;
}

function TaskOverview({ detail, busy, archiveAction, onEdit, onRevise, onForceRun, act }) {
  const [reviewId,setReviewId]=useState(''),[head,setHead]=useState('');
  const [extraPaths,setExtraPaths]=useState(''),[reviewBase,setReviewBase]=useState('');
  useEffect(()=>{setReviewId('');setHead('');setExtraPaths('');setReviewBase('');},[detail.task.id,detail.attempts[0]?.id]);
  const { task, attempts, dependencies } = detail;
  const latest = attempts[0];
  const heldRecovery=Boolean(task.archived_at && latest?.error==='Cloud runtime: execution_timeout' &&
    latest.id===task.manual_unblocked_attempt_id && latest.result?.containerStopped &&
    latest.result?.credentialCheckin==='confirmed' && latest.result?.artifactsCredentialRevocation==='confirmed');
  const canRetry = ['blocked', 'failed'].includes(latest?.state) && latest?.result?.containerStopped === true;
  return <Panel title="Task details">
    <div {...stylex.props(layout.stack, gap.md)}>
      <div {...stylex.props(layout.row, layout.wrap, layout.alignCenter, gap.md)}>
        <Badge tone={stateTone(task.state)}>{taskStateLabel(task.state)}</Badge>
        {!!task.archived_at && <Badge>Archived</Badge>}
        <MenuButton label="Task actions" actions={[archiveAction]} />
        <span>Created by {task.created_by} · {dateTime(task.created_at)}</span>
      </div>
      <div {...stylex.props(layout.row, layout.wrap, gap.sm)}>
        {!task.archived_at && task.phase === 'draft' && <>
          <Button onPress={onEdit} isDisabled={busy}>Edit task</Button>
          <Button onPress={() => act('ready')} isDisabled={busy}>Mark ready</Button>
        </>}
        {!!task.archived_at && !task.recovered_review && (task.state==='plan_ready'||detail.history?.some(event=>event.kind==='held_brief_revised')) &&
          <Button onPress={onRevise} isDisabled={busy}>Revise held instructions</Button>}
        {!task.archived_at && ['blocked','failed'].includes(task.state) && <>
          <Button onPress={() => act('unblock', {request_id:crypto.randomUUID()})} isDisabled={busy}>Unblock</Button>
          <Button onPress={onRevise} isDisabled={busy}>Unblock with revised instructions</Button>
        </>}
        {!task.archived_at && !latest && task.phase !== 'cancelled' && <Button onPress={() => act('cancel')} isDisabled={busy}>Cancel task</Button>}
        {!task.archived_at && ['ready','plan_ready','queued_rework'].includes(task.state) && <Button onPress={onForceRun} isDisabled={busy}>Force Immediate Run</Button>}
        {!task.archived_at && ['ready','plan_ready'].includes(task.state) && (!latest || canRetry) && <Button variant="primary"
          onPress={() => act('start', { attempt_id: crypto.randomUUID() })}
          isDisabled={busy || dependencies.some(dep => dep.satisfied === 0)}>
          {task.intake_required && !task.execution_plan ? 'Plan and run task' : latest ? 'Retry cloud execution' : task.data.repositoryBinding ? 'Run and submit change' : 'Start cloud execution'}
        </Button>}
      </div>
      {task.recovered_review && <Section title="Recovered review">
        <a href={task.recovered_review.url}>{task.recovered_review.provider==='github'?'Open GitHub review':'Open Cabinitron review'}</a>
        <p>Attached by {task.recovered_review.actor} · {task.recovered_review.state.replaceAll('_',' ')} · {task.recovered_review.head}</p>
        {!!task.recovered_review.confirmedExtraPaths?.length && <div>Additional paths confirmed by {task.recovered_review.actor}<ul>{task.recovered_review.confirmedExtraPaths.map(path=><li key={path}><code>{path}</code></li>)}</ul></div>}
        {task.recovered_review.deployedRevision && <p>Deployed commit {task.recovered_review.deployedRevision}</p>}
      </Section>}
      {!task.archived_at && task.state==='blocked' && ((!latest && task.blocker?.tag==='blocked: planning') ||
        (['blocked','failed'].includes(latest?.state) && (latest?.result?.containerStopped||latest?.result?.runnerRetired))) && task.data.repositoryBinding &&
        task.data.repositoryBinding!=='cabinitron' && <Section title="Attach existing GitHub pull request" collapsible>
          <p>Include these two lines in the pull request description to identify the task and its current instructions.</p>
          <code>Métis task: https://metis.from-trees.com/tasks/{task.id}</code>
          <code>Métis brief SHA-256: {task.brief_sha256}</code>
          <TextInput label="GitHub pull request number" value={reviewId} onChange={e=>setReviewId(e.target.value.trim())} maxLength={10}/>
          <TextInput label="Reviewed GitHub commit" value={head} onChange={e=>setHead(e.target.value.trim())} maxLength={40}/>
          <Button isDisabled={busy||!/^[1-9]\d{0,9}$/.test(reviewId)||!/^[a-f0-9]{40}$/.test(head)}
            onPress={()=>act('attach-github-review',{review_number:Number(reviewId),review_head:head,...(latest&&{attempt_id:latest.id})})}>Verify and attach pull request</Button>
        </Section>}
      {(!task.archived_at||heldRecovery) && task.data.repositoryBinding==='cabinitron' &&
        (heldRecovery||['blocked','failed','in_review'].includes(task.state)||
          (latest?.id===task.manual_unblocked_attempt_id&&['ready','planning','plan_ready'].includes(task.state))) &&
        ['blocked','failed'].includes(latest?.state) && (latest?.result?.containerStopped||latest?.result?.runnerRetired) &&
        <Section title="Attach recovered Cabinitron review" collapsible>
          <p>Use the native review that links to this task and contains its saved changes. Métis checks the revision and tracks deployment.</p>
          <TextInput label="Native review ID" value={reviewId} onChange={e=>{setReviewId(e.target.value.trim());setExtraPaths('');}} maxLength={32}/>
          <TextInput label="Reviewed commit" value={head} onChange={e=>{setHead(e.target.value.trim());setExtraPaths('');}} maxLength={40}/>
          {(heldRecovery||['Cloud runtime: repository_checkpoint_conflict','Cloud runtime: repository_checkpoint_merge_conflict','Cloud runtime: execution_acceptance_ambiguous'].includes(latest.error)) &&
            <TextInput label="Reviewed base revision for a reconciled checkpoint" value={reviewBase} onChange={e=>setReviewBase(e.target.value.trim())} maxLength={40}/>}
          {heldRecovery && <p>The review description must include “Métis brief SHA-256: ” followed by the SHA-256 of the current instructions in UTF-8. Verification restores this task directly into review.</p>}
          <TextArea label="Additional reviewed files, if any (one repository-relative path per line)"
            value={extraPaths} onChange={e=>setExtraPaths(e.target.value)} />
          <Button isDisabled={busy||(heldRecovery&&!/^[a-f0-9]{40}$/.test(reviewBase))||!/^[a-f0-9]{32}$/.test(reviewId)||!/^[a-f0-9]{40}$/.test(head)}
            onPress={()=>act('attach-review',{...(heldRecovery&&{restore_with_review:true}),attempt_id:latest.id,review_id:reviewId,review_head:head,...(reviewBase&&{review_base:reviewBase}),confirmed_extra_paths:extraPaths.split('\n').filter(Boolean)})}>{heldRecovery?'Verify, restore and attach review':'Verify and attach review'}</Button>
        </Section>}
      {latest?.result?.runnerRetired === true && !canRetry && <p {...stylex.props(styles.text)}>
        The runner stopped and its execution slot is free. The attempt outcome is still unknown. Review the attempt before running this work again.
      </p>}
      {task.manual_unblocked_at && <p>Unblocked by {task.manual_unblocked_by} · {dateTime(task.manual_unblocked_at)}</p>}
      {task.waiting_reason && <p>{waitingReasonLabel(task.waiting_reason, 'Waiting: ')}</p>}
      {task.tags?.map(tag=><Status key={tag}>{tag}</Status>)}
      {task.blocker && <p role="status">{task.blocker.reason}. {task.blocker.required_intervention}</p>}
      {latest?.retry_at && task.state === 'retry_wait' && <p>Automatic retry after {dateTime(latest.retry_at)}</p>}
      <Section title="Instructions"><pre {...stylex.props(styles.code)}>{task.instructions}</pre></Section>
      <Section title="Task data" collapsible><pre {...stylex.props(styles.code)}>{JSON.stringify(task.data, null, 2)}</pre></Section>
    </div>
  </Panel>;
}

function Dependencies({ detail, tasks, busy, act }) {
  const { task, dependencies } = detail;
  const candidates = new Map(tasks.filter(row => row.id !== task.id).map(row => [row.id, row]));
  for (const dependency of dependencies) if (!candidates.has(dependency.id)) candidates.set(dependency.id, dependency);
  return <Panel title="Dependencies">
    {dependencies.length
      ? <ul>{dependencies.map(dep => <li key={dep.id}><a href={'/tasks/' + dep.id} {...stylex.props(styles.link)}>#{dep.number} {dep.title} · {dep.state}{dep.archived_at ? ' · Archived' + (dep.satisfied === 0 ? ' (unsatisfied prerequisite; restore separately)' : '') : ''}</a>{dep.parent_review_id && <> · <a href={'https://cabinitron.com/reviews?diff=' + dep.parent_review_id} {...stylex.props(styles.link)}>Parent diff</a></>}</li>)}</ul>
      : <p {...stylex.props(styles.text)}>No dependencies.</p>}
    {!task.archived_at && task.phase === 'draft' && <form {...stylex.props(layout.stack, gap.md)} onSubmit={event => {
      event.preventDefault();
      const selection = new FormData(event.currentTarget).getAll('dependencies');
      void act('dependencies', { dependencies: selection });
    }}>
      <Select label="Task dependencies" name="dependencies" multiple
        size={Math.min(6, Math.max(2, candidates.size))} defaultValue={dependencies.map(dep => dep.id)}>
        {[...candidates.values()].map(candidate => <option key={candidate.id} value={candidate.id}>#{candidate.number} {candidate.title} · {candidate.state}</option>)}
      </Select>
      <div><Button type="submit" isDisabled={busy}>Save dependencies</Button></div>
    </form>}
  </Panel>;
}


function TaskNotes({taskId}) {
  const [notes,setNotes]=useState([]);
  const [text,setText]=useState('');
  const [error,setError]=useState('');
  const [saving,setSaving]=useState(false);
  const pending=useRef(null);
  async function load(signal) {
    const rows=[];let after=0;
    do {
      const page=await request(`/${taskId}/notes?after=${after}`,{signal});
      rows.push(...page.notes);
      if(page.next===null)break;
      after=page.next;
    }while(true);
    if(!signal?.aborted)setNotes(rows);
  }
  useEffect(()=>{
    const controller=new AbortController();
    const refresh=()=>load(controller.signal).catch(e=>{if(!controller.signal.aborted)setError(e.message);});
    void refresh();const timer=setInterval(()=>{if(!document.hidden)void refresh();},5000);
    return ()=>{controller.abort();clearInterval(timer);};
  },[taskId]);
  return <Panel title="Task notes">
    <div {...stylex.props(layout.stack,gap.md)}>
      {error&&<Status tone="danger">{error}</Status>}
      <ol aria-label="Task notes" {...stylex.props(layout.stack,gap.md)}>
        {notes.map(note=><li key={note.sequence}>
          <p>{note.author_id} · {note.author_type} · {dateTime(note.created_at)}{note.attempt_id&&` · Attempt ${note.attempt_id}`}</p>
          <pre {...stylex.props(styles.code)}>{note.body}</pre>
        </li>)}
      </ol>
      <p>Comments persist across attempts. Posting a resolution does not Unblock the task. Plain text and Markdown are displayed as text.</p>
      <form {...stylex.props(layout.stack,gap.sm)} onSubmit={async event=>{
        event.preventDefault();if(saving||!text.trim())return;
        setSaving(true);setError('');
        // Preserve the request identity on ambiguous delivery; edits start a new comment.
        if(!pending.current||pending.current.body!==text)pending.current={body:text,request_id:crypto.randomUUID()};
        try{await request(`/${taskId}/notes`,{body:pending.current});pending.current=null;setText('');await load();}
        catch(e){setError(e.message);}finally{setSaving(false);}
      }}>
        <label>Comment<textarea aria-label="Comment" value={text} maxLength={10000} disabled={saving} onChange={event=>setText(event.target.value)} /></label>
        <div><Button type="submit" isDisabled={saving||!text.trim()}>Post comment</Button></div>
      </form>
    </div>
  </Panel>;
}
