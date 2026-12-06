import { useEffect, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { DataTable, ThemeProvider, WorkspaceLayout, gap, layout } from '@from-trees/ui';
import { color, metrics, space } from '@from-trees/ui/tokens.stylex';

const navigation = [{
  id: 'workspace', label: 'Workspace', href: '/',
  items: [
    { id: 'dashboard', label: 'Dashboard', href: '/dashboard' },
    { id: 'operations', label: 'Operations', href: '/' },
    { id: 'tasks', label: 'Tasks', href: '/tasks' },
    { id: 'repositories', label: 'Repositories', href: '/repositories' },
    ...(location.hostname === 'metis.from-trees.com' ? [{ id: 'logout', label: 'Account', href: '/auth/logout' }] : []),
  ],
}];

export const styles = stylex.create({
  shell: { position: 'fixed', inset: 0, backgroundColor: color.canvas },
  operations: { height: { default: 'auto', '@media (min-width: 768px)': '100%' }, minHeight: 0 },
  skip: { position: 'absolute', zIndex: 5, clipPath: { default: 'inset(50%)', ':focus': 'none' }, top: space.md, left: space.md, padding: space.sm, backgroundColor: color.surface },
  link: { color: color.accent, overflowWrap: 'anywhere' },
  text: { margin: 0, overflowWrap: 'anywhere' },
  code: {
    backgroundColor: color.subtle, borderRadius: metrics.radius, margin: 0, padding: space.md,
    maxHeight: '28rem', overflow: 'auto', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap',
  },
  end: { justifyContent: 'flex-end' },
});

export function Workspace({ page, children }) {
  return <ThemeProvider theme="dark">
    <div {...stylex.props(styles.shell)}>
      <a href="#workspace-main" {...stylex.props(styles.link, styles.skip)}>Skip to content</a>
      <WorkspaceLayout title="Métis" groups={navigation} activeId={page}>
        <main id="workspace-main" tabIndex={-1} {...stylex.props(layout.stack, gap.xl, page === 'operations' && styles.operations)}>{children}</main>
      </WorkspaceLayout>
    </div>
  </ThemeProvider>;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
function valueFor(column, row) {
  if (!column) return null;
  const value = column.value(row);
  return column.kind === 'status' ? value?.label : value;
}

function matchesFilter(value, filter) {
  if (value == null) return false;
  const text = String(value);
  switch (filter.operator) {
    case 'eq': return text === filter.value;
    case 'noteq': return text !== filter.value;
    case 'in': return filter.value.includes(text);
    case 'contains': return text.toLowerCase().includes(filter.value.toLowerCase());
    default: return false;
  }
}

// The existing APIs return bounded inventories. Table controls operate on
// those snapshots, including clamping pagination when refreshed rows disappear.
export function InventoryTable({ rows, columns, filters, ...props }) {
  const [query, setQuery] = useState({ search: '', filters: {}, sort: null, page: 1, pageSize: 10 });
  const byId = new Map(columns.map(column => [column.id, column]));
  const needle = query.search.trim().toLowerCase();
  const visible = rows?.filter(row =>
    (!needle || columns.some(column => [valueFor(column, row), column.metadata?.(row)].some(value => String(value ?? '').toLowerCase().includes(needle)))) &&
    Object.entries(query.filters).every(([key, filter]) => {
      const column = byId.get(key);
      return matchesFilter(column?.filterValue ? column.filterValue(row) : valueFor(column, row), filter);
    })
  );
  const sortedBy = byId.get(query.sort?.key);
  if (sortedBy && visible) {
    const direction = query.sort.direction === 'ascending' ? 1 : -1;
    visible.sort((left, right) => {
      const a = valueFor(sortedBy, left);
      const b = valueFor(sortedBy, right);
      const comparison = typeof a === 'number' && typeof b === 'number' ? a - b : collator.compare(a ?? '', b ?? '');
      return direction * comparison;
    });
  }
  const lastPage = Math.max(1, Math.ceil((visible?.length ?? 0) / query.pageSize));
  const pageNumber = visible ? Math.min(query.page, lastPage) : query.page;
  useEffect(() => {
    if (pageNumber !== query.page) setQuery(current => ({ ...current, page: pageNumber }));
  }, [pageNumber, query.page]);
  const effective = { ...query, page: pageNumber };
  const start = (pageNumber - 1) * query.pageSize;
  return <DataTable {...props} columns={columns} filters={filters} query={effective} onQueryChange={setQuery}
    page={visible ? { total: visible.length, query: effective, items: visible.slice(start, start + query.pageSize) } : null} />;
}

export const dateTime = value => value ? new Date(value * 1000).toLocaleString() : '—';
