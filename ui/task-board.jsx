import {credentialLabel} from './credential-label.mjs';
import { useEffect, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Button, Select, Status, gap, layout } from '@from-trees/ui';
import { color, metrics, space } from '@from-trees/ui/tokens.stylex';
import { taskStateLabel, waitingReasonLabel } from './waiting-label.mjs';

const lanes = [
  ['draft', 'Draft'],
  ['ready', 'Ready'],
  ['planning', 'Planning'],
  ['plan_ready', 'Plan Ready'],
  ['implementing', 'Implementing'],
  ['attention', 'Blocked'],
  ['completed', 'Completed'],
];

const desktop = '@media (min-width: 768px)';
const phone = '@media (max-width: 767px)';
const styles = stylex.create({
  board: {
    display: 'grid', gap: space.sm, minWidth: 0, minHeight: 0,
    flexGrow: { default: 0, [desktop]: 1 },
    gridTemplateColumns: { default: 'minmax(0, 1fr)', [desktop]: 'repeat(6, minmax(156px, 1fr))' },
    gridTemplateRows: { default: 'auto', [desktop]: 'minmax(0, 2fr) minmax(0, 1fr)' },
    overflowX: { default: 'visible', [desktop]: 'auto' },
  },
  picker: { display: { default: 'none', [phone]: 'block' } },
  lane: {
    display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, overflow: 'hidden',
    backgroundColor: color.surface, borderWidth: 1, borderStyle: 'solid', borderColor: color.border, borderRadius: 10,
  },
  otherLane: { display: { default: 'flex', [phone]: 'none' } },
  draft: { gridColumn: { default: 'auto', [desktop]: '1' }, gridRow: { default: 'auto', [desktop]: '1 / 3' } },
  ready: { gridColumn: { default: 'auto', [desktop]: '2' }, gridRow: { default: 'auto', [desktop]: '1 / 3' } },
  completed: { gridColumn: { default: 'auto', [desktop]: '6' }, gridRow: { default: 'auto', [desktop]: '1 / 3' } },
  blocked: {
    gridColumn: { default: 'auto', [desktop]: '3 / 6' }, gridRow: { default: 'auto', [desktop]: '2' },
    borderColor: color.danger,
  },
  header: {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: space.sm,
    padding: space.md, borderBottomWidth: 1, borderBottomStyle: 'solid', borderBottomColor: color.border,
  },
  blockedHeader: { color: color.danger, backgroundColor: color.dangerSurface, borderBottomColor: color.danger },
  title: { margin: 0, fontSize: 15, fontWeight: 650, lineHeight: 1.3 },
  count: { fontSize: metrics.small, fontWeight: 650, fontVariantNumeric: 'tabular-nums' },
  body: {
    minHeight: 0, padding: space.md, overflowY: { default: 'visible', [desktop]: 'auto' },
    overscrollBehaviorY: { default: 'auto', [desktop]: 'contain' },
  },
  list: { display: 'grid', gap: space.sm, listStyleType: 'none', margin: 0, padding: 0 },
  blockedList: { gridTemplateColumns: { default: 'minmax(0,1fr)', [desktop]: 'repeat(3, minmax(0,1fr))' } },
  card: {
    padding: space.md, borderWidth: 1, borderStyle: 'solid', borderColor: color.border,
    borderRadius: metrics.radius, color: color.ink, textDecoration: 'none', overflowWrap: 'anywhere',
    backgroundColor: { default: color.subtle, ':hover': color.hovered },
    outline: { ':focus-visible': `2px solid ${color.focus}` }, outlineOffset: 2,
  },
  binding: { color: color.muted, fontSize: metrics.small },
});

export function TaskBoard({ onOpenTask, refreshKey }) {
  const [selectedLane, setSelectedLane] = useState('ready');
  const [snapshot, setSnapshot] = useState(null);
  const cards = snapshot?.cards;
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
        const data = await response.json();
        if (!controller.signal.aborted) { setSnapshot(data); setError(''); }
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure.message);
      } finally { pending = false; }
    }
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 5000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [refresh, refreshKey]);

  async function unblock(card) {
    try {
      const response=await fetch('/api/tasks/'+card.id+'/unblock',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({version:card.version,request_id:crypto.randomUUID()})});
      if(!response.ok)throw Error((await response.json()).error?.message||'Unblock failed');
      setRefresh(value=>value+1);
    } catch(failure) {setError(failure.message);}
  }
  return <>
    {error && <Status tone="danger">{error} <Button onPress={() => setRefresh(value => value + 1)}>Retry</Button></Status>}
    {!cards && !error && <Status>Loading tasks…</Status>}
    <div {...stylex.props(styles.picker)}>
      <Select label="Board column" value={selectedLane} onChange={event => setSelectedLane(event.target.value)}>
        {lanes.map(([lane, title]) => <option key={lane} value={lane}>{title}</option>)}
      </Select>
    </div>
    <div aria-label="Task board" role="region" {...stylex.props(styles.board)}>
      {lanes.map(([lane, title]) => {
        const items = cards?.filter(card => card.lane === lane) ?? [];
        const blocked = lane === 'attention';
        const count = snapshot?.counts?.[lane] ?? items.length;
        return <section key={lane} aria-labelledby={'board-heading-' + lane} {...stylex.props(styles.lane,
          lane === 'draft' && styles.draft, lane === 'ready' && styles.ready, lane === 'completed' && styles.completed,
          blocked && styles.blocked, lane !== selectedLane && styles.otherLane)}>
          <header {...stylex.props(styles.header, blocked && styles.blockedHeader)}>
            <h2 id={'board-heading-' + lane} {...stylex.props(styles.title)}>{title}</h2>
            {cards && <span aria-label={count + (count === 1 ? ' task' : ' tasks')} {...stylex.props(styles.count)}>{count}</span>}
          </header>
          <div {...stylex.props(styles.body)}>
            {items.length ? <ul {...stylex.props(styles.list, blocked && styles.blockedList)}>
              {items.map(card => <li key={card.id}>
                <a href={'/tasks/' + card.id} {...stylex.props(layout.stack, gap.xs, styles.card)} onClick={event => {
                  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
                  event.preventDefault();
                  onOpenTask(card.id);
                }}>
                  <strong>#{card.number} {card.title}</strong>
                  {card.tags?.map(tag=><span key={tag}>{tag}</span>)}
                  <span {...stylex.props(styles.binding)}>{card.repositoryBinding || 'Standalone'}</span>
                  <span>{card.queued_rework?'Queued rework · '+card.state:taskStateLabel(card.state)}{card.waiting_reason ? ' · '+waitingReasonLabel(card.waiting_reason, 'Waiting: ') : ''}</span>
                  {card.credential_observation && <span>{credentialLabel(card.credential_observation)}{card.credential_observation.waitMs != null && ` Credential wait ${Math.round(card.credential_observation.waitMs / 1000)}s; phase recorded ${Math.max(0, Math.round((Date.now() - card.credential_observation.updatedAt) / 1000))}s ago.`}</span>}
                  {!card.credential_observation && card.last_credential_wait && <span>{credentialLabel(card.last_credential_wait)} Last checkout {Math.round(card.last_credential_wait.waitMs / 1000)}s.{card.retry_at && ` Retry eligible after ${new Date(card.retry_at * 1000).toLocaleString()}.`}</span>}
                  {card.publication?.source === 'operator_recovery' && <span>Cabinitron review · {card.publication.state.replaceAll('_',' ')}</span>}
                  {card.publication?.state === 'recovering' && <span>Automatic review publication recovery</span>}
                  {card.publication?.detail?.requiredAction &&
                    <span>{card.publication.detail.message} {card.publication.detail.requiredAction}</span>}
                  {card.blocker && <span>{card.blocker.reason}. {card.blocker.required_intervention}</span>}
                </a>
                {['blocked','failed'].includes(card.state) && <Button onPress={()=>unblock(card)}>Unblock</Button>}
              </li>)}
            </ul> : cards && <span {...stylex.props(styles.binding)}>No tasks</span>}
          </div>
        </section>;
      })}
    </div>
  </>;
}
