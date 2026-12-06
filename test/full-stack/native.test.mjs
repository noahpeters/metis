import assert from "node:assert/strict";
import { readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { Miniflare, Log, LogLevel, convertV4MiniflareOptions } from "miniflare";
import { chromium } from "playwright";
import { build } from "esbuild";

const root = new URL("../..", import.meta.url).pathname;
const artifacts = join(root, "output", "full-stack");

async function migrate(db) {
  for (const name of (await readdir(join(root, "migrations"))).filter((name) => name.endsWith(".sql")).sort()) {
    // D1's exec() treats each newline as a separate statement. Repository
    // migrations format statements across lines, so normalize them first.
    const migration = (await readFile(join(root, "migrations", name), "utf8"))
      .replace(/^\s*--.*$/gm, "")
      .replace(/\r?\n/g, " ");
    await db.exec(migration);
  }
}

async function modulesFor(entrypoint) {
  const paths = (await readdir(join(root, "src"), { recursive: true }))
    .filter((name) => name.endsWith(".mjs"))
    .map((name) => join(root, "src", name));
  const entry = join(root, entrypoint);
  return [entry, ...paths.filter((path) => path !== entry)].map((path) => ({ type: "ESModule", path }));
}

test("Native tasks round-trip through D1, control-plane RPC, and the rendered UI", { timeout: 180_000 }, async (t) => {
  await mkdir(artifacts, { recursive: true });
  // Miniflare 5's constructor uses its new configuration model. Keep the
  // concise programmatic v4 options for this isolated test and convert them
  // explicitly rather than relying on the removed implicit conversion.
  const controlPlaneModules = await modulesFor("src/control-plane-entrypoint.mjs");
  const { outputFiles } = await build({
    entryPoints: [join(root, "src/ui/worker.mjs")], bundle: true, format: "esm", write: false,
  });
  const uiModules = [{ type: "ESModule", path: "ui-worker.mjs", contents: outputFiles[0].text }];
  const mf = new Miniflare(convertV4MiniflareOptions({
    compatibilityDate: "2026-08-30", cf: false, log: new Log(LogLevel.WARN),
    workers: [
      { name: "control-plane", r2Buckets: ["TASK_ATTACHMENTS"], compatibilityFlags: ["rpc"], modules: controlPlaneModules, modulesRoot: root, d1Databases: { DB: "round-trip" }, bindings: { PUBLIC_BASE_URL:"http://control-plane", STANDALONE_CODEX_ENABLED: "true", NATIVE_CODEX_CAPACITY: "1", REPOSITORY_ADMIN_EMAILS: "tester@from-trees.com" }, serviceBindings: { CODEX_RUNTIME: "repository-fixture" },
        queueProducers: { DISPATCH_QUEUE: "repository-dispatch", PLANNING_QUEUE: "planning-dispatch" },
        queueConsumers: { "repository-dispatch": { maxBatchTimeout: 0, retryDelay: 0 }, "planning-dispatch": { maxBatchSize: 1, maxBatchTimeout: 0, retryDelay: 0 } },
        workflows: { REPOSITORY_EXECUTION: { name: "test-repository-execution", className: "RepositoryExecution" } } },
      { name: "repository-fixture", compatibilityFlags: ["rpc"], d1Databases: { DB: "round-trip" },
        modules: [{ type: "ESModule", path: "repository-fixture.mjs", contents: `
          import { WorkerEntrypoint } from "cloudflare:workers";
          export default class extends WorkerEntrypoint {
            async repositoryCatalog() {
              const {results}=await this.env.DB.prepare("SELECT settings_json,version FROM repository_registrations").all();
              return {
                credentials:[{id:"github-app",adapter:"github"}],
                repositories:results.map(row=>({...JSON.parse(row.settings_json),version:row.version,adapter:"github",configured:true})),
              };
            }
            inspectRecoveredReview(input) {
              if (input.id!=='c'.repeat(32)||input.head!=='b'.repeat(40)||!input.pathsHash)throw Error('Unexpected review');
              return {state:'in_review'};
            }
            validateRepositoryRegistration() { return {ok:true}; }
            discoverRepositoryTrackingOptions({repository}) {
              return repository==='example/missing'
                ? {ok:false,message:'Add the repository to the GitHub App installation.',setupUrl:'https://github.com/organizations/example/settings/installations/555'}
                : {ok:true,checks:['verify'],workflows:['Publish catalog'],checksAvailable:true,workflowsAvailable:true};
            }
            repositoryCapabilities(binding) { return {configured:binding==="continuation-test"}; }
            reconcileStoppedRunner() { return {retrySafe:false}; }
            execute(task) {
              if(task.repositoryBinding!=="continuation-test")throw Error("unexpected binding");
              if(task.executionSlice===0)return {state:"continuing",reason:"execution_timeout",
                result:{containerStopped:true,credentialCheckin:"confirmed"}};
              if(task.executionSlice!==1)throw Error("unexpected slice");
              return {state:"completed",result:{operation:"codex_exec",taskId:task.taskId,
                billingMode:"included_subscription",exitCode:0,turnCompleted:true,
                threadId:"continued-through-workflow",commandCount:1,containerStopped:true}};
            }
          }
        ` }] },
      { name: "ui", compatibilityFlags: ["rpc"], modules: uiModules, modulesRoot: root, serviceBindings: { CONTROL_PLANE: "control-plane" }, assets: { directory: join(root, "ui-assets"), binding: "ASSETS", run_worker_first: true }, bindings: { ENVIRONMENT: "local", LOCAL_AUTH_ENABLED: "true", LOCAL_AUTH_EMAIL: "tester@from-trees.com", UI_STREAM_INTERVAL_MS: "100", UI_STREAM_LIFETIME_MS: "300" } },
      { name: "unauthorized-ui", compatibilityFlags: ["rpc"], modules: uiModules, modulesRoot: root, serviceBindings: { CONTROL_PLANE: "control-plane" }, assets: { directory: join(root, "ui-assets"), binding: "ASSETS", run_worker_first: true }, bindings: { ENVIRONMENT: "production", LOCAL_AUTH_ENABLED: "false" } },
    ],
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB", "control-plane");
  await migrate(db);
  const mcp = await mf.getWorker("control-plane");
  const nativeMcpUi = await mf.getWorker("ui");
  assert.equal((await nativeMcpUi.fetch("https://metis-mcp.from-trees.com/mcp", { method: "POST" })).status, 401);
  assert.equal((await nativeMcpUi.fetch("https://metis-mcp.from-trees.com/tasks")).status, 404);
  assert.equal((await mcp.chatgptMcp("outside@example.com", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
  const chatTaskId = crypto.randomUUID();
  const chatCreated = await mcp.chatgptMcp("tester@from-trees.com", {
    jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "create_task", arguments: {
      title: "Synthetic ChatGPT task", instructions: "Check ready capture.", initial_state: "ready", request_id: chatTaskId,
    } },
  });
  const chatResult = JSON.parse(chatCreated.body).result.structuredContent;
  assert.equal(chatResult.phase, "ready");
  assert.equal(chatResult.id, chatTaskId);
  assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM native_task_attempts WHERE task_id=?").bind(chatTaskId).first()).count, 0);
  await db.prepare("DELETE FROM native_tasks WHERE id=?").bind(chatTaskId).run();
  const ui = await mf.getWorker("ui");
  const unauthorizedUi = await mf.getWorker("unauthorized-ui");
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const diagnostics = [];
  page.on("console", (message) => diagnostics.push(`[console:${message.type()}] ${message.text()}`));
  page.on("response", (response) => diagnostics.push(`[response:${response.status()}] ${response.url()}`));
  page.on("requestfailed", (request) => diagnostics.push(`[requestfailed] ${request.url()} ${request.failure()?.errorText}`));
  page.on("pageerror", (error) => diagnostics.push(`[pageerror] ${error.stack || error.message}`));
  t.after(() => writeFile(join(artifacts, "diagnostics.log"), diagnostics.join("\n")));

  // Route Chromium through the real Miniflare fetcher rather than an HTTP mock.
  await page.route("https://localhost/**", async (route) => {
    const request = route.request();
    diagnostics.push(`[request] ${request.method()} ${request.url()}`);
    try {
      const headers = Object.fromEntries(Object.entries(request.headers()).filter(([name]) => ["accept", "content-type", "idempotency-key"].includes(name) || (name === "origin" && request.method() === "POST")));
      const response = await ui.fetch(request.url(), { method: request.method(), headers, body: request.method() === "GET" ? undefined : request.postDataBuffer() });
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
    } catch (error) {
      diagnostics.push(`[routeerror] ${request.url()} ${error.stack || error}`);
      await route.abort();
    }
  });

  await page.goto("https://localhost/");
  await page.getByRole("heading", { name: "Operations", exact: true }).waitFor();
  assert.equal(await page.locator("#workspace [data-theme]").getAttribute("data-theme"),"dark");
  assert.deepEqual(await page.getByRole("region",{name:"Task board"}).getByRole("heading").allTextContents(),
    ["Draft","Ready","Planning","Plan Ready","Implementing","Blocked","Completed"]);
  assert.equal(await page.getByRole("link", { name: "Operations",exact:true }).getAttribute("aria-current"), "page");
  assert.equal((await unauthorizedUi.fetch("https://localhost/")).status, 401);
  const binding = (await mf.getBindings("ui")).CONTROL_PLANE;
  assert.equal((await binding.uiStatus("attacker@example.com")).status, 401);
  assert.equal((await ui.fetch("https://localhost/api/repositories")).status, 404);

  // Native task capture uses the real authenticated UI -> RPC -> D1 boundary.
  assert.equal((await unauthorizedUi.fetch("https://localhost/tasks")).status,401);
  assert.equal((await binding.nativeTasks("attacker@example.com","GET","/api/tasks",null)).status,403);
  await page.getByRole("link",{name:"Tasks",exact:true}).click();
  assert.equal(await page.getByRole("link",{name:"Tasks",exact:true}).getAttribute("aria-current"),"page");
  assert.equal(await page.locator("#workspace [data-theme]").getAttribute("data-theme"),"dark");
  // Real D1 ordering, pagination and keyboard controls, with no runner admission.
  const priorityIds=[];
  for(let i=0;i<12;i++) {
    const id=crypto.randomUUID();priorityIds.push(id);
    assert.equal((await binding.nativeTasks('tester@from-trees.com','POST','/api/tasks',
      {id,title:'Priority fixture '+i,instructions:'Fixture only',data:{}})).status,201);
  }
  await page.reload();
  const taskTable = page.getByRole('grid', { name: 'Tasks', exact: true });
  const priorityRow = number => taskTable.getByRole('row', { name: new RegExp(`Priority fixture ${number}\\b`) });
  const priorityMenu = number => priorityRow(number).getByRole('button', { name: /actions$/ });
  const moveUp = page.getByRole('menuitem', { name: 'Move up', exact: true });
  const moveDown = page.getByRole('menuitem', { name: 'Move down', exact: true });
  await priorityMenu(0).click();
  assert.equal(await moveUp.isDisabled(), true);
  await page.keyboard.press('Escape');
  await moveUp.waitFor({ state: 'hidden' });
  await priorityMenu(9).click();
  await moveDown.click();
  await priorityRow(10).waitFor();
  await page.getByRole('button', { name: 'Next page', exact: true }).click();
  await priorityMenu(11).click();
  assert.equal(await moveDown.isDisabled(), true);
  await page.keyboard.press('Escape');
  let queue=JSON.parse((await binding.nativeTasks('tester@from-trees.com','GET','/api/tasks',null)).body);
  assert.equal(queue.tasks[9].id,priorityIds[10]);assert.equal(queue.tasks[10].id,priorityIds[9]);
  const concurrent=await Promise.all([
    binding.nativeTasks('tester@from-trees.com','POST',`/api/tasks/${priorityIds[1]}/move`,{direction:'up',neighbor_id:priorityIds[0],order_version:queue.order_version}),
    binding.nativeTasks('tester@from-trees.com','POST',`/api/tasks/${priorityIds[2]}/move`,{direction:'up',neighbor_id:priorityIds[1],order_version:queue.order_version})
  ]);
  assert.deepEqual(concurrent.map(response=>response.status).sort(),[200,409]);
  // Force a stale browser snapshot; the failed optimistic move must recover.
  await page.route('https://localhost/api/tasks/*/move',async route=>{
    await db.prepare('UPDATE native_task_order SET version=version+1 WHERE id=1').run();
    await route.fallback();
  });
  await priorityMenu(9).click();
  await moveUp.click();
  await page.getByText('Queue changed or matching neighbor changed; refresh before moving', { exact: false }).waitFor();
  await priorityRow(9).waitFor();
  await page.unroute('https://localhost/api/tasks/*/move');
  await page.getByLabel('Rows per page', { exact: true }).selectOption('25');
  await taskTable.getByRole('row').filter({ hasText: /Priority fixture/ }).nth(11).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Next page', exact: true }).isDisabled(), true);
  await page.reload();
  queue=JSON.parse((await binding.nativeTasks('tester@from-trees.com','GET','/api/tasks',null)).body);
  assert.equal(queue.tasks[9].id,priorityIds[10]);assert.equal(queue.tasks[10].id,priorityIds[9]);
  assert.equal((await db.prepare('SELECT count(DISTINCT priority_rank) AS n FROM native_tasks').first()).n,12);
  await db.batch(priorityIds.map(id=>db.prepare('DELETE FROM native_tasks WHERE id=?').bind(id)));
  await page.reload();
  await page.getByRole("button",{name:"New task",exact:true}).click();
  await page.getByLabel("Title",{exact:true}).fill("Prepare task context");
  await page.getByRole("textbox",{name:"Instructions",exact:true}).fill("Create a context manifest and verify it.");
  await page.getByLabel("Task data (JSON object)").fill('{"project":"Metis"}');
  await page.getByRole("button",{name:"Save task",exact:true}).click();
  await page.getByRole("heading",{name:/^#[0-9]+ Prepare task context$/}).waitFor();
  const parentId=new URL(page.url()).pathname.split('/')[2];
  const fileUrl='https://localhost/api/tasks/'+parentId+'/attachments';
  const fileInput=page.getByLabel('Add reference files',{exact:false});
  const reference=Buffer.from([137,80,78,71,13,10,26,10,0,255]);
  await fileInput.setInputFiles({name:'reference.png',mimeType:'image/png',buffer:reference});
  const fileLink=page.getByRole('link',{name:'reference.png',exact:true});
  await fileLink.waitFor();
  const download=await ui.fetch(new URL(await fileLink.getAttribute('href'),'https://localhost'));
  assert.deepEqual(Buffer.from(await download.arrayBuffer()),reference);
  assert.match(download.headers.get('content-disposition'),/^attachment/);
  const upload=body=>ui.fetch(fileUrl+'?name=limit.bin',{method:'POST',headers:{origin:'https://localhost'},body});
  assert.equal((await upload(Buffer.alloc(15*1024*1024))).status,201);
  assert.equal((await upload(Buffer.alloc(15*1024*1024))).status,201);
  assert.equal((await upload(Buffer.alloc(15*1024*1024+1))).status,413);
  assert.equal((await unauthorizedUi.fetch(fileUrl)).status,401);
  assert.equal((await ui.fetch(fileUrl+'?name=bad',{method:'POST',headers:{origin:'https://example.invalid'},body:'x'})).status,403);
  const fileList=await (await ui.fetch(fileUrl)).json();
  assert.equal(fileList.files.length,2);
  // A live planning grant belongs to exactly one task and expires when that planning run ends.
  const planId=crypto.randomUUID(),grant=crypto.randomUUID()+crypto.randomUUID();
  await db.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor) VALUES (?,'Plan with a diagram','running','codex')").bind(planId).run();
  await db.prepare("INSERT INTO native_planning_runs(id,task_id,context_json,attachment_token) VALUES (?,?,'{}',?)").bind(planId,parentId,grant).run();
  await db.prepare('UPDATE native_tasks SET planning_run_id=? WHERE id=?').bind(planId,parentId).run();
  const plannerUrl='https://control-plane/v1/tasks/'+parentId+'/attachments';
  const planner={method:'POST',headers:{authorization:'Bearer '+grant},body:'Review the attached drawing.'};
  assert.equal((await mcp.fetch(plannerUrl+'?name=plan.txt',planner)).status,201);
  assert.equal((await mcp.fetch(plannerUrl.replace(parentId,priorityIds[0])+'?name=plan.txt',planner)).status,403);
  const fromPlanner=(await (await ui.fetch(fileUrl)).json()).files.find(f=>f.name==='plan.txt');
  assert.equal(fromPlanner.author,'planner:'+planId);
  await db.prepare("UPDATE standalone_tasks SET state='completed' WHERE id=?").bind(planId).run();
  assert.equal((await mcp.fetch(plannerUrl,{headers:planner.headers})).status,401);
  await db.prepare('UPDATE native_tasks SET planning_run_id=NULL WHERE id=?').bind(parentId).run();
  await db.prepare('DELETE FROM native_planning_runs WHERE id=?').bind(planId).run();
  await page.reload();
  await fileLink.waitFor();

  assert.equal(JSON.parse((await db.prepare("SELECT data_json FROM native_tasks WHERE id=?").bind(parentId).first()).data_json).project,"Metis");
  await page.getByRole('textbox',{name:'Comment',exact:true}).fill('Human resolution: use fixture v2. <script>window.notesInjected=true</script> **Markdown**');
  await page.getByRole('button',{name:'Post comment',exact:true}).click();
  await page.getByRole('list',{name:'Task notes',exact:true}).getByText(/Human resolution: use fixture v2/).waitFor();
  assert.equal(await page.evaluate(()=>window.notesInjected),undefined);
  await page.reload();
  await page.getByRole('list',{name:'Task notes',exact:true}).getByText(/Human resolution: use fixture v2/).waitFor();
  const noteRow=await db.prepare('SELECT author_id,author_type,body FROM native_task_notes WHERE task_id=?').bind(parentId).first();
  assert.equal(noteRow.author_id,'tester@from-trees.com');assert.equal(noteRow.author_type,'human');
  await page.getByRole("button",{name:"New task",exact:true}).click();
  await page.getByLabel("Title",{exact:true}).fill("Execute dependent task");
  await page.getByRole("textbox",{name:"Instructions",exact:true}).fill("Use the prepared context to write and test code.");
  await page.getByRole("button",{name:"Save task",exact:true}).click();
  await page.getByRole("heading",{name:/^#[0-9]+ Execute dependent task$/}).waitFor();
  const childId=new URL(page.url()).pathname.split('/')[2];
  const parentNumber=(await db.prepare('SELECT number FROM native_tasks WHERE id=?').bind(parentId).first()).number;
  assert.ok(Number.isSafeInteger(parentNumber));
  await page.getByLabel('Task dependencies').getByRole('option',{name:new RegExp('^#'+parentNumber+' Prepare task context')}).waitFor();
  await page.getByLabel("Task dependencies").selectOption(parentId);
  const depSaved=page.waitForResponse(r=>r.url().endsWith('/dependencies'));
  await page.getByRole("button",{name:"Save dependencies",exact:true}).click();
  assert.equal((await depSaved).status(),200);
  // Read the updated version before the next optimistic mutation.
  await page.reload();
  await page.getByRole("button",{name:"Mark ready",exact:true}).click();
  await page.getByRole("button",{name:"Start cloud execution",exact:true}).waitFor();
  assert.equal(await page.getByRole("button",{name:"Start cloud execution",exact:true}).isDisabled(),true);
  assert.equal((await db.prepare("SELECT dependency_id FROM native_task_dependencies WHERE task_id=?").bind(childId).first()).dependency_id,parentId);
  await page.screenshot({path:join(artifacts,"native-tasks-desktop.png"),fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:join(artifacts,"native-tasks-mobile.png"),fullPage:true});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.setViewportSize({width:1280,height:900});
  await page.getByRole("button",{name:"All tasks",exact:true}).click();
  await page.getByRole("row",{name:/Execute dependent task/}).waitFor();
  await page.screenshot({path:join(artifacts,"task-queue-desktop.png"),fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:join(artifacts,"task-queue-mobile.png"),fullPage:true});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.setViewportSize({width:1280,height:900});
  const taskSearch = page.getByRole('searchbox', { name: 'Search Tasks', exact: true });
  await taskSearch.fill('#' + parentNumber);
  await taskSearch.press('Enter');
  await page.getByRole('row',{name:new RegExp('#'+parentNumber+' Prepare task context')}).waitFor();
  assert.equal(await page.getByRole('row',{name:/Execute dependent task/}).count(),0);
  await taskSearch.fill('');
  await taskSearch.press('Enter');
  await page.getByRole('row',{name:/Execute dependent task/}).waitFor();
  await page.getByLabel('Filter by status').selectOption('ready');
  await page.getByRole("row",{name:/Execute dependent task/}).waitFor();
  assert.equal(await page.getByRole("row",{name:/Prepare task context/}).count(),0);
  await page.getByLabel('Filter by status').selectOption('');
  await taskSearch.fill("Prepare task context");
  await taskSearch.press("Enter");
  await page.getByRole("row",{name:/Prepare task context/}).waitFor();
  assert.equal(await page.getByRole("row",{name:/Execute dependent task/}).count(),0);
  await taskTable.getByRole('row', { name: /Prepare task context/ }).press('Enter');
  await page.getByRole("heading",{name:/^#[0-9]+ Prepare task context$/}).waitFor();
  assert.equal(new URL(page.url()).pathname,'/tasks/'+parentId);
  await page.getByRole("dialog",{name:/^#[0-9]+ Prepare task context$/}).waitFor();
  assert.equal(await page.getByRole("heading",{name:"Task queue",includeHidden:true}).isVisible(),true);
  // Archive from the open panel; refresh both the panel and list without reload.
  await page.getByRole('button',{name:'Task actions',exact:true}).click();
  await page.getByRole('menuitem',{name:'Archive',exact:true}).click();
  await page.getByRole('dialog',{name:'Archive task',exact:true}).getByRole('button',{name:'Archive',exact:true}).click();
  await page.getByRole('dialog',{name:/^#[0-9]+ Prepare task context$/}).getByText('Archived',{exact:true}).waitFor();
  assert.equal((await db.prepare('SELECT phase FROM native_tasks WHERE id=?').bind(parentId).first()).phase,'draft');
  // Archived tasks retain their direct links and dependency relationships.
  await page.goto(`https://localhost/tasks/${parentId}`);
  await page.getByRole('dialog',{name:/^#[0-9]+ Prepare task context$/}).getByText('Archived',{exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:'Mark ready',exact:true}).count(),0);
  await page.getByRole('button',{name:'All tasks',exact:true}).click();
  await page.getByRole('combobox',{name:'Archive filter',exact:true}).selectOption('archived');
  const archivedRow=page.getByRole('row',{name:/Prepare task context/});
  await archivedRow.waitFor();
  await archivedRow.getByText('draft · Archived',{exact:true}).waitFor();
  // The archival indicator must not change lifecycle status filtering.
  await page.getByLabel('Filter by status').selectOption('draft');
  await archivedRow.waitFor();
  await page.getByLabel('Filter by status').selectOption('');
  await archivedRow.getByRole('button',{name:/^#[0-9]+ Prepare task context actions$/}).click();
  await page.getByRole('menuitem',{name:'Restore',exact:true}).click();
  await page.getByRole('dialog',{name:'Restore task',exact:true}).getByText(/Restoring Ready tasks can make them eligible for automatic dispatch/).waitFor();
  await page.getByRole('dialog',{name:'Restore task',exact:true}).getByRole('button',{name:'Restore',exact:true}).click();
  await archivedRow.waitFor({state:'hidden'});
  await page.getByRole('combobox',{name:'Archive filter',exact:true}).selectOption('unarchived');
  await page.getByRole('row',{name:/Prepare task context/}).waitFor();
  assert.equal((await db.prepare('SELECT archived_at FROM native_tasks WHERE id=?').bind(parentId).first()).archived_at,null);
  assert.equal((await db.prepare('SELECT dependency_id FROM native_task_dependencies WHERE task_id=?').bind(childId).first()).dependency_id,parentId);
  // Test list Archive, All filtering, then panel Restore as well.
  await page.getByRole('row',{name:/Prepare task context/}).getByRole('button',{name:/^#[0-9]+ Prepare task context actions$/}).click();
  await page.getByRole('menuitem',{name:'Archive',exact:true}).click();
  await page.getByRole('dialog',{name:'Archive task',exact:true}).getByRole('button',{name:'Archive',exact:true}).click();
  await page.getByRole('row',{name:/Prepare task context/}).waitFor({state:'hidden'});
  await page.getByRole('combobox',{name:'Archive filter',exact:true}).selectOption('all');
  await taskTable.getByRole('row', { name: /Prepare task context/ }).getByRole('button', { name: /actions$/ }).click();
  // A fast operator can reopen the task before its current version arrives.
  // Hold the detail GET until we have inspected the loading panel.
  const detailUrl='https://localhost/api/tasks/'+parentId;
  const fetched=page.waitForRequest(req=>req.method()==='GET'&&req.url()===detailUrl);
  const releaseDetail=Promise.withResolvers();
  await page.route(detailUrl,async route=>{await releaseDetail.promise;await route.fallback();},{times:1});
  try{
    await page.getByRole('menuitem', { name: 'Open', exact: true }).click();
    await fetched;
    assert.equal(await page.getByRole('button',{name:'Task actions',exact:true}).count(),0,'Previous task version must not expose Restore');
  }finally{releaseDetail.resolve();}
  await page.getByRole('button',{name:'Task actions',exact:true}).click();
  await page.getByRole('menuitem',{name:'Restore',exact:true}).click();
  await page.getByRole('dialog',{name:'Restore task',exact:true}).getByRole('button',{name:'Restore',exact:true}).click();
  await page.getByRole('button',{name:'Mark ready',exact:true}).waitFor();
  // Seed a provider receipt to verify the actual retained attempt deep link.
  const attemptId=crypto.randomUUID();
  await db.prepare("UPDATE native_tasks SET phase='ready' WHERE id=?").bind(parentId).run();
  await db.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,result_json) VALUES (?,'fixture execution','completed','codex',?)").bind(attemptId,JSON.stringify({threadId:'fixture-codex-thread',containerStopped:true,finalMessage:'Context verified',repository:{binding:'example',canRework:true,publication:{state:'published',receipt:{review:{id:'1',url:'https://github.com/example/project/pull/1'}}}}})).run();
  await db.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES (?,?,'tester@from-trees.com')").bind(attemptId,parentId).run();
  await page.goto(`https://localhost/tasks/${parentId}/attempts/${attemptId}`);
  await page.getByText('Codex thread: fixture-codex-thread',{exact:true}).waitFor();
  await page.getByText('Saved execution result',{exact:true}).click();
  await page.getByText(/"finalMessage": "Context verified"/).waitFor();
  await page.screenshot({path:join(artifacts,"native-task-attempt.png"),fullPage:true});
  // Render the same structured recovery states that MCP receives from task reads.
  for (const scenario of [
    {mode:'start_fresh',status:'missing',stopped:true,text:'Retry will start fresh.'},
    {mode:'unknown',status:'missing',stopped:false,text:'Retry recovery is unknown.'},
    {mode:'unknown',status:'unknown',stopped:true,text:'Retry recovery is unknown.',marker:true},
    {mode:'resume_checkpoint',status:'available',stopped:true,text:'Retry will restore the selected checkpoint, subject to restore validation.',saved:true},
    {mode:'start_fresh',status:'missing',stopped:true,text:'Retry will start fresh.',conflict:true},
  ]) {
    await db.prepare("UPDATE standalone_tasks SET state='blocked',error=?,result_json=? WHERE id=?")
      .bind(scenario.conflict?'Cloud runtime: repository_checkpoint_conflict':null,JSON.stringify({threadId:'fixture-codex-thread',containerStopped:scenario.stopped,executionProgress:{elapsedMs:5000,commands:[]}}),attemptId).run();
    await db.prepare("DELETE FROM repository_records WHERE key=?").bind('execution:'+attemptId).run();
    await db.prepare("DELETE FROM repository_records WHERE key=?").bind('checkpoint:'+attemptId+':2').run();
    if(scenario.marker)await db.prepare("INSERT INTO repository_records(key,value) VALUES(?,?)")
      .bind('checkpoint:'+attemptId+':2',JSON.stringify({executionSlice:2,status:'started',startedAtMs:100000})).run();
    if(scenario.saved)await db.prepare("INSERT INTO repository_records(key,value,updated_at) VALUES(?,?,123)")
      .bind('execution:'+attemptId,JSON.stringify({state:'checkpointed',slice:2,
        snapshot:{version:1,source:{adapter:'github',repository:'example/project',ref:'main'},adapterVersion:'1',revision:'base',content:{ref:'base-object',sha256:'a'.repeat(64)},instructions:[]},
        changeSet:{version:1,source:{adapter:'github',repository:'example/project',ref:'main'},baseRevision:'base',changes:[{path:'saved.txt',before:null,after:{sha256:'b'.repeat(64),mode:'100644',contentRef:'file-object'}}]}})).run();
    await page.reload();
    await page.getByText('For a new execution retry after this attempt: '+scenario.text,{exact:true}).waitFor();
    await page.getByText('Durable checkpoint: '+scenario.status+' · telemetry retained',{exact:true}).waitFor();
    await page.getByText('Retained telemetry is diagnostic history; a thread ID does not preserve the workspace or session.',{exact:true}).waitFor();
    if(scenario.saved)await page.getByText(new RegExp('Selected checkpoint \\(manifest verified\\): attempt '+attemptId+' · slice 2')).waitFor();
  }
  await db.prepare("UPDATE standalone_tasks SET state='completed',error=NULL,result_json=? WHERE id=?")
    .bind(JSON.stringify({containerStopped:true,repository:{binding:'example',canRework:true,publication:{state:'published',receipt:{review:{id:'1',url:'https://github.com/example/project/pull/1'}}}}}),attemptId).run();
  await page.reload();
  await db.prepare("UPDATE native_tasks SET data_json=? WHERE id=?").bind(JSON.stringify({repositoryBinding:'example'}),parentId).run();
  await page.getByRole('button',{name:'Rework change',exact:true}).click();
  await page.getByLabel('Reason',{exact:true}).selectOption('resolve_conflicts');
  await page.getByLabel('Rework instructions',{exact:true}).fill('Resolve the conflicts against the new target base.');
  const queuedRework=page.waitForResponse(r=>r.url().endsWith('/rework'));
  await page.getByRole('button',{name:'Queue rework',exact:true}).click();
  assert.equal((await queuedRework).status(),202);
  await page.getByText('Queued rework',{exact:true}).waitFor();
  await page.getByText('Resolve the conflicts against the new target base.',{exact:true}).waitFor();
  const queuedDetail=await (await ui.fetch('https://localhost/api/tasks/'+parentId)).json();
  assert.equal(queuedDetail.task.state,'queued_rework');
  assert.equal(queuedDetail.rework_requests[0].reason,'resolve_conflicts');
  const queuedBoard=await (await ui.fetch('https://localhost/api/tasks/board')).json();
  assert.equal(queuedBoard.cards.find(card=>card.id===parentId).queued_rework,1);
  // End this synthetic queue fixture before the existing lifecycle observation checks.
  await db.prepare("UPDATE native_rework_requests SET state='dispatched',dispatched_at=unixepoch() WHERE task_id=?").bind(parentId).run();
  await page.getByRole("button",{name:"All tasks",exact:true}).click();

  assert.equal((await unauthorizedUi.fetch("https://localhost/repositories")).status, 401);
  const crossOrigin = await ui.fetch("https://localhost/api/repository-registrations", {
    method:"POST", headers:{origin:"https://localhost:444","content-type":"application/json"}, body:"{}",
  });
  assert.equal(crossOrigin.status,403);
  await page.getByRole("link",{name:"Repositories",exact:true}).click();
  assert.equal(await page.getByRole("heading",{name:"GitHub issue intake"}).count(),0);
  assert.equal(await page.locator("#workspace [data-theme]").getAttribute("data-theme"),"dark");
  await page.getByRole("button",{name:"Add repository"}).click();
  await page.getByRole("dialog",{name:"Add repository"}).waitFor();
  await page.screenshot({path:join(artifacts,"repository-registration-dialog.png"),fullPage:true});
  assert.equal(await page.getByLabel("Codex Cloud environment URL").count(),0);
  await page.getByLabel("Repository",{exact:true}).fill("example/missing");
  const setup=page.getByRole("link",{name:"Open GitHub App setup"});
  await setup.waitFor();
  assert.equal(await setup.getAttribute("href"),"https://github.com/organizations/example/settings/installations/555");
  await page.getByLabel("Repository",{exact:true}).fill("example/project");
  await page.getByLabel("Task alias",{exact:true}).fill("browser-test");
  await page.getByLabel("Required check names",{exact:true}).selectOption("verify");
  await page.getByLabel("Deployment workflow names",{exact:true}).selectOption("Publish catalog");
  const addResponse=page.waitForResponse(response=>response.url().endsWith("/api/repository-registrations")&&response.request().method()==="POST");
  await page.getByRole("button",{name:"Save repository"}).click();
  const added=await addResponse;
  assert.equal(added.status(),201,await added.text());
  await page.getByRole("row",{name:/example\/project.*browser-test/}).waitFor();
  await page.getByRole("button",{name:"Repository browser-test actions"}).click();
  await page.getByRole("menuitem",{name:"Configure"}).click();
  assert.equal(await page.getByLabel("Required check names",{exact:true}).inputValue(),"verify");
  assert.equal(await page.getByLabel("Deployment workflow names",{exact:true}).inputValue(),"Publish catalog");
  await page.getByLabel("Inactivity timeout (seconds)").fill("120");
  const saveResponse=page.waitForResponse(response=>response.url().endsWith("/api/repository-registrations")&&response.request().method()==="POST");
  await page.getByRole("button",{name:"Save repository"}).click();
  const saved=await saveResponse;
  assert.equal(saved.status(),200,await saved.text());
  await page.getByRole("row",{name:/example\/project.*browser-test/}).getByText("120",{exact:true}).waitFor();
  assert.equal((await db.prepare("SELECT version FROM repository_registrations WHERE binding='browser-test'").first()).version,2);
  await page.screenshot({path:join(artifacts,"repositories-desktop.png"),fullPage:true});
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.screenshot({path:join(artifacts,"repositories-mobile.png"),fullPage:true});
  await page.getByRole("button",{name:"Open workspace navigation"}).click();
  await page.getByRole("link",{name:"Tasks",exact:true}).click();
  await page.getByRole("button",{name:"New task",exact:true}).click();
  await page.getByLabel("Repository",{exact:true}).selectOption("browser-test");
  assert.equal(JSON.parse(await page.getByLabel("Task data (JSON object)").inputValue()).repositoryBinding,"browser-test");

  await page.getByRole("textbox",{name:"Title",exact:true}).fill("Registered repository task");
  await page.getByRole("textbox",{name:"Instructions",exact:true}).fill("Read the registered repository.");
  await page.getByRole("button",{name:"Save task",exact:true}).click();
  await page.getByRole("heading",{name:/^#[0-9]+ Registered repository task$/}).waitFor();
  await page.getByRole("button",{name:"All tasks",exact:true}).click();
  await page.getByLabel("Filter by repository binding").selectOption("browser-test");
  await page.getByRole("row",{name:/Registered repository task/}).waitFor();
  assert.equal(await page.getByRole("row",{name:/Execute dependent task/}).count(),0);
  await page.getByLabel("Filter by repository binding").selectOption("-");
  await page.getByRole("row",{name:/Execute dependent task/}).waitFor();
  assert.equal(await page.getByRole("row",{name:/Registered repository task/}).count(),0);
  assert.equal((await ui.fetch("https://localhost/api/tasks?repositoryBinding=one&repositoryBinding=two")).status,400);
  await page.getByRole("button",{name:"Open workspace navigation"}).click();
  await page.getByRole("link",{name:"Operations",exact:true}).click();
  await page.getByRole("button",{name:"Open workspace navigation"}).click();
  assert.equal(await page.getByRole("link",{name:"Operations",exact:true}).getAttribute("aria-current"),"page");
  await page.getByRole("link",{name:"Operations",exact:true}).click();

  await page.getByRole("heading", { name: "Operations", exact: true }).waitFor();
  const columnPicker=page.getByRole('combobox',{name:'Board column'});
  assert.deepEqual(await page.getByRole('region',{name:'Task board'}).getByRole('heading').allTextContents(),['Ready']);
  await columnPicker.selectOption('completed');
  const completed = page.getByRole("region",{name:"Completed",exact:true});
  const card = completed.getByRole("link",{name:/^#[0-9]+ Prepare task context example/});
  await card.waitFor();
  assert.equal(await card.innerText(),`#${parentNumber} Prepare task context\nexample\ncompleted`);
  await card.click();
  const drawer = page.getByRole("dialog",{name:/^#[0-9]+ Prepare task context$/});
  assert.equal(await drawer.evaluate(node=>getComputedStyle(node).colorScheme),"dark");
  await drawer.getByRole("heading",{name:"Task details",exact:true}).waitFor();
  await drawer.getByRole("link",{name:"Open submitted change"}).waitFor();
  assert.equal(new URL(page.url()).pathname,"/");
  await drawer.getByRole("button",{name:/Close #[0-9]+ Prepare task context/}).click();
  await page.getByRole("dialog").waitFor({state:"hidden"});
  assert.equal(await columnPicker.inputValue(),'completed');
  await page.setViewportSize({width:1280,height:900});
  assert.equal(await columnPicker.count(),0);
  await db.prepare(`UPDATE standalone_tasks SET result_json=json_set(result_json,'$.repository.publication.observation',json(?)) WHERE id=?`)
    .bind(JSON.stringify({review:{state:'integrated'},integration:{state:'integrated',revision:'landed'},deployment:{state:'succeeded',revision:'landed'}}),attemptId).run();
  await card.waitFor({state:"hidden",timeout:10000});
  assert.equal(diagnostics.filter((line) => line.startsWith("[pageerror]")).length, 0);

  const missingEvidence = {state:'recovering',reason:'review_ui_evidence_required',detail:{
    message:'The completed change needs a valid before/after UI comparison.',
    evidence:{attemptId,stage:'after',code:'ui_capture_failed'},
  }};
  const setPublication = value => db.prepare(`UPDATE standalone_tasks
    SET result_json=json_set(result_json,'$.repository.publication',json(?)) WHERE id=?`)
    .bind(JSON.stringify(value),attemptId).run();
  const archivedParent = await db.prepare('SELECT version,archived_at,priority_rank FROM native_tasks WHERE id=?').bind(parentId).first();
  assert.ok(archivedParent.archived_at);
  assert.equal(archivedParent.priority_rank,0);
  const restored = await mcp.nativeTasks("tester@from-trees.com","POST",`/api/tasks/${parentId}/restore`,{
    version:archivedParent.version,request_id:crypto.randomUUID(),
  });
  assert.equal(restored.status,200);
  await setPublication(missingEvidence);
  const recoveringCard = page.getByRole('region',{name:'Implementing',exact:true}).getByRole('link',{name:/Prepare task context/});
  await recoveringCard.getByText('Automatic review publication recovery',{exact:true}).waitFor();
  await setPublication({...missingEvidence,state:'blocked',detail:{
    ...missingEvidence.detail,
    whyAutomationStopped:'The repository has no usable trusted capture command.',
    requiredAction:'Configure the trusted review capture command, then request evidence recovery.',
  }});
  const attentionCard = page.getByRole('region',{name:'Blocked',exact:true}).getByRole('link',{name:/Prepare task context/});
  await attentionCard.getByText(/Configure the trusted review capture command/).waitFor();
  await page.goto(`https://localhost/tasks/${parentId}/attempts/${attemptId}`);
  await page.getByText('The repository has no usable trusted capture command.',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Recover review evidence',exact:true}).waitFor();

  const continuationTask=crypto.randomUUID(),run=crypto.randomUUID(),email="tester@from-trees.com";
  const created=await mcp.nativeTasks(email,"POST","/api/tasks",{
    id:continuationTask,title:"Workflow continuation",instructions:"Exercise two repository slices.",
    data:{repositoryBinding:"continuation-test"}
  });
  assert.equal(created.status,201,created.body);
  const ready=await mcp.nativeTasks(email,"POST","/api/tasks/"+continuationTask+"/ready",{version:1});
  assert.equal(ready.status,200,ready.body);
  const queued=await mcp.nativeTasks(email,"POST",`/api/tasks/${continuationTask}/start`,{version:2,attempt_id:run});
  assert.equal(queued.status,202,queued.body);
  await expectContinued(run);

  const retiredTask=crypto.randomUUID(),retiredId=crypto.randomUUID();
  await db.batch([
    db.prepare("INSERT INTO native_tasks(id,title,instructions,phase,created_by) VALUES (?,'Interrupted task','Review its result','ready','tester@from-trees.com')").bind(retiredTask),
    db.prepare("UPDATE native_tasks SET data_json=? WHERE id=?").bind(JSON.stringify({repositoryBinding:'continuation-test'}),retiredTask),
    db.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,error) VALUES (?,'fixture execution','blocked','codex','Cloud runtime receipt unavailable; inspect before retrying')").bind(retiredId),
    db.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES (?,?,'tester@from-trees.com')").bind(retiredId,retiredTask),
  ]);
  await mcp.scheduled({cron:"*/10 * * * *",scheduledTime:Date.now()});
  const retired=(await db.prepare("SELECT result_json FROM standalone_tasks WHERE id=?").bind(retiredId).first()).result_json;
  assert.equal(JSON.parse(retired).runnerRetired,true);
  await page.goto(`https://localhost/tasks/${retiredTask}`);
  await page.getByText(/The runner stopped and its execution slot is free/).waitFor();
  assert.equal(await page.getByRole("button",{name:"Retry cloud execution"}).count(),0);
  await page.getByRole("button",{name:"Unblock with revised instructions",exact:true}).click();
  const revise=page.getByRole("dialog",{name:"Unblock with revised instructions",exact:true});
  const revisedInstructions='Verify the repository changes and hand off client checks separately.';
  await revise.getByRole("textbox",{name:"Retry instructions",exact:true}).fill(revisedInstructions);
  const unblock=page.waitForResponse(response=>response.url().endsWith('/unblock')&&response.request().method()==='POST');
  await revise.getByRole("button",{name:"Save instructions and unblock",exact:true}).click();
  assert.equal((await unblock).status(),200);
  await page.getByRole("button",{name:"Unblock",exact:true}).waitFor({state:"hidden"});
  const revised=await db.prepare("SELECT manual_unblocked_attempt_id,instructions FROM native_tasks WHERE id=?").bind(retiredTask).first();
  assert.equal(revised.manual_unblocked_attempt_id,retiredId);
  assert.equal(revised.instructions,revisedInstructions);
  assert.equal((await db.prepare("SELECT instructions FROM standalone_tasks WHERE id=?").bind(retiredId).first()).instructions,'fixture execution');


  const occupied=crypto.randomUUID();
  await db.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,execution_started_at) VALUES (?,'fixture running','running','codex',unixepoch())").bind(occupied).run();
  const force=page.getByRole("button",{name:"Force Immediate Run",exact:true});
  await force.click();
  const confirmation=page.getByRole("dialog",{name:"Force Immediate Run",exact:true});
  await confirmation.getByRole("button",{name:"Cancel",exact:true}).click();
  assert.equal((await db.prepare("SELECT COUNT(*) AS count FROM native_task_attempts WHERE task_id=?").bind(retiredTask).first()).count,1);
  await force.click();
  const submit=page.waitForResponse(response=>response.url().endsWith('/force-run')&&response.request().method()==='POST');
  await confirmation.getByRole("button",{name:"Force Immediate Run",exact:true}).click();
  const submitted=await submit;
  assert.equal(submitted.status(),202,await submitted.text());
  const {attempt_id:forceRun}=await submitted.json();
  assert.notEqual(forceRun,retiredId);
  await expectContinued(forceRun);
  const forced=await db.prepare("SELECT sent_at,force_immediate FROM native_task_attempts WHERE id=?").bind(forceRun).first();
  assert.equal(forced.force_immediate,1);assert.ok(forced.sent_at>0);

  // Operations provides the same one-click, versioned unblock without opening
  // task details or directly launching a runner.
  const boardTask=crypto.randomUUID(),boardAttempt=crypto.randomUUID();
  await db.batch([
    db.prepare("INSERT INTO native_tasks(id,title,instructions,phase,created_by) VALUES (?,'Board blocker','Resolve credential','ready','tester@from-trees.com')").bind(boardTask),
    db.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,error,result_json) VALUES (?,'fixture','blocked','codex','credential_reauthorization_required','{\"containerStopped\":true}')").bind(boardAttempt),
    db.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES (?,?,'tester@from-trees.com')").bind(boardAttempt,boardTask),
  ]);
  await page.goto('https://localhost/');
  const blockedCard=page.getByRole('listitem').filter({has:page.getByText(/^#[0-9]+ Board blocker$/)});
  await blockedCard.getByRole('button',{name:'Unblock',exact:true}).click();
  await blockedCard.getByRole('button',{name:'Unblock',exact:true}).waitFor({state:'hidden'});
  assert.equal((await db.prepare("SELECT phase,manual_unblocked_attempt_id FROM native_tasks WHERE id=?").bind(boardTask).first()).manual_unblocked_attempt_id,boardAttempt);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM native_task_attempts WHERE task_id=?").bind(boardTask).first()).n,1);
  const audit=await db.prepare("SELECT actor,created_at FROM native_task_history WHERE task_id=? AND kind='unblocked'").bind(boardTask).first();
  assert.equal(audit.actor,'tester@from-trees.com');assert.ok(audit.created_at);

  const recoveredTask=crypto.randomUUID(),recoveredAttempt=crypto.randomUUID();
  const recoveredSource={repository:'from-trees/cabinitron',adapter:'artifacts',ref:'main'},base='a'.repeat(40);
  await db.batch([
    db.prepare("INSERT INTO native_tasks(id,title,instructions,data_json,phase,created_by) VALUES (?,'Recovered design tools','Verify review',?,'ready',?)").bind(recoveredTask,JSON.stringify({repositoryBinding:'cabinitron'}),email),
    db.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor,result_json) VALUES (?,'Saved task','blocked','codex',?)").bind(recoveredAttempt,JSON.stringify({containerStopped:true,credentialCheckin:'unconfirmed'})),
    db.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES (?,?,?)").bind(recoveredAttempt,recoveredTask,email),
    db.prepare("INSERT INTO repository_records(key,value) VALUES (?,?)").bind('execution:'+recoveredAttempt,JSON.stringify({snapshot:{source:recoveredSource,revision:base},previousCheckpoint:{source:recoveredSource,baseRevision:base,changes:[{path:'server/mcp.ts'}]}}))
  ]);
  await page.goto('https://localhost/tasks/'+recoveredTask);
  const reviewInput=page.getByLabel('Native review ID',{exact:true});
  await page.getByText('Attach recovered Cabinitron review',{exact:true}).waitFor();
  if(!await reviewInput.isVisible())await page.getByText('Attach recovered Cabinitron review',{exact:true}).click();
  await reviewInput.fill('c'.repeat(32));
  await page.getByLabel('Reviewed commit',{exact:true}).fill('b'.repeat(40));
  await page.getByLabel('Additional reviewed files',{exact:false}).fill('help/article.md\nsrc/shared.ts');
  await page.getByRole('button',{name:'Verify and attach review'}).click();
  await page.getByRole('link',{name:'Open Cabinitron review'}).waitFor();
  await page.reload();
  assert.equal(await page.getByRole('link',{name:'Open Cabinitron review'}).getAttribute('href'),'https://cabinitron.com/reviews?diff='+'c'.repeat(32));
  await page.getByText('help/article.md',{exact:true}).waitFor();
  await page.getByText('src/shared.ts',{exact:true}).waitFor();
  assert.equal((await db.prepare('SELECT state FROM standalone_tasks WHERE id=?').bind(recoveredAttempt).first()).state,'blocked');

  const heldTask=crypto.randomUUID(),heldAttempt=crypto.randomUUID();
  await db.batch([
    db.prepare("INSERT INTO native_tasks(id,title,instructions,phase,created_by) VALUES (?,'Held slice','Run after deployment','ready',?)").bind(heldTask,email),
    db.prepare("INSERT INTO standalone_tasks(id,instructions,state,executor) VALUES (?,'Held slice','queued','codex')").bind(heldAttempt),
    db.prepare("INSERT INTO native_task_attempts(id,task_id,requested_by) VALUES (?,?,?)").bind(heldAttempt,heldTask,email),
    db.prepare("INSERT INTO runtime_release_hold(singleton,owner,expires_at) VALUES(1,'100-1',unixepoch()+60)"),
  ]);
  const claim=()=>db.prepare("UPDATE standalone_tasks SET state='running',execution_started_at=unixepoch() WHERE id=?").bind(heldAttempt).run();
  await assert.rejects(claim,/metis_runtime_deployment_hold/);
  const heldDetail=await (await ui.fetch('https://localhost/api/tasks/'+heldTask)).json();
  assert.equal(heldDetail.task.waiting_reason,'runtime_deployment');
  await db.prepare("DELETE FROM runtime_release_hold WHERE owner='100-1'").run();
  await claim();
  assert.equal((await db.prepare('SELECT slice FROM runtime_active_slices WHERE attempt_id=?').bind(heldAttempt).first()).slice,0);

  const planReadyTask=crypto.randomUUID();
  await db.prepare("INSERT INTO native_tasks(id,title,instructions,data_json,phase,created_by,execution_plan) VALUES (?,'Change the contact heading','Update contact heading','{}','ready',?,'Update and verify the rendered heading')").bind(planReadyTask,email).run();
  await page.goto('https://localhost/');
  await page.getByRole('region',{name:'Plan Ready',exact:true}).getByRole('link',{name:/Change the contact heading/}).waitFor();
  await page.getByRole('region',{name:'Implementing',exact:true}).waitFor();
  const planningFailure=JSON.stringify({tag:'blocked: planning',reason:'Which contact heading should change?'});
  await db.prepare("UPDATE native_tasks SET execution_plan=NULL,scheduling_blocker_json=? WHERE id=?").bind(planningFailure,planReadyTask).run();
  await page.reload();
  await page.getByRole('region',{name:'Blocked',exact:true}).getByRole('link',{name:/Change the contact heading.*blocked: planning/}).waitFor();

  async function expectContinued(run){
    const deadline=Date.now()+10_000;
    while(Date.now()<deadline){
      const row=await db.prepare("SELECT state,result_json FROM standalone_tasks WHERE id=?").bind(run).first();
      if(row?.state==="completed"){
        assert.equal(JSON.parse(row.result_json).threadId,"continued-through-workflow");
        return;
      }
      assert.ok(["queued","running"].includes(row?.state),JSON.stringify(row));
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.fail("The local Queue and Workflow did not complete both repository slices");
  }
});

test("Force Immediate Run completes three independent Workflows while scheduled workers are occupied", {timeout:90000}, async t=>{
  const mf=new Miniflare(convertV4MiniflareOptions({
    compatibilityDate:"2026-08-30",cf:false,log:new Log(LogLevel.WARN),workers:[
      {name:"operator",compatibilityFlags:["rpc"],serviceBindings:{CONTROL:"control-plane"},modules:[{type:"ESModule",path:"operator.mjs",contents:`
        export default {async fetch(request,env){
          const {id,requestId}=await request.json();
          const r=await env.CONTROL.nativeTasks("tester@from-trees.com","POST","/api/tasks/"+id+"/force-run",{version:1,attempt_id:requestId,confirmed:true});
          return new Response(r.body,{status:r.status});
        }}`}]},
      {name:"control-plane",compatibilityFlags:["rpc"],modules:await modulesFor("src/control-plane-entrypoint.mjs"),modulesRoot:root,
        d1Databases:{DB:"direct-workflows"},bindings:{NATIVE_TASK_PLANNING:"required",STANDALONE_CODEX_ENABLED:"true",PUBLIC_BASE_URL:"http://control-plane"},
        serviceBindings:{CODEX_RUNTIME:"direct-runtime"},workflows:{REPOSITORY_EXECUTION:{name:"direct-execution",className:"RepositoryExecution"}}},
      {name:"direct-runtime",compatibilityFlags:["rpc"],d1Databases:{DB:"direct-workflows"},
        modules:[{type:"ESModule",path:"direct-runtime.mjs",contents:`
          import {WorkerEntrypoint} from "cloudflare:workers";
          export default class extends WorkerEntrypoint {
            async execute(task){
              const planning=task.verification==='intake_plan_v1';
              if(!planning){
                await this.env.DB.prepare("INSERT INTO direct_observations(id) VALUES (?)").bind(task.taskId).run();
                for(let n=0;n<150;n++){
                  if((await this.env.DB.prepare("SELECT permitted FROM direct_observations WHERE id=?").bind(task.taskId).first()).permitted)break;
                  if(n===149)throw Error("Timed out waiting for independent starts");
                  await new Promise(r=>setTimeout(r,150));
                }
              }
              return {state:'completed',result:{operation:'codex_exec',taskId:task.taskId,billingMode:'included_subscription',
                exitCode:0,turnCompleted:true,threadId:'fixture',commandCount:planning?0:1,containerStopped:true,credentialCheckin:'confirmed',
                ...(planning?{intake:{decision:'ready',outcome:'Update the requested text.',steps:['Apply the supplied text.'],checks:['Verify rendered text.'],questions:[]}}:{})}};
            }
          }`}]}
    ]}));
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database("DB","control-plane");
  await migrate(db);
  await db.exec("CREATE TABLE direct_observations(id TEXT PRIMARY KEY,permitted INTEGER DEFAULT 0)");
  await db.exec("INSERT INTO standalone_tasks(id,instructions,state,executor,verification) VALUES ('scheduled-plan','Scheduled planning','running','codex','intake_plan_v1'),('scheduled-impl','Scheduled implementation','running','codex',NULL)");
  const ids=Array.from({length:4},()=>crypto.randomUUID());
  for(const id of ids)await db.prepare("INSERT INTO native_tasks(id,title,instructions,phase,created_by) VALUES (?,'Edit text','Update the heading','ready','tester@from-trees.com')").bind(id).run();
  const start=id=>mf.dispatchFetch("http://localhost/force-run",{method:"POST",body:JSON.stringify({id,requestId:crypto.randomUUID()})});
  const admitted=await Promise.all(ids.map(start));
  assert.deepEqual(admitted.map(r=>r.status).sort(),[202,202,202,409]);
  assert.equal((await admitted.find(r=>r.status===409).json()).blocker.reason,"force_capacity");
  async function waitForCount(query){
    for(let n=0;n<150;n++){
      if((await db.prepare(query).first()).n===3)return;
      await new Promise(r=>setTimeout(r,150));
    }
    assert.fail(query+" "+JSON.stringify((await db.prepare("SELECT id,state,error FROM standalone_tasks").all()).results));
  }
  await waitForCount("SELECT count(*) AS n FROM direct_observations");
  await db.exec("UPDATE direct_observations SET permitted=1");
  await waitForCount("SELECT count(*) AS n FROM native_task_attempts a JOIN standalone_tasks s ON s.id=a.id WHERE a.force_immediate=1 AND s.state='completed'");
  assert.equal((await db.prepare("SELECT count(*) AS n FROM standalone_tasks WHERE id LIKE 'scheduled-%' AND state='running'").first()).n,2);
});
