import { useEffect, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { DataTable, Select, Status, gap, layout } from '@from-trees/ui';
import { dateTime } from './workspace.jsx';
import { waitingReasonLabel } from './waiting-label.mjs';

const taskLabel = row => `#${row.number} ${row.title}`;
const stateTone = { completed: 'success', blocked: 'warning', failed: 'danger' };
const columns = [
  { id: 'title', label: 'Task', kind: 'text', fillWidth: true, value: taskLabel },
  { id: 'state', label: 'Status', kind: 'status', value: row => ({
    label: row.state + (row.archived ? ' · Archived' : ''), tone: stateTone[row.state] ?? 'neutral',
  }) },
  { id: 'waiting', label: 'Waiting for', kind: 'text', value: row => waitingReasonLabel(row.waiting_reason) },
  { id: 'repository', label: 'Repository binding', kind: 'text', value: row => row.data.repositoryBinding ?? 'Standalone' },
  { id: 'created', label: 'Created', kind: 'text', value: row => dateTime(row.created_at) },
];

async function queueRequest(path, body) {
  const response = await fetch('/api/tasks' + path, body ? {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  } : undefined);
  const data = await response.json();
  if (!response.ok) throw Error(data.error?.message ?? 'Task request failed');
  return data;
}

export function TaskPriorityQueue({ onOpenRow, refreshKey, archiveAction }) {
  const [filters, setFilters] = useState({ repositoryBinding: null, status: '', archival: 'unarchived' });
  const [query, setQuery] = useState({ search: '', sort: null, filters: {}, page: 1, pageSize: 10 });
  const [page, setPage] = useState(null);
  const [bindings, setBindings] = useState([]);
  const [loadError, setLoadError] = useState('');
  const [moveError, setMoveError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const moving = useRef(false);
  const generation = useRef(0);
  const retry = () => setRevision(value => value + 1);

  function changeFilter(key, value) {
    setFilters(current => ({ ...current, [key]: value }));
    setQuery(current => ({ ...current, page: 1 }));
    setPage(null);
    setLoadError('');
    setMoveError('');
  }

  function changeQuery(next) {
    if (moving.current) return;
    setLoadError('');
    setMoveError('');
    setQuery(next);
  }

  useEffect(() => {
    let active = true;
    const load = async () => {
      if (moving.current) return;
      const ticket = ++generation.current;
      const offset = (query.page - 1) * query.pageSize;
      const params = new URLSearchParams({
        q: query.search, status: filters.status, archival: filters.archival, limit: query.pageSize, offset,
      });
      if (filters.repositoryBinding !== null) params.set('repositoryBinding', filters.repositoryBinding);
      try {
        const next = await queueRequest('?' + params);
        if (!active || ticket !== generation.current || moving.current) return;
        const lastPage = Math.max(1, Math.ceil(next.total / query.pageSize));
        if (query.page > lastPage) {
          setQuery(current => ({ ...current, page: lastPage }));
          return;
        }
        setPage({ items: next.tasks, total: next.total, query, orderVersion: next.order_version });
        setBindings(next.bindings);
        setLoadError('');
      } catch (error) {
        if (active && ticket === generation.current) setLoadError(error.message);
      }
    };
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => { active = false; clearInterval(timer); };
  }, [filters, query, revision, refreshKey]);

  async function move(row, direction) {
    if (moving.current) return;
    const neighborId = direction === 'up' ? row.previous_id : row.next_id;
    moving.current = true;
    ++generation.current;
    setBusy(true);
    setMoveError('');

    const original = page;
    // A cross-page move is resolved by the next server response.
    const items = original.items.filter(task => task.id !== row.id);
    const target = items.findIndex(task => task.id === neighborId);
    if (target >= 0) {
      items.splice(target + (direction === 'down' ? 1 : 0), 0, row);
      setPage({ ...original, items });
    }
    try {
      await queueRequest('/' + row.id + '/move', {
        direction, neighbor_id: neighborId, order_version: original.orderVersion,
        filters: { ...filters, query: query.search.trim() || undefined },
      });
    } catch (error) {
      setPage(original);
      setMoveError(error.message);
    } finally {
      moving.current = false;
      setBusy(false);
      retry();
    }
  }

  return <div {...stylex.props(layout.stack, gap.md)}>
    <p>Tasks are listed in priority order.</p>
    <Select label="Archive filter" value={filters.archival} disabled={busy} onChange={event => changeFilter('archival', event.target.value)}>
      <option value="unarchived">Active</option><option value="archived">Archived</option><option value="all">All</option>
    </Select>
    <Select label="Filter by repository binding" value={filters.repositoryBinding ?? ''} disabled={busy}
      onChange={event => changeFilter('repositoryBinding', event.target.value || null)}>
      <option value="">All repository bindings</option><option value="-">Standalone tasks</option>
      {bindings.map(binding => <option key={binding} value={binding}>{binding}</option>)}
    </Select>
    <Select label="Filter by status" value={filters.status} disabled={busy} onChange={event => changeFilter('status', event.target.value)}>
      <option value="">All statuses</option>
      {['draft', 'ready', 'queued', 'running','planning','plan_ready','implementing', 'retry_wait','queued_rework','in_review', 'completed', 'blocked', 'failed', 'cancelled'].map(state => <option key={state}>{state}</option>)}
    </Select>
    {busy && <Status>Saving priority…</Status>}
    {moveError && <Status tone="danger">{moveError}</Status>}
    <DataTable label="Tasks" columns={columns} query={query} onQueryChange={changeQuery} page={page}
      error={loadError || undefined} onRetry={retry} getRowId={row => row.id} getRowLabel={taskLabel} onOpenRow={onOpenRow}
      rowActions={row => {
        const archive = archiveAction(row);
        return [
          { id: 'move-up', label: 'Move up', disabled: busy || !row.previous_id, onAction: () => move(row, 'up') },
          { id: 'move-down', label: 'Move down', disabled: busy || !row.next_id, onAction: () => move(row, 'down') },
          { ...archive, disabled: busy || archive.disabled },
        ];
      }} />
  </div>;
}
