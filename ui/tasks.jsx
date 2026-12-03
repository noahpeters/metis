import { useEffect, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Badge, Button, MenuButton, Panel, Section, Select, SidePanel, Status, TextInput, WorkspaceHeader, gap, layout } from '@from-trees/ui';
import { dateTime, InventoryTable, styles, Workspace } from './workspace.jsx';
import { TaskDialog, ReworkDialog, ForceRunDialog, ArchivalDialog, UnblockWithInstructionsDialog } from './task-dialogs.jsx';
import { AttemptPanel } from './task-attempt.jsx';
import { TaskBoard } from './task-board.jsx';
import { waitingReasonLabel } from './waiting-label.mjs';

const states = ['draft', 'ready', 'queued', 'running', 'retry_wait', 'completed', 'blocked', 'failed', 'cancelled'];
const stateTone = state => ({ completed: 'success', blocked: 'warning', failed: 'danger' })[state] ?? 'neutral';
const stateFilter = [{ id: 'state', label: 'Status', options: states.map(value => ({ value, label: value })) }];
const stateColumn = { id: 'state', label: 'Status', kind: 'status', sortable: true, filterValue: row => row.state, value: row => ({ label: row.state + (row.archived_at ? ' · Archived' : ''), tone: stateTone(row.state) }) };
const taskColumns = [
  { id: 'title', label: 'Task', kind: 'text', sortable: true, fillWidth: true, value: row => `#${row.number} ${row.title}` },
  stateColumn,
  { id: 'waiting', label: 'Waiting for', kind: 'text', value: row => waitingReasonLabel(row.waiting_reason) },
  { id: 'repository', label: 'Repository binding', kind: 'text', sortable: true, value: row => row.data.repositoryBinding ?? 'Standalone' },
  { id: 'created', label: 'Created', kind: 'date', sortable: true, value: row => row.created_at ? row.created_at * 1000 : null },
];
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
  const [queueSnapshot, setQueueSnapshot] = useState(null);
  const [search, setSearch] = useState('');
  const [repositoryFilter, setRepositoryFilter] = useState('');
  const [archivalFilter, setArchivalFilter] = useState('unarchived');
  const [refreshKey, setRefreshKey] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState(false);
  const mutating = useRef(false);
  const refresh = () => setRefreshKey(value => value + 1);

  useEffect(() => {
    const onPop = () => { setPath(location.pathname); setActionError(''); setDialog(null); };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    if (isBoard && !taskId) return;
    const controller = new AbortController();
    let loading = false;
    const run = async () => {
      if (loading || mutating.current) return;
      loading = true;
      try {
        const options = { signal: controller.signal };
        const binding = taskId ? '' : repositoryFilter;
        const params=new URLSearchParams({archival:archivalFilter});
        if(binding)params.set('repositoryBinding',binding);
        if(!taskId&&search.trim())params.set('q',search.trim());
        const query=params.size?'?'+params.toString():'';
        const [{ tasks, limit, bindings }, detail] = await Promise.all([request(query, options), taskId ? request('/' + taskId, options) : null]);
        if (!controller.signal.aborted) {
          setSnapshot({ tasks, detail });
          if (!isBoard && (!taskId || (!repositoryFilter && !search))) setQueueSnapshot({ tasks, limit, bindings, binding, search, archival:archivalFilter });
          setLoadError('');
        }
      } catch (error) {
        if (!controller.signal.aborted) setLoadError(error.message);
      } finally { loading = false; }
    };
    void run();
    const timer = setInterval(() => { if (!document.hidden) void run(); }, 5000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [taskId, repositoryFilter, search, archivalFilter, refreshKey, isBoard]);

  const detail = (snapshot?.detail?.task.id === taskId || String(snapshot?.detail?.task.number) === taskId) ? snapshot?.detail : null;
  const selectedAttempt = detail?.attempts.find(attempt => attempt.id === attemptId) ?? (!attemptId ? detail?.attempts[0] : null);

  useEffect(() => {
    if (attemptId && selectedAttempt?.id === attemptId) document.getElementById('attempt-' + attemptId)?.scrollIntoView({ block: 'start' });
  }, [attemptId, selectedAttempt?.id]);

  function navigate(next) {
    if (!isBoard && location.pathname !== next) history.pushState({}, '', next);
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
        <TextInput label="Find task by number or title" value={search} onChange={event => setSearch(event.target.value)} />
        <Select label="Archive filter" value={archivalFilter} onChange={event=>setArchivalFilter(event.target.value)}>
          <option value="unarchived">Active</option><option value="archived">Archived</option><option value="all">All</option>
        </Select>
        <p>Active includes all unarchived tasks, regardless of status.</p>
        {actionError && <Status tone="danger">{actionError}</Status>}
        <Select label="Filter by repository binding" value={repositoryFilter} onChange={event => setRepositoryFilter(event.target.value)}>
          <option value="">All repository bindings</option>
          <option value="-">Standalone tasks</option>
          {(queueSnapshot?.bindings ?? []).map(binding => <option key={binding} value={binding}>{binding}</option>)}
        </Select>
        <InventoryTable label="Tasks" columns={taskColumns} rows={queueSnapshot?.binding === repositoryFilter && queueSnapshot.search === search && queueSnapshot.archival === archivalFilter ? queueSnapshot.tasks : null} filters={stateFilter}
          error={!taskId ? loadError || undefined : undefined} onRetry={refresh} getRowId={row => row.id}
          rowActions={row => [archiveAction(row)]} getRowLabel={row => `#${row.number} ${row.title}`} onOpenRow={row => navigate('/tasks/' + row.id)} />
        {queueSnapshot?.binding === repositoryFilter && queueSnapshot.search === search && queueSnapshot.archival === archivalFilter && queueSnapshot.tasks.length >= queueSnapshot.limit && <p>Showing the latest {queueSnapshot.limit} matching tasks.</p>}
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
          busy={busy} archived={!!task.archived_at} post={act} onRework={() => setDialog({ kind: 'rework', task })} />}
        </>}
      </div>
    </SidePanel>}
    {dialog?.kind === 'archival' && <ArchivalDialog task={dialog.task} onClose={()=>setDialog(null)} onConfirm={()=>mutate(async()=>{
      await request('/'+dialog.task.id+'/'+(dialog.task.archived_at?'restore':'archive'),{body:{version:dialog.task.version,request_id:dialog.requestId}});
      setDialog(null);
    })} />}
    {dialog?.kind === 'rework' && <ReworkDialog onClose={() => setDialog(null)} onSave={fields => mutate(async () => {
      await request('/' + dialog.task.id + '/rework', { body: { ...fields, attempt_id: crypto.randomUUID(), version: dialog.task.version } });
      setDialog(null);
      navigate('/tasks/' + dialog.task.id);
    })} />}
    {dialog?.kind === 'revise-blocked' && <UnblockWithInstructionsDialog task={dialog.task}
      onClose={() => setDialog(null)} onSave={instructions => mutate(async () => {
        await request('/' + dialog.task.id + '/unblock', { body: {
          version: dialog.task.version, request_id: dialog.requestId, instructions,
        } });
        setDialog(null);
      })} />}
    {dialog?.kind === 'force-run' && <ForceRunDialog onClose={() => setDialog(null)} onConfirm={() => mutate(async () => {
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
  const { task, attempts, dependencies } = detail;
  const latest = attempts[0];
  const canRetry = ['blocked', 'failed'].includes(latest?.state) && latest?.result?.containerStopped === true;
  return <Panel title="Task details">
    <div {...stylex.props(layout.stack, gap.md)}>
      <div {...stylex.props(layout.row, layout.wrap, layout.alignCenter, gap.md)}>
        <Badge tone={stateTone(task.state)}>{task.state}</Badge>
        {!!task.archived_at && <Badge>Archived</Badge>}
        <MenuButton label="Task actions" actions={[archiveAction]} />
        <span>Created by {task.created_by} · {dateTime(task.created_at)}</span>
      </div>
      <div {...stylex.props(layout.row, layout.wrap, gap.sm)}>
        {!task.archived_at && task.phase === 'draft' && <>
          <Button onPress={onEdit} isDisabled={busy}>Edit task</Button>
          <Button onPress={() => act('ready')} isDisabled={busy}>Mark ready</Button>
        </>}
        {!task.archived_at && ['blocked','failed'].includes(task.state) && <>
          <Button onPress={() => act('unblock', {request_id:crypto.randomUUID()})} isDisabled={busy}>Unblock</Button>
          <Button onPress={onRevise} isDisabled={busy}>Unblock with revised instructions</Button>
        </>}
        {!task.archived_at && !latest && task.phase !== 'cancelled' && <Button onPress={() => act('cancel')} isDisabled={busy}>Cancel task</Button>}
        {!task.archived_at && task.state === 'ready' && <Button onPress={onForceRun} isDisabled={busy}>Force Immediate Run</Button>}
        {!task.archived_at && task.state === 'ready' && (!latest || canRetry) && <Button variant="primary"
          onPress={() => act('start', { attempt_id: crypto.randomUUID() })}
          isDisabled={busy || dependencies.some(dep => dep.satisfied === 0 || dep.state !== 'completed')}>
          {latest ? 'Retry cloud execution' : task.data.repositoryBinding ? 'Run and submit change' : 'Start cloud execution'}
        </Button>}
      </div>
      {latest?.result?.runnerRetired === true && !canRetry && <p {...stylex.props(styles.text)}>
        The runner stopped and its execution slot is free. The attempt outcome is still unknown. Review the attempt before running this work again.
      </p>}
      {task.manual_unblocked_at && <p>Unblocked by {task.manual_unblocked_by} · {dateTime(task.manual_unblocked_at)}</p>}
      {task.waiting_reason && <p>{waitingReasonLabel(task.waiting_reason, 'Waiting: ')}</p>}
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
      ? <ul>{dependencies.map(dep => <li key={dep.id}><a href={'/tasks/' + dep.id} {...stylex.props(styles.link)}>#{dep.number} {dep.title} · {dep.state}{dep.archived_at ? ' · Archived' + ((dep.satisfied === 0 || dep.state !== 'completed') ? ' (unsatisfied prerequisite; restore separately)' : '') : ''}</a></li>)}</ul>
      : <p {...stylex.props(styles.text)}>No dependencies.</p>}
    {!task.archived_at && task.phase === 'draft' && <form {...stylex.props(layout.stack, gap.md)} onSubmit={event => {
      event.preventDefault();
      const selection = new FormData(event.currentTarget).getAll('dependencies');
      void act('dependencies', { dependencies: selection });
    }}>
      <Select label="Dependencies (select tasks that must complete first)" name="dependencies" multiple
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
