import { useEffect, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Button, Panel, Status, gap, layout } from '@from-trees/ui';
import { color, metrics, space } from '@from-trees/ui/tokens.stylex';

const lanes = [
  ['ready', 'Ready'],
  ['in_progress', 'In progress'],
  ['attention', 'Needs human attention'],
  ['completed', 'Completed'],
];

const styles = stylex.create({
  board: {
    display: 'grid', alignItems: 'start', gap: space.lg,
    gridTemplateColumns: {
      default: 'repeat(4, minmax(0, 1fr))',
      '@media (max-width: 1180px)': 'repeat(2, minmax(0, 1fr))',
      '@media (max-width: 620px)': 'minmax(0, 1fr)',
    },
  },
  list: { listStyleType: 'none', margin: 0, padding: 0 },
  card: {
    padding: space.md, borderWidth: 1, borderStyle: 'solid', borderColor: color.border,
    borderRadius: metrics.radius, color: color.ink, textDecoration: 'none', overflowWrap: 'anywhere',
    backgroundColor: { default: color.subtle, ':hover': color.hovered },
    outline: { ':focus-visible': `2px solid ${color.focus}` }, outlineOffset: 2,
  },
  binding: { color: color.muted, fontSize: metrics.small },
});

const schedulingLabels = {
  draft: 'Draft', ready: 'Ready for scheduling', waiting_dependencies: 'Waiting on dependencies',
  waiting_capacity: 'Waiting for capacity', waiting_runtime: 'Waiting for the runner',
  queued: 'Queued', running: 'Running', retry_wait: 'Waiting to retry',
  completed: 'Completed', blocked: 'Blocked', failed: 'Failed', cancelled: 'Cancelled',
};

export function schedulingLabel(state) {
  return schedulingLabels[state] ?? 'Status unavailable';
}

export function TaskBoard({ onOpenTask }) {
  const [cards, setCards] = useState(null);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    async function load() {
      if (pending) return;
      pending = true;
      try {
        const response = await fetch('/api/tasks/board', { signal: controller.signal });
        if (!response.ok) throw Error('Could not load the task board.');
        const { cards } = await response.json();
        if (!controller.signal.aborted) { setCards(cards); setError(''); }
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure.message);
      } finally { pending = false; }
    }
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 5000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [refresh]);

  async function unblock(card) {
    try {
      const response=await fetch('/api/tasks/'+card.id+'/unblock',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({version:card.version,request_id:crypto.randomUUID()})});
      if(!response.ok)throw Error((await response.json()).error?.message ?? 'Could not unblock task');
      setRefresh(value=>value+1);
    } catch(failure){setError(failure.message);}
  }
  return <>
    {error && <Status tone="danger">{error} <Button onPress={() => setRefresh(value => value + 1)}>Retry</Button></Status>}
    {!cards && !error && <Status>Loading tasks…</Status>}
    <div aria-label="Task board" role="region" {...stylex.props(styles.board)}>
      {lanes.map(([lane, title]) => {
        const items = cards?.filter(card => card.lane === lane) ?? [];
        return <Panel key={lane} title={title}>
          {items.length ? <ul {...stylex.props(styles.list, layout.stack, gap.sm)}>
            {items.map(card => <li key={card.id}>
              <a href={'/tasks/' + card.id} {...stylex.props(layout.stack, gap.xs, styles.card)} onClick={event => {
                if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
                event.preventDefault();
                onOpenTask(card.id);
              }}>
                <strong>{card.title}</strong>
                <span {...stylex.props(styles.binding)}>{card.repositoryBinding || 'Standalone'}</span>
                <span>{schedulingLabel(card.scheduling_status ?? card.lane)}</span>
                {card.blocker && <span>{card.blocker.reason} · {card.blocker.intervention}</span>}
              </a>
              {card.scheduling_status === 'blocked' && <Button onPress={() => unblock(card)}>Unblock</Button>}
            </li>)}
          </ul> : cards && <span {...stylex.props(styles.binding)}>No tasks</span>}
        </Panel>;
      })}
    </div>
  </>;
}
