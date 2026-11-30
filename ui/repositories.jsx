import { useEffect, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import {
  Button, Dialog, Panel, Section, Select, Status, TextArea, TextInput,
  WorkspaceHeader, gap, layout,
} from '@from-trees/ui';
import { space } from '@from-trees/ui/tokens.stylex';
import { InventoryTable, styles as workspace, Workspace } from './workspace.jsx';

const styles = stylex.create({
  columns: {
    display: 'grid',
    gridTemplateColumns: { default: 'repeat(2, minmax(0, 1fr))', '@media (max-width: 600px)': '1fr' },
    gap: space.lg,
  },
});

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
      {initial.codexEnvironment && <a href={initial.codexEnvironment} {...stylex.props(workspace.link)}>Open environment</a>}
      <Section title="Checks and deployment tracking" collapsible>
        <div {...stylex.props(layout.stack, gap.md)}>
          <TextArea label="Required check names" {...field('requiredChecks')} rows={2} placeholder="One name per line" readOnly={readOnly} />
          <TextArea label="Deployment workflow names" {...field('requiredDeploymentWorkflows')} rows={2} placeholder="One name per line" readOnly={readOnly} />
        </div>
      </Section>
      {error && <Status tone="danger">{error}</Status>}
      <div {...stylex.props(layout.row, gap.sm, workspace.end)}>
        <Button onPress={onClose} isDisabled={busy}>{readOnly ? 'Close' : 'Cancel'}</Button>
        {!readOnly && <Button type="submit" variant="primary" busy={busy}>Save repository</Button>}
      </div>
    </form>
  </Dialog>;
}

const issueColumns = [{ id: 'repository', label: 'Repository', kind: 'text', fillWidth: true, sortable: true, value: row => row }];

export function Repositories() {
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
  const columns = [
    { id: 'repository', label: 'Repository', kind: 'text', fillWidth: true, sortable: true, value: row => row.repository, metadata: row => row.binding },
    { id: 'branch', label: 'Branch', kind: 'text', sortable: true, value: row => row.ref },
    { id: 'status', label: 'Status', kind: 'status', sortable: true, value: row => row.configured
      ? { label: 'Configured', tone: 'success' } : { label: 'Setup required', tone: 'warning' } },
    { id: 'credential', label: 'Credential binding', kind: 'text', sortable: true, value: row => credentialLabel(row.credentialBinding, data.credentials) },
    { id: 'timeout', label: 'Timeout (s)', kind: 'number', sortable: true, value: row => row.executionTimeoutMs / 1000 },
  ];

  return <Workspace page="repositories">
    <WorkspaceHeader title="Repositories" label="Repository administration" level={1} />
    {notice && <Status tone="success">{notice}</Status>}
    {data && !data.canManage && <Status>Repository administrators can add or edit registrations.</Status>}
    {data?.canManage && !canAdd && <Status tone="warning">No credential bindings are available. Enroll a credential before adding a repository.</Status>}
    <Panel title="Native task repositories">
      <InventoryTable label="Native task repositories" columns={columns} rows={data?.repositories} error={error || undefined}
        onRetry={() => refresh()} getRowId={row => row.binding} getRowLabel={row => 'Repository ' + row.binding}
        primaryAction={canAdd ? { id: 'add', label: 'Add repository', onAction: () => setDialog({ selection: null }) } : undefined}
        rowActions={row => [{
          id: 'configure', label: data.canManage ? 'Configure' : 'View configuration',
          icon: 'settings', onAction: () => setDialog({ selection: row }),
        }]} />
    </Panel>
    {!!data?.issueTargets.length && <Panel title="GitHub issue intake">
      <InventoryTable label="GitHub issue intake" columns={issueColumns} rows={[...new Set(data.issueTargets)]}
        getRowId={row => row} getRowLabel={row => row} />
    </Panel>}
    {dialog && <RepositoryDialog selection={dialog.selection} credentials={data.credentials} canManage={data.canManage}
      onClose={() => setDialog(null)} onSaved={binding => {
        setDialog(null);
        void refresh('Saved ' + binding + '.');
      }} />}
  </Workspace>;
}
