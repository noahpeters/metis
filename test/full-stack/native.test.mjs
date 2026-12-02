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

test("Native tasks round-trip through D1, control-plane RPC, and the rendered UI", { timeout: 120_000 }, async (t) => {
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
      { name: "control-plane", compatibilityFlags: ["rpc"], modules: controlPlaneModules, modulesRoot: root, d1Databases: { DB: "round-trip" }, bindings: { STANDALONE_CODEX_ENABLED: "true", NATIVE_CODEX_CAPACITY: "3", REPOSITORY_ADMIN_EMAILS: "tester@from-trees.com" }, serviceBindings: { CODEX_RUNTIME: "repository-fixture" },
        queueProducers: { DISPATCH_QUEUE: "repository-dispatch" },
        queueConsumers: { "repository-dispatch": { maxBatchTimeout: 0, retryDelay: 0 } },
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
            validateRepositoryRegistration() { return {ok:true}; }
            discoverRepositoryTrackingOptions({repository}) {
              return repository==='example/missing'
                ? {ok:false,message:'Add the repository to the GitHub App installation.',setupUrl:'https://github.com/organizations/example/settings/installations/555'}
                : {ok:true,checks:['verify'],workflows:['Publish catalog'],checksAvailable:true,workflowsAvailable:true};
            }
            repositoryCapabilities(binding) { return {configured:binding==="continuation-test"}; }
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
    ["Ready","In progress","Needs human attention","Completed"]);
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
  await page.getByRole("button",{name:"New task",exact:true}).click();
  await page.getByLabel("Title",{exact:true}).fill("Prepare task context");
  await page.getByRole("textbox",{name:"Instructions",exact:true}).fill("Create a context manifest and verify it.");
  await page.getByLabel("Task data (JSON object)").fill('{"project":"Metis"}');
  await page.getByRole("button",{name:"Save task",exact:true}).click();
  await page.getByRole("heading",{name:"Prepare task context",exact:true}).waitFor();
  const parentId=new URL(page.url()).pathname.split('/')[2];
  assert.equal(JSON.parse((await db.prepare("SELECT data_json FROM native_tasks WHERE id=?").bind(parentId).first()).data_json).project,"Metis");
  await page.getByRole("button",{name:"New task",exact:true}).click();
  await page.getByLabel("Title",{exact:true}).fill("Execute dependent task");
  await page.getByRole("textbox",{name:"Instructions",exact:true}).fill("Use the prepared context to write and test code.");
  await page.getByRole("button",{name:"Save task",exact:true}).click();
  await page.getByRole("heading",{name:"Execute dependent task",exact:true}).waitFor();
  const childId=new URL(page.url()).pathname.split('/')[2];
  await page.getByLabel("Dependencies (select tasks that must complete first)").selectOption(parentId);
  const depSaved=page.waitForResponse(r=>r.url().endsWith('/dependencies'));
  await page.getByRole("button",{name:"Save dependencies",exact:true}).click();
  assert.equal((await depSaved).status(),200);
  await page.getByRole("button",{name:"Mark ready",exact:true}).click();
  await page.getByRole("dialog",{name:"Execute dependent task"}).getByText("Waiting on dependencies",{exact:true}).waitFor();
  assert.equal((await db.prepare("SELECT dependency_id FROM native_task_dependencies WHERE task_id=?").bind(childId).first()).dependency_id,parentId);
  await page.screenshot({path:join(artifacts,"native-tasks-desktop.png"),fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:join(artifacts,"native-tasks-mobile.png"),fullPage:true});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.setViewportSize({width:1280,height:900});
  await page.getByRole("button",{name:"All tasks",exact:true}).click();
  await page.getByRole("row",{name:/Execute dependent task/}).waitFor();
  await page.screenshot({path:join(artifacts,"task-queue-desktop.png"),fullPage:true});
  await page.getByRole("button",{name:"Status filter",exact:true}).click();
  await page.getByRole("dialog",{name:"Status filter"}).getByRole("combobox",{name:"Value",exact:true}).selectOption("ready");
  await page.getByRole("button",{name:"Apply filter",exact:true}).click();
  await page.getByRole("row",{name:/Execute dependent task/}).waitFor();
  assert.equal(await page.getByRole("row",{name:/Prepare task context/}).count(),0);
  await page.getByRole("button",{name:"Clear filters",exact:true}).click();
  await page.getByRole("searchbox",{name:"Search Tasks"}).fill("Prepare task context");
  await page.getByRole("searchbox",{name:"Search Tasks"}).press("Enter");
  await page.getByRole("row",{name:/Prepare task context/}).waitFor();
  assert.equal(await page.getByRole("row",{name:/Execute dependent task/}).count(),0);
  await page.getByRole("row",{name:/Prepare task context/}).getByText("Prepare task context",{exact:true}).click();
  await page.getByRole("heading",{name:"Prepare task context",exact:true}).waitFor();
  assert.equal(new URL(page.url()).pathname,'/tasks/'+parentId);
  await page.getByRole("dialog",{name:"Prepare task context"}).waitFor();
  assert.equal(await page.getByRole("heading",{name:"Task queue",includeHidden:true}).isVisible(),true);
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
  await db.prepare("UPDATE native_tasks SET data_json=? WHERE id=?").bind(JSON.stringify({repositoryBinding:'example'}),parentId).run();
  await page.getByRole('button',{name:'Rework change',exact:true}).click();
  await page.getByLabel('Reason',{exact:true}).selectOption('resolve_conflicts');
  await page.getByLabel('Rework instructions',{exact:true}).fill('Resolve the conflicts against the new target base.');
  const rejectedRework=page.waitForResponse(r=>r.url().endsWith('/rework'));
  await page.getByRole('button',{name:'Start new attempt',exact:true}).click();
  assert.equal((await rejectedRework).status(),503);
  await page.getByRole('dialog',{name:'Rework submitted change'}).getByText('Repository binding is not configured',{exact:true}).waitFor();
  await page.getByRole('dialog',{name:'Rework submitted change'}).getByRole('button',{name:'Cancel',exact:true}).click();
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
  await page.getByRole("heading",{name:"Registered repository task",exact:true}).waitFor();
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
  assert.deepEqual(await page.getByRole("region",{name:"Task board"}).getByRole("heading").allTextContents(),
    ["Ready","In progress","Needs human attention","Completed"]);
  const completed = page.getByRole("region",{name:"Completed",exact:true});
  const card = completed.getByRole("link",{name:/Prepare task context example Completed/});
  await card.waitFor();
  assert.equal(await card.innerText(),"Prepare task context\nexample\nCompleted");
  await card.click();
  const drawer = page.getByRole("dialog",{name:"Prepare task context"});
  assert.equal(await drawer.evaluate(node=>getComputedStyle(node).colorScheme),"dark");
  await drawer.getByRole("heading",{name:"Task details",exact:true}).waitFor();
  await drawer.getByRole("link",{name:"Open submitted change"}).waitFor();
  assert.equal(new URL(page.url()).pathname,"/");
  await drawer.getByRole("button",{name:"Close Prepare task context"}).click();
  await page.getByRole("dialog").waitFor({state:"hidden"});
  await db.prepare(`UPDATE standalone_tasks SET result_json=json_set(result_json,'$.repository.publication.observation',json(?)) WHERE id=?`)
    .bind(JSON.stringify({review:{state:'integrated'},integration:{state:'integrated',revision:'landed'},deployment:{state:'succeeded',revision:'landed'}}),attemptId).run();
  await card.waitFor({state:"hidden",timeout:10000});
  assert.equal(diagnostics.filter((line) => line.startsWith("[pageerror]")).length, 0);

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
  await expectContinued();

  // Both Unblock entry points exercise the real UI-to-D1 route. No production
  // task or scheduler is involved in these local fixtures.
  const blockedTasks = ['Recover from the board','Recover from the drawer'];
  for(const title of blockedTasks){
    const id=crypto.randomUUID();
    const response=await mcp.nativeTasks(email,"POST","/api/tasks",{id,title,instructions:"Fixture",data:{}});
    assert.equal(response.status,201,response.body);
    await db.prepare("UPDATE native_tasks SET phase='ready',scheduling_state='blocked',blocker_json=? WHERE id=?")
      .bind(JSON.stringify({reason:'fixture_blocker',evidence:'Fixture evidence',intervention:'Resolve fixture',attempt_id:null}),id).run();
  }
  await page.goto("https://localhost/");
  const attention=page.getByRole("region",{name:"Needs human attention",exact:true});
  const boardItem=attention.locator("li").filter({hasText:blockedTasks[0]});
  const boardUnblock=page.waitForResponse(response=>response.url().endsWith("/unblock"));
  await boardItem.getByRole("button",{name:"Unblock",exact:true}).click();
  assert.equal((await boardUnblock).status(),202);
  await boardItem.waitFor({state:"hidden"});
  await attention.getByRole("link",{name:/Recover from the drawer/}).click();
  const unblockDrawer=page.getByRole("dialog",{name:blockedTasks[1]});
  const drawerUnblock=page.waitForResponse(response=>response.url().endsWith("/unblock"));
  await unblockDrawer.getByRole("button",{name:"Unblock",exact:true}).click();
  assert.equal((await drawerUnblock).status(),202);
  await unblockDrawer.getByRole("button",{name:"Unblock",exact:true}).waitFor({state:"hidden"});
  const audit=await db.prepare("SELECT count(*) AS count FROM native_task_history WHERE kind='unblocked' AND actor=?").bind(email).first();
  assert.equal(audit.count,2);

  async function expectContinued(){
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
