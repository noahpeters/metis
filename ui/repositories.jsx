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
  requiredChecks: [], requiredDeploymentWorkflows: [], version: 0,
};

async function requestRegistrations(body, path = '/api/repository-registrations', signal) {
  const response = await fetch(path, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal,
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(Error(result.error?.message ?? result.message ?? 'Repository request failed.'), { setupUrl: result.setupUrl });
  return result;
}

function credentialLabel(id, choices) {
  if (id === 'github-app') return 'GitHub App';
  const source = choices.find(choice => choice.id === id);
  const provider = source?.adapter === 'artifacts' ? 'Cloudflare Artifacts' : 'Protected';
  return provider + ' · ' + id.slice(10);
}

function parseNames(text) {
  return [...new Set(text.split('\n').map(line => line.trim()).filter(Boolean))];
}

function TrackingSelect({ label, options = [], value, onChange, disabled, help }) {
  const names = [...new Set([...options, ...value])].sort((a,b) => a.localeCompare(b));
  return <Select label={label} value={value} multiple size={Math.min(6,Math.max(2,names.length))}
    disabled={disabled} help={help}
    onChange={event => onChange(Array.from(event.target.selectedOptions, option => option.value))}>
    {names.map(name => <option key={name} value={name}>{name}</option>)}
  </Select>;
}

function RepositoryDialog({ selection, credentials, canManage, onClose, onSaved }) {
  const existing = !!selection;
  const readOnly = existing && !canManage;
  const initial = selection ?? { ...emptySettings, credentialBinding: credentials[0]?.id };
  const [data, setData] = useState(() => ({
    ...initial,
    executionSeconds: initial.executionTimeoutMs / 1000,
    requiredChecks: initial.requiredChecks ?? [],
    requiredDeploymentWorkflows: initial.requiredDeploymentWorkflows ?? [],
  }));
  const [error, setError] = useState(null);
  const [tracking, setTracking] = useState(null);
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [lookup, setLookup] = useState(0);
  const [busy, setBusy] = useState(false);
  const credential = credentials.find(choice => choice.id === data.credentialBinding);
  const repository = existing ? data.repository : credential?.repository ?? data.repository;
  const ref = !existing && credential?.adapter === 'artifacts' ? credential.ref : data.ref;
  const title = existing ? (readOnly ? 'Repository configuration' : 'Configure repository') : 'Add repository';
  const field = (key) => ({ value: data[key], onChange: (event) => {
    const value = event.target.value;
    setData(current => ({ ...current, [key]: value }));
  } });
  const isGithub = (credential?.adapter ?? initial.adapter) === 'github';
  const updateNames = (key, value) => setData(current => ({ ...current, [key]: value }));

  useEffect(() => {
    setTracking(null);
    setError(null);
    if (!isGithub || readOnly || !/^[\w.-]+\/[\w.-]+$/.test(repository.trim()) || !ref.trim()) {
      setLoadingOptions(false);
      return;
    }
    setLoadingOptions(true);
    const request = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const result = await requestRegistrations({ repository: repository.trim(), ref: ref.trim(),
          credentialBinding: data.credentialBinding }, '/api/repository-options', request.signal);
        if (!request.signal.aborted) setTracking(result);
      } catch (failure) {
        if (!request.signal.aborted) setTracking({ error: failure.message, setupUrl: failure.setupUrl });
      } finally {
        if (!request.signal.aborted) setLoadingOptions(false);
      }
    }, 450);
    return () => { clearTimeout(timer); request.abort(); };
  }, [repository, ref, data.credentialBinding, isGithub, readOnly, lookup]);

  async function save(event) {
    event.preventDefault();
    if (busy || readOnly) return;
    setBusy(true);
    setError(null);
    try {
      const result = await requestRegistrations({
        binding: data.binding.trim(),
        repository: repository.trim(),
        credentialBinding: data.credentialBinding,
        ref: ref.trim(),
        executionTimeoutMs: Number(data.executionSeconds) * 1000,
        requiredChecks: data.requiredChecks,
        requiredDeploymentWorkflows: data.requiredDeploymentWorkflows,
        version: data.version,
      });
      onSaved(result.binding);
    } catch (failure) {
      setError(failure);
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
        <TextInput label="Inactivity timeout (seconds)" {...field('executionSeconds')}
          type="number" min={1} max={600} required readOnly={readOnly} />
      </div>
      {isGithub && <Section title="Checks and deployment tracking" collapsible defaultOpen>
        <div {...stylex.props(layout.stack, gap.md)}>
          {loadingOptions && <Status>Loading GitHub checks and workflows…</Status>}
          {(tracking?.error || tracking?.setupMessage) && <Status tone="warning">{tracking.error ?? tracking.setupMessage}</Status>}
          {tracking?.ok && (!tracking.checksAvailable || !tracking.workflowsAvailable) &&
            <Status tone="warning">GitHub did not return some tracking options. Check the App permissions or enter names manually.</Status>}
          <TrackingSelect label="Required check names" options={tracking?.checks} value={data.requiredChecks}
            disabled={readOnly} onChange={value => updateNames('requiredChecks', value)}
            help="Checks reported on the target branch and recent pull requests." />
          <TrackingSelect label="Deployment workflow names" options={tracking?.workflows} value={data.requiredDeploymentWorkflows}
            disabled={readOnly} onChange={value => updateNames('requiredDeploymentWorkflows', value)}
            help="Choose the workflows that deploy the target branch." />
          {!readOnly && <Section title="Enter names manually" collapsible>
            <TextArea label="Enter required check names manually" defaultValue={data.requiredChecks.join('\n')}
              key={'checks:'+data.requiredChecks.join('|')}
              onBlur={event => updateNames('requiredChecks', parseNames(event.target.value))} rows={2} />
            <TextArea label="Enter deployment workflow names manually" defaultValue={data.requiredDeploymentWorkflows.join('\n')}
              key={'deploy:'+data.requiredDeploymentWorkflows.join('|')}
              onBlur={event => updateNames('requiredDeploymentWorkflows', parseNames(event.target.value))} rows={2} />
          </Section>}
          {!readOnly && tracking && <div><Button onPress={() => setLookup(value => value + 1)}>Refresh from GitHub</Button></div>}
        </div>
      </Section>}
      {error && <Status tone="danger">{error.message}</Status>}
      {(error?.setupUrl || tracking?.setupUrl) && <a href={error?.setupUrl ?? tracking.setupUrl}
        target="_blank" rel="noreferrer" {...stylex.props(workspace.link)}>Open GitHub App setup</a>}
      {isGithub && (error || tracking?.error || tracking?.setupMessage) && /^[\w.-]+\/[\w.-]+$/.test(repository.trim()) &&
        <a href={'https://github.com/'+repository.trim()+'/settings'} target="_blank" rel="noreferrer"
          {...stylex.props(workspace.link)}>Open GitHub repository settings</a>}
      <div {...stylex.props(layout.row, gap.sm, workspace.end)}>
        <Button onPress={onClose} isDisabled={busy}>{readOnly ? 'Close' : 'Cancel'}</Button>
        {!readOnly && <Button type="submit" variant="primary" busy={busy}>Save repository</Button>}
      </div>
    </form>
  </Dialog>;
}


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
    { id: 'timeout', label: 'Inactivity (s)', kind: 'number', sortable: true, value: row => row.executionTimeoutMs / 1000 },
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
    {dialog && <RepositoryDialog selection={dialog.selection} credentials={data.credentials} canManage={data.canManage}
      onClose={() => setDialog(null)} onSaved={binding => {
        setDialog(null);
        void refresh('Saved ' + binding + '.');
      }} />}
  </Workspace>;
}
