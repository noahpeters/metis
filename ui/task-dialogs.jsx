import { useEffect, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Button, Dialog, Select, Status, TextArea, TextInput, gap, layout } from '@from-trees/ui';
import { styles } from './workspace.jsx';

function parseTaskData(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Task data must be a JSON object.');
  return data;
}

export function TaskDialog({ task, onClose, onSave }) {
  const [title, setTitle] = useState(task?.title ?? '');
  const [instructions, setInstructions] = useState(task?.instructions ?? '');
  const [rawData, setRawData] = useState(JSON.stringify(task?.data ?? {}, null, 2));
  const [repository, setRepository] = useState(task?.data?.repositoryBinding ?? '');
  const [choices, setChoices] = useState([]);
  const [repositoryError, setRepositoryError] = useState('');
  useEffect(() => {
    const request = new AbortController();
    fetch('/api/task-repositories', { signal: request.signal }).then(response => {
      if (!response.ok) throw Error();
      return response.json();
    }).then(({ repositories }) => setChoices(repositories)).catch(() => {
      if (!request.signal.aborted) setRepositoryError('Could not load registered repositories.');
    });
    return () => request.abort();
  }, []);

  return <TaskForm title={task ? 'Edit task' : 'New task'} submitLabel="Save task" onClose={onClose}
    onSubmit={() => onSave({ title, instructions, data: parseTaskData(rawData) })}>
    {showError => <>
      <TextInput label="Title" value={title} onChange={event => setTitle(event.target.value)} maxLength={200} required />
      <TextArea label="Instructions" value={instructions} onChange={event => setInstructions(event.target.value)} maxLength={10000} required />
      <Select label="Repository" value={repository} error={repositoryError} onChange={event => {
        try {
          const value = event.target.value;
          const data = parseTaskData(rawData);
          if (value) data.repositoryBinding = value;
          else delete data.repositoryBinding;
          setRepository(value);
          setRawData(JSON.stringify(data, null, 2));
          showError('');
        } catch { showError('Fix the task data before choosing a repository.'); }
      }}>
        <option value="">Standalone task</option>
        {choices.map(row => <option key={row.binding} value={row.binding}>{row.repository} · {row.binding}</option>)}
        {repository && !choices.some(row => row.binding === repository) && <option value={repository}>{repository}</option>}
      </Select>
      <TextArea label="Task data (JSON object)" value={rawData} onChange={event => {
        const text = event.target.value;
        setRawData(text);
        try {
          const binding = parseTaskData(text).repositoryBinding;
          setRepository(typeof binding === 'string' ? binding : '');
        } catch {}
      }} help="Repository tasks run against the selected binding and submit a change for review." />
    </>}
  </TaskForm>;
}

export function ReworkDialog({ onClose, onSave }) {
  const [reason, setReason] = useState('fix_issues');
  const [instructions, setInstructions] = useState('');
  return <TaskForm title="Rework submitted change" submitLabel="Queue rework" onClose={onClose}
    onSubmit={() => onSave({ reason, instructions })}>
    {() => <>
      <Select label="Reason" value={reason} onChange={event => setReason(event.target.value)}>
        <option value="fix_issues">Fix issues</option>
        <option value="resolve_conflicts">Resolve merge conflicts</option>
        <option value="refresh_base">Refresh target base</option>
      </Select>
      <TextArea label="Rework instructions" value={instructions} onChange={event => setInstructions(event.target.value)} maxLength={8000} required />
    </>}
  </TaskForm>;
}

export function UnblockWithInstructionsDialog({ task, onClose, onSave }) {
  const [instructions, setInstructions] = useState(task.instructions);
  const [outcome,setOutcome]=useState('');
  const [steps,setSteps]=useState('');
  const [checks,setChecks]=useState('');
  const held=!!task.archived_at;
  const hasPlan=held&&Boolean(outcome.trim()||steps.trim()||checks.trim());
  const lines=text=>text.split('\n').map(line=>line.trim()).filter(Boolean);
  return <TaskForm title={held?'Revise held instructions':'Unblock with revised instructions'}
    submitLabel={hasPlan?'Save reviewed plan and keep held':held?'Save and discard old plan':'Save instructions and unblock'} onClose={onClose}
    onSubmit={() => onSave(instructions,hasPlan?{decision:'ready',outcome:outcome.trim(),steps:lines(steps),checks:lines(checks),questions:[]}:undefined)}>
    {() => <>
      <TextArea label={held?"Revised instructions":"Retry instructions"} value={instructions}
        onChange={event=>setInstructions(event.target.value)} maxLength={10000} required />
      {held && <>
        <p>To supply a reviewed replacement plan, fill all three fields. The task stays held until restored separately.</p>
        <TextArea label="Plan outcome" value={outcome} onChange={event=>setOutcome(event.target.value)} maxLength={1200} required={hasPlan} />
        <TextArea label="Plan steps, one per line" value={steps} onChange={event=>setSteps(event.target.value)} maxLength={9000} required={hasPlan} />
        <TextArea label="Acceptance checks, one per line" value={checks} onChange={event=>setChecks(event.target.value)} maxLength={9000} required={hasPlan} />
      </>}
    </>}
  </TaskForm>;
}

export function ForceRunDialog({ onClose, onConfirm, intakeRequired, hasPlan }) {
  return <TaskForm title="Force Immediate Run" submitLabel="Force Immediate Run" onClose={onClose} onSubmit={onConfirm}>
    {() => <p>{intakeRequired&&!hasPlan?'Start planning now and continue to implementation when the plan is ready?':'Start implementation now?'} Three independent runners are available for forced work. A runtime deployment pauses new starts.</p>}
  </TaskForm>;
}

function TaskForm({ title, submitLabel, onClose, onSubmit, children }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function save(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try { await onSubmit(); }
    catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }

  return <Dialog title={title} open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <form onSubmit={save} {...stylex.props(layout.stack, gap.lg)}>
      {children(setError)}
      {error && <Status tone="danger">{error}</Status>}
      <div {...stylex.props(layout.row, gap.sm, styles.end)}>
        <Button onPress={onClose} isDisabled={busy}>Cancel</Button>
        <Button type="submit" variant="primary" busy={busy}>{submitLabel}</Button>
      </div>
    </form>
  </Dialog>;
}

export function ArchivalDialog({task,onClose,onConfirm}) {
  const restoring=!!task.archived_at;
  return <TaskForm title={restoring?'Restore task':'Archive task'} submitLabel={restoring?'Restore':'Archive'} onClose={onClose} onSubmit={onConfirm}>
    {()=> <p>{restoring?'Restore this task with its original status? Restoring Ready tasks can make them eligible for automatic dispatch.':'Archive this task? It will leave Tasks (Active) and Operations, retaining its status, history and dependencies. You can restore it later. Active execution or publication must finish first.'}</p>}
  </TaskForm>;
}
