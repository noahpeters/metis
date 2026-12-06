import {execFileSync} from 'node:child_process';
import {copyFile, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const {CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account} = process.env;
const apps = [
  { id: process.env.METIS_UI_ACCESS_ID, name: 'Metis administration', domain: 'metis.from-trees.com/*' },
  { id: process.env.METIS_MCP_ACCESS_ID, name: 'Metis MCP', domain: 'metis-mcp.from-trees.com' },
];
const address = 'cloudflare_zero_trust_access_application.legacy';

export function owned(app, expected) {
  return app?.id === expected.id && app.name === expected.name && app.domain === expected.domain &&
    app.type === 'self_hosted' &&
    (app.destinations ?? []).every(d => d.type === 'public' && d.uri === expected.domain) &&
    (app.self_hosted_domains ?? []).every(d => d === expected.domain);
}

async function plan(expected, directory) {
  const {id, domain} = expected;
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/access/apps/${id}`, {
    headers: {Authorization: 'Bearer ' + token}, redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  if (response.status === 404) return null;
  const body = await response.json();
  if (!response.ok || !body.success || !owned(body.result, expected)) throw Error('Legacy Access application mismatch for ' + domain);
  for (const file of ['main.tf', '.terraform.lock.hcl']) await copyFile('infra/retire-access/' + file, join(directory, file));
  function terraform(args) {
    return execFileSync('terraform', ['-chdir=' + directory, ...args], {
      encoding: 'utf8', env: {...process.env, TF_VAR_account_id: account, TF_VAR_domain: domain},
    });
  }
  terraform(['init', '-input=false', '-lockfile=readonly']);
  terraform(['import', '-input=false', address, 'accounts/' + account + '/' + id]);
  terraform(['plan', '-destroy', '-input=false', '-out=retire.tfplan']);
  const changes = JSON.parse(terraform(['show', '-json', 'retire.tfplan'])).resource_changes;
  const change = changes?.[0];
  if (changes?.length !== 1 || change.address !== address || change.change.before.account_id !== account ||
      !owned(change.change.before, expected) || JSON.stringify(change.change.actions) !== '["delete"]') {
    throw Error('Unexpected retirement plan for ' + domain);
  }
  return () => terraform(['apply', '-input=false', 'retire.tfplan']);
}

if (import.meta.main) {
  if (process.env.GITHUB_EVENT_NAME !== 'push' || process.env.GITHUB_REF !== 'refs/heads/main' ||
      !token || !/^[a-f0-9]{32}$/.test(account ?? '') ||
      apps.some(app => !/^[a-f0-9-]{36}$/.test(app.id ?? '')) || apps[0].id === apps[1].id) {
    throw Error('Expected the reviewed production workflow and two distinct legacy app IDs');
  }
  const directories = [], changes = [];
  try {
    for (const app of apps) {
      const dir = await mkdtemp(join(tmpdir(), 'metis-access-'));
      directories.push(dir);
      changes.push(await plan(app, dir));
    }
    for (const apply of changes) if (apply) apply();
  } finally {
    for (const dir of directories) await rm(dir, {recursive: true, force: true});
  }
}
