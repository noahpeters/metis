import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import * as stylex from '@stylexjs/stylex';
import {
  Button, Dialog, List, Panel, Section, Select, Status, TextArea, TextInput,
  ThemeProvider, WorkspaceHeader, WorkspaceLayout, gap, layout,
} from '@from-trees/ui';
import { color, space } from '@from-trees/ui/tokens.stylex';

const styles = stylex.create({
  shell: { position: 'fixed', inset: 0, display: 'flex', flexDirection: 'column', backgroundColor: color.canvas },
  columns: {
    display: 'grid',
    gridTemplateColumns: { default: 'repeat(2, minmax(0, 1fr))', '@media (max-width: 600px)': '1fr' },
    gap: space.lg,
  },
  actions: { justifyContent: 'flex-end' },
  link: { color: color.accent, overflowWrap: 'anywhere' },
});

const navigation = [{
  id: 'workspace', label: 'Workspace', href: '/',
  items: [
    { id: 'operations', label: 'Operations', href: '/' },
    { id: 'tasks', label: 'Tasks', href: '/tasks' },
    { id: 'repositories', label: 'Repositories', href: '/repositories' },
  ],
}];

const emptySettings = {
  binding: '', repository: '', ref: 'main', executionTimeoutMs: 90000,
  codexEnvironment: '', requiredChecks: [], requiredDeploymentWorkflows: [], version: 0,
};

async function requestRegistrations(body) {
  const response = await fetch('/api/repository-registrations', body === undefined ? undefined : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error?.message ?? 'Repository request failed.');
  return result;
}

function credentialLabel(id, choices) {
  if (id === 'github-app') return 'GitHub App';
  const source = choices.find(choice => choice.id === id);
  const provider = source?.adapter === 'artifacts' ? 'Cloudflare Artifacts' : 'Protected';
  return provider + ' · ' + id.slice(10);
}

function RepositoryDialog({ selection, credentials, canManage, onClose, onSaved }) {
  const existing = !!selection;
  const readOnly = existing && !canManage;
  const initial = selection ?? { ...emptySettings, credentialBinding: credentials[0]?.id };
  const [data, setData] = useState(() => ({
    ...initial,
    executionSeconds: initial.executionTimeoutMs / 1000,
    requiredChecks: (initial.requiredChecks ?? []).join('\n'),
    requiredDeploymentWorkflows: (initial.requiredDeploymentWorkflows ?? []).join('\n'),
  }));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const credential = credentials.find(choice => choice.id === data.credentialBinding);
  const repository = existing ? data.repository : credential?.repository ?? data.repository;
  const ref = !existing && credential?.adapter === 'artifacts' ? credential.ref : data.ref;
  const title = existing ? (readOnly ? 'Repository configuration' : 'Configure repository') : 'Add repository';
  const field = (key) => ({ value: data[key], onChange: (event) => {
    const value = event.target.value;
    setData(current => ({ ...current, [key]: value }));
  } });
  const lines = value => value.split('\n').map(line => line.trim()).filter(Boolean);

  async function save(event) {
    event.preventDefault();
    if (busy || readOnly) return;
    setBusy(true);
    setError('');
    try {
      const result = await requestRegistrations({
        binding: data.binding.trim(),
        repository: repository.trim(),
        credentialBinding: data.credentialBinding,
        ref: ref.trim(),
        executionTimeoutMs: Number(data.executionSeconds) * 1000,
        codexEnvironment: data.codexEnvironment.trim(),
        requiredChecks: lines(data.requiredChecks),
        requiredDeploymentWorkflows: lines(data.requiredDeploymentWorkflows),
        version: data.version,
      });
      onSaved(result.binding);
    } catch (failure) {
      setError(failure.message);
      setBusy(false);
    }
  }

  return <Dialog title={title} open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <form onSubmit={save} {...stylex.props(layout.stack, gap.lg)}>
      <Select label="Credential binding" {...field('credentialBinding')} disabled={existing} required
        help="Choose an enrolled identity. Métis verifies GitHub App access before registration.">
        {existing && !credential && <option value={data.credentialBinding}>{credentialLabel(data.credentialBinding, credentials)}</option>}
        {credentials.map(choice => <option key={choice.id} value={choice.id}>{credentialLabel(choice.id, credentials)}</option>)}
      </Select>
      <div {...stylex.props(styles.columns)}>
        <TextInput label="Repository" {...field('repository')} value={repository}
          placeholder="owner/repository" maxLength={201} required readOnly={existing || !!credential?.repository} />
        <TextInput label="Task alias" {...field('binding')} placeholder="example" maxLength={64}
          pattern={'[a-z][a-z0-9_\\-]{0,63}'} required readOnly={existing} />
        <TextInput label="Target branch" {...field('ref')} value={ref} maxLength={200}
          required readOnly={readOnly || credential?.adapter === 'artifacts' || initial.adapter === 'artifacts'} />
        <TextInput label="Execution timeout (seconds)" {...field('executionSeconds')}
          type="number" min={1} max={600} required readOnly={readOnly} />
      </div>
      <TextInput label="Codex Cloud environment URL" {...field('codexEnvironment')} type="url" maxLength={300}
        readOnly={readOnly} help="Reference for GitHub issue dispatch. Native tasks use the hosted Métis runner." />
      {initial.codexEnvironment && <a href={initial.codexEnvironment} {...stylex.props(styles.link)}>Open environment</a>}
      <Section title="Checks and deployment tracking" collapsible>
        <div {...stylex.props(layout.stack, gap.md)}>
          <TextArea label="Required check names" {...field('requiredChecks')} rows={2} placeholder="One name per line" readOnly={readOnly} />
          <TextArea label="Deployment workflow names" {...field('requiredDeploymentWorkflows')} rows={2} placeholder="One name per line" readOnly={readOnly} />
        </div>
      </Section>
      {error && <Status tone="danger">{error}</Status>}
      <div {...stylex.props(layout.row, gap.sm, styles.actions)}>
        <Button onPress={onClose} isDisabled={busy}>{readOnly ? 'Close' : 'Cancel'}</Button>
        {!readOnly && <Button type="submit" variant="primary" busy={busy}>Save repository</Button>}
      </div>
    </form>
  </Dialog>;
}

function RepositoryAdministration() {
  const [data, setData] = useState(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState(null);

  async function refresh(message = '') {
    setError('');
    try {
      setData(await requestRegistrations());
      setNotice(message);
    } catch (failure) {
      setError(failure.message);
    }
  }

  useEffect(() => { void refresh(); }, []);
  const canAdd = data?.canManage && data.credentials.length > 0;
  const items = (data?.repositories ?? []).map(row => ({
    id: row.binding,
    title: row.repository,
    metadata: [row.binding, row.ref, row.configured ? 'Configured' : 'Setup required',
      credentialLabel(row.credentialBinding, data.credentials), row.executionTimeoutMs / 1000 + ' s'].join(' · '),
    actionLabel: 'Repository actions for ' + row.binding,
    actions: [{
      id: 'configure', label: data.canManage ? 'Configure' : 'View configuration',
      icon: 'settings', onAction: () => setDialog({ selection: row }),
    }],
  }));

  return <ThemeProvider>
    <div {...stylex.props(styles.shell)}>
      <WorkspaceLayout title="Métis" groups={navigation} activeId="repositories">
        <main {...stylex.props(layout.stack, gap.xl)}>
          <WorkspaceHeader title="Repositories" label="Repository administration" level={1}
            primary={canAdd ? { id: 'add', label: 'Add repository', onAction: () => setDialog({ selection: null }) } : undefined} />
          {error
            ? <Status tone="danger">{error} <Button onPress={() => refresh()}>Retry</Button></Status>
            : notice && <Status tone="success">{notice}</Status>}
          {!data && !error && <Status>Loading repositories…</Status>}
          {data && <>
            {!data.canManage && <Status>Repository administrators can add or edit registrations.</Status>}
            {data.canManage && !canAdd && <Status tone="warning">No credential bindings are available. Enroll a credential before adding a repository.</Status>}
            <Panel title="Native task repositories">
              <List label="Native task repositories" items={items} emptyMessage="No native task repositories are registered." />
            </Panel>
            {!!data.issueTargets?.length && <Panel title="GitHub issue intake">
              <List label="GitHub issue intake" items={data.issueTargets.map(repository => ({ id: repository, title: repository, metadata: 'Issues and Projects scheduler' }))} />
            </Panel>}
          </>}
        </main>
        {dialog && <RepositoryDialog selection={dialog.selection} credentials={data.credentials} canManage={data.canManage}
          onClose={() => setDialog(null)} onSaved={binding => {
            setDialog(null);
            void refresh('Saved ' + binding + '.');
          }} />}
      </WorkspaceLayout>
    </div>
  </ThemeProvider>;
}

const administration = document.querySelector('#repository-administration');
if (administration) createRoot(administration).render(<RepositoryAdministration />);

export function createTaskRepositoryPicker(container) {
  const root = createRoot(container);
  return ({ binding, choices, onChange, error }) => root.render(<ThemeProvider>
    <Select label="Repository" id="task-repository" value={binding} onChange={event => onChange(event.target.value)} error={error}>
      <option value="">Standalone task</option>
      {choices.map(row => <option key={row.binding} value={row.binding}>{row.repository} · {row.binding}</option>)}
      {binding && !choices.some(row => row.binding === binding) && <option value={binding}>{binding}</option>}
    </Select>
  </ThemeProvider>);
}
