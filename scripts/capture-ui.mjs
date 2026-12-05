import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { chromium } from "playwright";
import {dashboardSeries} from '../src/dashboard.mjs';
import uiWorker from "../src/ui/worker.mjs";

const root = new URL("..", import.meta.url).pathname;
const screenshot = join(root, "output/playwright/metis-operations.png");
const mobileScreenshot = join(root, "output/playwright/metis-operations-mobile.png");
const taskId='11111111-1111-4111-8111-111111111111',attemptId='22222222-2222-4222-8222-222222222222';
let progressRevision=1;
let credentialWaiting=true;
const checkoutObservation=()=>({phase:credentialWaiting?'credential_wait':'credential_granted',startedAt:Date.now()-900000,updatedAt:Date.now()-900000,endedAt:credentialWaiting?null:Date.now(),waitMs:900000,transportAttempt:1,active:true});
const taskFixture=()=>({task:{id:taskId,number:123,title:'Sequential verification smoke test',state:'running',waiting_reason:'receipt_retry',phase:'ready',created_by:'fixture@from-trees.com',created_at:1,instructions:'README-only fixture',data:{}},dependencies:[],events:[],attempts:[{id:attemptId,state:'running',url:`/tasks/${taskId}/attempts/${attemptId}`,queued_at:1,execution_started_at:1,result:null,credential_observation:checkoutObservation(),thread_id:credentialWaiting?null:'33333333-3333-4333-8333-333333333333',observed_progress:credentialWaiting?null:{running:true,updated_at:Math.floor(Date.now()/1000)-30,executionProgress:{elapsedMs:progressRevision*10000,idleMs:1000,lastEvent:'item.completed:command_execution',commandsTruncated:0,commands:[{hint:'pnpm_test',status:'running',startedMs:1000,elapsedMs:progressRevision*9000,outputTail:'Test suite progress '+progressRevision+' <script>window.injected=true</script>'}]}}}]});

const contentTypes = { ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8" };
const env = {
  ENVIRONMENT: "local",
  LOCAL_AUTH_ENABLED: "true",
  LOCAL_AUTH_EMAIL: "noah@from-trees.com",
  UI_STREAM_INTERVAL_MS: "100",
  UI_STREAM_LIFETIME_MS: "300",
  ASSETS: {
    async fetch(request) {
      const pathname = new URL(request.url).pathname.slice(1);
      const body = await readFile(join(root, "ui-assets", pathname));
      return new Response(body, { headers: { "content-type": contentTypes[extname(pathname)] } });
    },
  },
  CONTROL_PLANE: {
    async taskFiles(_email,request){
      assert.equal(request.method,'GET');
      assert.equal(new URL(request.url).pathname,'/api/tasks/'+taskId+'/attachments');
      return Response.json({files:[{id:'a'.repeat(64),name:'reference.png',size:1024,author:'planner:'+attemptId}]});
    },
    async dashboard(email,options){
      const now=Date.now()/1000;
      const attempts=[{id:attemptId,task_id:taskId,created_at:now-120,repository:'metis',ordinal:1}];
      return {status:200,body:JSON.stringify({...dashboardSeries({attempts,events:[{task_id:attemptId,state:'completed',created_at:now-60,sequence:1}],now,days:Number(options.days),repository:options.repository??null}),lifecycle:{published:0,deployed:0}})};
    },
    async nativeTasks(email,method,path){return {status:200,body:JSON.stringify(path.endsWith('/notes')?{notes:[],next:null}:path==='/api/tasks/board'?{counts:{draft:1,ready:31,planning:1,plan_ready:1,implementing:1,attention:1,completed:85},cards:[
      {id:'draft-fixture',number:127,title:'Draft a new request',lane:'draft',state:'draft',repositoryBinding:'metis'},
      {id:'planning-fixture',number:128,title:'Clarify the acceptance checks',lane:'planning',state:'planning',repositoryBinding:'metis'},
      {id:'plan-ready-fixture',number:129,title:'Implement the approved brief',lane:'plan_ready',state:'plan_ready',repositoryBinding:'metis'},
      {id:taskId,number:123,title:'Review board layout',lane:'ready',state:'retry_wait',last_credential_wait:{phase:'credential_reauthorization_required',waitMs:30000},retry_at:Math.floor(Date.now()/1000)+60,repositoryBinding:'metis'},
      {id:attemptId,number:124,title:'Verify the runner receipt',lane:'implementing',state:'running',waiting_reason:'receipt_retry',credential_observation:checkoutObservation(),repositoryBinding:'metis-sandbox'},
      {id:'attention-fixture',number:125,title:'Resolve branch feedback',lane:'attention',repositoryBinding:'cabinitron'},
      {id:'completed-fixture',number:126,title:'Review the submitted update',lane:'completed',repositoryBinding:'metis'},
      ...Array.from({length:30},(_,i)=>({id:'ready-'+i,number:200+i,title:'Verify queued change '+(i+1),lane:'ready',state:'ready',repositoryBinding:'metis'})),
      ...Array.from({length:30},(_,i)=>({id:'done-'+i,number:300+i,title:'Published change '+(i+1),lane:'completed',state:'completed',repositoryBinding:'metis'})),
    ]}:path==='/api/tasks'?{tasks:[taskFixture().task],bindings:[],total:1,order_version:0}:taskFixture())};},
  },
};

const server = createServer(async (incoming, outgoing) => {
  try {
    const request = new Request(`http://127.0.0.1${incoming.url}`, { method: incoming.method, headers: incoming.headers });
    const response = await uiWorker.fetch(request, env);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    outgoing.writeHead(500);
    outgoing.end(String(error));
  }
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const failures = [];
  page.on("console", (message) => { if (message.type() === "error") failures.push(message.text()); });
  page.on("pageerror", (error) => failures.push(error.message));
  await page.goto(`http://127.0.0.1:${address.port}/`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Operations", exact: true }).waitFor();
  const board = page.getByRole("region",{name:"Task board"});
  await board.getByRole("link",{name:"Review the submitted update metis"}).waitFor();
  await board.getByText('running · Waiting for Receipt', {exact:true}).waitFor();
  assert.equal(await board.getByText(/receipt retry/i).count(),0);
  await board.getByText(/Waiting for credentials/).waitFor();
  await board.getByText(/Reauthorize affected configured sessions/).waitFor();
  await board.getByText(/Retry eligible after/).waitFor();
  const columns=['Draft','Ready','Planning','Plan Ready','Implementing','Blocked','Completed'];
  const picker=page.getByRole('combobox',{name:'Board column'});
  for(const width of [1024,1440]){
    await page.setViewportSize({width,height:900});
    assert.equal(await picker.count(),0);
    const headings=board.getByRole('heading');
    assert.deepEqual(await headings.allTextContents(),columns);
    const [draft,ready,planning,planReady,implementing,blocked,completed]=await board.getByRole('region').evaluateAll(nodes=>nodes.map(node=>{
      const {top,left,right,bottom}=node.getBoundingClientRect();return {top,left,right,bottom};
    }));
    const topRow=[draft,ready,planning,planReady,implementing,completed];
    assert.ok(topRow.every((box,i)=>box.top===draft.top&&(!i||box.left>=topRow[i-1].right)));
    assert.equal(blocked.left,planning.left);assert.equal(blocked.right,implementing.right);
    assert.ok(blocked.top>planReady.bottom);assert.equal(blocked.bottom,completed.bottom);
    const content=page.getByRole('region',{name:'Workspace content',exact:true});
    assert.ok(await content.evaluate(el=>el.scrollHeight<=el.clientHeight+1),'Desktop workspace stays within its viewport');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'Only the board may scroll horizontally');
    if(width===1440)assert.ok(await board.evaluate(node=>node.scrollWidth<=node.clientWidth+1),'All columns should fit on a full desktop');
  }
  const readyLane=board.getByRole('region',{name:'Ready',exact:true});
  const completedLane=board.getByRole('region',{name:'Completed',exact:true});
  await completedLane.getByLabel('85 tasks',{exact:true}).waitFor();
  const headerTop=(await readyLane.getByRole('heading').boundingBox()).y;
  const readyBody=readyLane.locator('ul').locator('..');
  await readyBody.hover();await page.mouse.wheel(0,500);
  await page.waitForFunction(()=>document.getElementById('board-heading-ready').parentElement.nextElementSibling.scrollTop>0);
  assert.equal((await readyLane.getByRole('heading').boundingBox()).y,headerTop);
  assert.equal(await completedLane.locator('ul').locator('..').evaluate(el=>el.scrollTop),0);
  await readyBody.evaluate(el=>el.scrollTop=0);
  await board.getByRole('region',{name:'Plan Ready',exact:true}).getByRole('link',{name:/Implement the approved brief/}).waitFor();
  assert.equal(failures.length, 0, failures.join("\n"));
  await mkdir(join(root, "output/playwright"), { recursive: true });
  await page.screenshot({ path: screenshot, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await picker.inputValue(),'ready');
  for(const title of columns){
    await picker.selectOption({label:title});
    assert.deepEqual(await board.getByRole('heading').allTextContents(),[title]);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  }
  await picker.selectOption({label:'Ready'});
  await page.screenshot({ path: mobileScreenshot, fullPage: true });
  assert.equal(await board.evaluate(node=>getComputedStyle(node).gridTemplateColumns.split(" ").length),1);
  assert.equal(await page.getByRole("button",{name:"Open workspace navigation"}).isVisible(),true);
  await page.setViewportSize({width:1440,height:1000});
  await page.goto(`http://127.0.0.1:${address.port}/tasks`,{waitUntil:'domcontentloaded'});
  await assertReceiptWaiting(page);
  await page.goto(`http://127.0.0.1:${address.port}/tasks/${taskId}`,{waitUntil:'domcontentloaded'});
  await assertReceiptWaiting(page);
  await page.getByRole('link',{name:'reference.png',exact:true}).waitFor();
  await page.getByRole('heading',{name:'Credential checkout',exact:true}).waitFor();
  await page.getByText(/Waiting for credentials/).waitFor();
  await page.getByText('No Codex thread observed yet.',{exact:true}).waitFor();
  await page.getByRole('heading',{name:'Credential checkout',exact:true}).scrollIntoViewIfNeeded();
  await page.screenshot({path:join(root,'output/playwright/metis-credential-wait.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('heading',{name:'Credential checkout',exact:true}).scrollIntoViewIfNeeded();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
  await page.screenshot({path:join(root,'output/playwright/metis-credential-wait-mobile.png'),fullPage:true});
  await page.setViewportSize({width:1440,height:1000});
  credentialWaiting=false;
  await page.getByText(/Credentials granted; checkout finished/).waitFor({timeout:10000});
  await page.getByRole('heading',{name:'Execution progress',exact:true}).waitFor();
  assert.ok((await page.getByText(/updates may be stale/).count())>0);
  await page.getByText('Command timeline and diagnostic output', {exact:true}).click();
  await page.getByText('Test suite progress 1 <script>window.injected=true</script>',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.injected),undefined);
  progressRevision=2;
  await page.getByText('Test suite progress 2 <script>window.injected=true</script>',{exact:true}).waitFor({timeout:10000});
  assert.equal(await page.locator('details').filter({hasText:'Command timeline and diagnostic output'}).getAttribute('open'),'');
  await page.screenshot({path:join(root,'output/playwright/metis-live-task.png'),fullPage:true});
  await page.goto(`http://127.0.0.1:${address.port}/tasks/${taskId}/attempts/${attemptId}`,{waitUntil:'domcontentloaded'});
  await page.getByRole('heading',{name:'Attempt details',exact:true}).waitFor();
  await assertReceiptWaiting(page);
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
  await page.screenshot({path:join(root,'output/playwright/metis-live-task-mobile.png'),fullPage:true});
  await page.goto(`http://127.0.0.1:${address.port}/dashboard`,{waitUntil:'domcontentloaded'});
  await page.getByRole('heading',{name:'Execution dashboard',exact:true}).waitFor();
  await page.getByRole('table').waitFor();
  assert.equal(await page.getByRole('img').count(),6);
  assert.equal(await page.getByRole('row').count(),31);
  await page.getByLabel('Range',{exact:true}).selectOption('7');
  await page.waitForFunction(()=>document.querySelectorAll('tbody tr').length===7);
  await page.getByLabel('Repository',{exact:true}).selectOption('metis');
  await page.getByRole('table').waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
  await page.screenshot({path:join(root,'output/playwright/metis-dashboard-mobile.png'),fullPage:true});
  await page.setViewportSize({width:1440,height:1000});
  await page.screenshot({path:join(root,'output/playwright/metis-dashboard.png'),fullPage:true});
  assert.equal(failures.length,0,failures.join('\n'));
  console.log(`Rendered UI verified: ${screenshot}, ${mobileScreenshot}`);
} finally {
  await browser.close();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

// A receipt wait must never be presented as another execution attempt.
async function assertReceiptWaiting(page) {
  await page.getByText('Waiting for Receipt',{exact:true}).first().waitFor();
  assert.equal(await page.getByText(/^(Waiting: )?receipt retry$/i).count(),0);
  assert.equal(await page.getByRole('button',{name:'Retry cloud execution',exact:true}).count(),0);
  assert.equal(await page.getByText(/Automatic retry after/).count(),0);
}
