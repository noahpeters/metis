import {spawnSync} from 'node:child_process';

const bucket = 'metis-task-attachments';
const address = 'cloudflare_r2_bucket.task_attachments';

export async function importAttachmentBucket(accountId, apiToken, {request = fetch, run = spawnSync} = {}) {
  const tf = args => ['-chdir=infra/production', ...args];
  if (run('terraform', tf(['state', 'show', address]), {stdio: 'ignore'}).status === 0) return;
  const response = await request(`https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${bucket}`, {
    headers: {Authorization: `Bearer ${apiToken}`},
    signal: AbortSignal.timeout(15000),
  });
  const payload = await response.json();
  if (response.status === 404 && payload.success === false && payload.errors?.some(error => error.code === 10006)) return;
  if (!response.ok || payload.success !== true || payload.result?.name !== bucket ||
      (payload.result.jurisdiction && payload.result.jurisdiction !== 'default')) {
    throw Error(`Could not verify the production task attachment bucket (HTTP ${response.status}).`);
  }
  const imported = run('terraform', tf(['import', '-input=false', address, `${accountId}/${bucket}/default`]), {stdio: 'inherit'});
  if (imported.status !== 0) throw Error('Could not import the verified task attachment bucket into release state.');
}

if (import.meta.main) {
  const {TF_VAR_cloudflare_account_id: account, TF_VAR_cloudflare_api_token: token} = process.env;
  if (!account || !token) throw Error('Missing production account or API credential');
  await importAttachmentBucket(account, token);
}
