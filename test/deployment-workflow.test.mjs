import test from "node:test";
import { FORCE_RUNNER_LIMIT } from "../src/codex-capacity.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

test("routine production deployment preserves secrets and deploys both Workers", async () => {
  const workflow = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.doesNotMatch(workflow, /wrangler (?:versions )?secret put/);
  assert.doesNotMatch(workflow, /METIS_PROJECT_USER_TOKEN/);
  assert.match(workflow, /environment: production/);
  assert.match(workflow, /npm run db:migrate:production/);
  assert.match(workflow, /npm run deploy:production/);
  assert.match(workflow, /npm run deploy:ui:production/);
  assert.match(workflow, /node scripts\/wait-for-merge-checks.mjs/);
  assert.match(workflow, /terraform-apply:/);
  assert.match(workflow, /needs: terraform-apply/);
  assert.match(workflow, /environment: production/);
  assert.doesNotMatch(workflow, /TERRAFORM_STATE_ACCESS_KEY_ID|TERRAFORM_STATE_SECRET_ACCESS_KEY/);
  assert.doesNotMatch(workflow, /AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY/);
  assert.doesNotMatch(workflow, /CLOUDFLARE_ZONE_ID|CLOUDFLARE_ACCESS_TEAM_DOMAIN|CLOUDFLARE_ACCESS_AUDIENCE/);
  assert.match(workflow, /curl --fail --silent --show-error --retry 12 --retry-all-errors --retry-delay 5 --connect-timeout 10 --max-time 15 https:\/\/metis-control-plane\.gr4gwzrfq2\.workers\.dev\/health/);
  assert.match(workflow, /GITHUB_STEP_SUMMARY/);
  assert.doesNotMatch(workflow, /complete-production-cutover/i);
});

test("checks start for each merge while production retains the existing release queue",async()=>{
  const checks=await readFile('.github/workflows/checks.yml','utf8');
  const release=await readFile('.github/workflows/ci.yml','utf8');
  assert.match(checks,/pull_request:/);
  assert.match(checks,/github.event_name == 'pull_request' && github.ref \|\| github.run_id/);
  assert.match(checks,/^  verify:/m);
  assert.match(checks,/^  terraform-plan:/m);
  assert.doesNotMatch(checks,/^    needs:|terraform apply|npm run deploy:/m);
  assert.match(release,/group: metis-\$\{\{ github.ref \}\}\n  queue: max/);
  assert.doesNotMatch(release,/^  verify:|pull_request:/m);
  assert.ok(release.indexOf('node scripts/wait-for-merge-checks.mjs')<release.indexOf('Apply reviewed infrastructure'));
});

test("control-plane deployments retain dashboard-managed encrypted secrets", () => {
  const config = readFileSync("wrangler.jsonc", "utf8");
  assert.match(config, /"keep_vars": true/);
});

test("cutover checks both isolated Access destinations and runs after UI deployment", async () => {
  const {owned} = await import('../infra/retire-access/retire.mjs');
  const expected = {id: 'fixture', name: 'Metis MCP', domain: 'metis-mcp.from-trees.com'};
  const app = {...expected, type: 'self_hosted', destinations: [{type: 'public', uri: expected.domain}]};
  assert.ok(owned(app, expected));
  assert.equal(owned({...app, id: 'other'}, expected), false);
  assert.equal(owned({...app, self_hosted_domains: ['other.example']}, expected), false);
  assert.equal(owned({...app, destinations: [...app.destinations, {type: 'public', uri: '*.from-trees.com'}]}, expected), false);
  const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
  assert.ok(workflow.indexOf('scripts/check-custos.mjs registration') < workflow.indexOf('npm run deploy:ui:production'));
  assert.ok(workflow.indexOf('npm run deploy:ui:production') < workflow.indexOf('infra/retire-access/retire.mjs'));
});

test('fresh release state imports the existing attachment bucket and accepts only a verified missing bucket for creation',async()=>{
  const {importAttachmentBucket}=await import('../infra/production/import-attachment-bucket.mjs');
  const calls=[];
  let tracked=false;
  const run=(_command,args)=>{calls.push(args);return {status:args.includes('import')||tracked?0:1};};
  async function check(status,body){
    await importAttachmentBucket('account','synthetic',{run,request:async url=>{
      assert.equal(url,'https://api.cloudflare.com/client/v4/accounts/account/r2/buckets/metis-task-attachments');
      return Response.json(body,{status});
    }});
  }
  await check(404,{success:false,errors:[{code:10006}]});
  assert.equal(calls.length,1);
  await check(200,{success:true,result:{name:'metis-task-attachments'}});
  assert.deepEqual(calls.at(-1).slice(-3),['-input=false','cloudflare_r2_bucket.task_attachments','account/metis-task-attachments/default']);
  for(const [status,body] of [[403,{success:false}],[404,{success:false,errors:[]}],[200,{success:true,result:{name:'another-bucket'}}]]){
    await assert.rejects(check(status,body),/Could not verify/);
  }
  tracked=true;
  await importAttachmentBucket('account','synthetic',{run,request:()=>assert.fail('Already tracked')});
  assert.equal(calls.filter(args=>args.includes('import')).length,1);
});

test("administration API uses capability-bound service RPC", () => {
  const controlPlane = readFileSync("wrangler.jsonc", "utf8");
  const entrypoint = readFileSync("src/control-plane-entrypoint.mjs", "utf8");
  const uiApi = readFileSync("src/ui/api.mjs", "utf8");
  assert.match(controlPlane, /"main": "src\/control-plane-entrypoint\.mjs"/);
  assert.match(entrypoint, /extends WorkerEntrypoint/);
  assert.match(uiApi, /CONTROL_PLANE\.uiStatus/);
  assert.doesNotMatch(uiApi, /CONTROL_PLANE\.fetch|UI_BINDING_TOKEN|X-Metis-UI-Binding/);
});

test("only task attachments provision private R2 storage in production", async () => {
  const { readdir } = await import('node:fs/promises');
  const files = (await readdir('infra/production')).filter(name => name.endsWith('.tf'));
  const terraform=(await Promise.all(files.map(file=>readFile('infra/production/'+file,'utf8')))).join('\n');
  assert.deepEqual([...terraform.matchAll(/resource "cloudflare_r2_bucket" "([^"]+)"/g)].map(m=>m[1]),['task_attachments']);
  const config = JSON.parse(await readFile('wrangler.jsonc', 'utf8'));
  assert.deepEqual(config.r2_buckets,[{binding:'TASK_ATTACHMENTS',bucket_name:'metis-task-attachments'}]);
  assert.equal(config.keep_vars, true);
  assert.equal(config.queues.consumers[0].max_retries, 3);
  assert.equal(config.queues.consumers[0].dead_letter_queue, 'metis-dead-letter');
  assert.equal(config.vars.STANDALONE_DISPATCH_TOKEN, undefined);
});

test('the dedicated planning queue is provisioned and independently delivers one message at a time',async()=>{
  const config=JSON.parse(await readFile('wrangler.jsonc','utf8'));
  const binding=config.queues.producers.find(queue=>queue.binding==='PLANNING_QUEUE');
  assert.equal(binding.queue,'metis-planning');
  const consumer=config.queues.consumers.find(queue=>queue.queue===binding.queue);
  assert.equal(consumer.max_concurrency,1);
  assert.equal(consumer.max_batch_size,1);
  assert.equal(consumer.dead_letter_queue,'metis-dead-letter');
  const terraform=await readFile('infra/production/main.tf','utf8');
  assert.match(terraform,/resource "cloudflare_queue" "planning" \{[^}]*queue_name\s*=\s*"metis-planning"/);
  const planner=await readFile('src/native-planning.mjs','utf8');
  assert.doesNotMatch(planner,/env\.DISPATCH_QUEUE/);
});

test('cloud Codex runtime is private, separately provisioned and subscription-only', async()=>{
  const runtime=JSON.parse(await readFile('wrangler.codex.jsonc','utf8'));
  const main=JSON.parse(await readFile('wrangler.jsonc','utf8'));
  assert.equal(runtime.workers_dev,false);assert.equal(runtime.containers.length,1);assert.equal(runtime.containers[0].max_instances,6);
  assert.equal(FORCE_RUNNER_LIMIT,3);
  assert.equal(main.vars.NATIVE_CODEX_CAPACITY,'1');
  assert.deepEqual(main.services,[{binding:'CODEX_RUNTIME',service:'metis-codex-runtime'}]);
  assert.equal(main.vars.STANDALONE_CODEX_ENABLED,undefined);
  assert.equal(runtime.keep_vars,true);assert.equal(runtime.r2_buckets,undefined);
  const source=await readFile('runtime/cloud/entrypoint.mjs','utf8');
  assert.deepEqual(runtime.services.find(item=>item.binding==='CREDENTIAL_BROKER'),{
    binding:'CREDENTIAL_BROKER',service:'credential-broker',entrypoint:'NativeCodexRunner',
  });
  assert.doesNotMatch(source,/CODEX_SUBSCRIPTION_AUTH_JSON|OPENAI_API_KEY/);assert.match(source,/fetch\(\) \{return new Response\('Not found'/);
  const workflow=await readFile('.github/workflows/ci.yml','utf8');
  assert.ok(workflow.indexOf('npm run deploy:codex:production')<workflow.indexOf('npm run deploy:production -- --secrets-file'));
  assert.match(await readFile('.github/workflows/checks.yml','utf8'),/docker build --platform linux\/amd64/);
  assert.doesNotMatch(workflow,/CODEX_SUBSCRIPTION_AUTH_JSON|OPENAI_API_KEY/);
  const image=await readFile('runtime/container/Dockerfile','utf8');
  assert.match(image,/@openai\/codex@0\.163\.0/);assert.doesNotMatch(image,/ARG.*(?:AUTH|TOKEN|SECRET)|ENV.*(?:AUTH|TOKEN|SECRET)/);
});
