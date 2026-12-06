import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {FileRepositoryStore} from '../runtime/repositories/store.mjs';
import {createGitHubAdapter,createArtifactsAdapter} from '../runtime/repositories/adapter.mjs';
import {publicationIntent} from '../src/repository-adapters/contract.mjs';
import {png} from './fixtures/review-png.mjs';
import {changeSetDigest} from '../src/repository-adapters/contract.mjs';
import {runRepositoryTask} from '../runtime/repositories/run.mjs';
import {cabinitronRepository} from '../runtime/repositories/cabinitron-review.mjs';
const git=(cwd,...args)=>execFileSync('git',args,{cwd,env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_AUTHOR_NAME:'Test',GIT_AUTHOR_EMAIL:'test@example.invalid',GIT_COMMITTER_NAME:'Test',GIT_COMMITTER_EMAIL:'test@example.invalid'},encoding:'utf8',stdio:['pipe','pipe','pipe']}).trim();
async function fixture(t,kind='github',repository='example/project'){
  const root=await mkdtemp(join(tmpdir(),'metis-adapter-test-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const origin=join(root,'origin.git'),seed=join(root,'seed'),workspace=join(root,'workspace');await mkdir(seed);await mkdir(workspace);git(root,'init','--bare',origin);git(seed,'init','-b','main');await writeFile(join(seed,'AGENTS.md'),'Use tests.');await writeFile(join(seed,'app.txt'),'original\n');await writeFile(join(seed,'.gitignore'),'ignored/\n');git(seed,'add','.');git(seed,'commit','-m','base');git(seed,'remote','add','origin',origin);git(seed,'push','origin','main');
  const store=await new FileRepositoryStore(join(root,'durable')).init(),source={adapter:kind,repository,ref:'main'},reviews=[],comments=[];let createCalls=0,loseCreate=false;
  const fetchImpl=async(url,options={})=>{
    const u=new URL(url),body=options.body?JSON.parse(options.body):null;let data;
    if(kind==='github'){
      if(u.pathname==='/repos/'+source.repository)data={private:false,full_name:source.repository};
      else if(u.pathname.endsWith('/pulls')&&options.method==='POST') {createCalls++;const head=git(root,'--git-dir='+origin,'rev-parse','refs/heads/'+body.head);const row={number:1,head:{sha:head,ref:body.head,repo:{full_name:source.repository}},base:{ref:body.base},state:'open',merged:false,html_url:'https://github.com/example/project/pull/1',body:body.body};reviews.push(row);if(loseCreate){loseCreate=false;throw Error('lost response');}data=row;}
      else if(/\/pulls$/.test(u.pathname))data=reviews.map(r=>({...r,head:{...r.head,sha:git(root,'--git-dir='+origin,'rev-parse','refs/heads/'+r.head.ref)}}));
      else if(/\/pulls\/1$/.test(u.pathname)){const row=reviews[0];data={...row,head:{...row.head,sha:git(root,'--git-dir='+origin,'rev-parse','refs/heads/'+row.head.ref)}};}
      else if(u.pathname.endsWith('/comments')){if(options.method==='POST'){comments.push({id:comments.length+1,body:body.body});data=comments.at(-1);}else data=comments;}
      else if(u.pathname.endsWith('/status'))data={state:'success',statuses:[{state:'success'}]};
      else if(u.pathname.endsWith('/check-runs'))data={total_count:1,check_runs:[{status:'completed',conclusion:'success'}]};
      else throw Error('unexpected '+u.pathname);
    } else {
      if(u.pathname==='/api/operator/reviews'&&options.method==='POST'){createCalls++;data={id:'a'.repeat(32),head:body.head,base:body.base,parentId:body.parentId,branch:body.branch,status:'open',description:body.description,approvedBy:null};reviews.push(data);}
      else if(u.pathname==='/api/operator/reviews')data=reviews;
      else if(u.pathname.startsWith('/api/operator/reviews/'))data={revision:reviews.find(r=>r.id===u.pathname.split('/').at(-1)),check:{status:'running'},passed:false};
      else throw Error('unexpected '+u.pathname);
    }
    return new Response(JSON.stringify(data),{headers:{'content-type':'application/json'}});
  };
  const config={source,remote:pathToFileURL(origin).href,store,allowFileRemote:true,fetchImpl,token:async()=>'test-credential',origin:'https://reviews.example.test',session:async()=>'review-session'};
  const adapter=kind==='github'?createGitHubAdapter(config):createArtifactsAdapter(config);
  return {root,origin,seed,workspace,store,source,adapter,reviews,comments,config,get createCalls(){return createCalls;},loseNextCreate(){loseCreate=true;}};
}
for(const provider of ['github','artifacts'])test(`${provider}: real Git snapshot -> isolated workspace -> captured binary/mode/delete changes -> branch and review`,async t=>{
  const f=await fixture(t,provider),snapshot=await f.adapter.resolve({source:f.source});await f.adapter.prepare({snapshot,workspaceHandle:f.workspace});assert.equal(await readFile(join(f.workspace,'app.txt'),'utf8'),'original\n');
  await writeFile(join(f.workspace,'app.txt'),'changed\n');await writeFile(join(f.workspace,'binary.bin'),Buffer.from([0,255,1]));await mkdir(join(f.workspace,'ignored'));await writeFile(join(f.workspace,'ignored','build.txt'),'ignored');await rm(join(f.workspace,'AGENTS.md'));
  const {changeSet}=await f.adapter.collect({snapshot,workspaceHandle:f.workspace});assert.deepEqual(changeSet.changes.map(c=>c.path),['AGENTS.md','app.txt','binary.bin']);
  const intent=await publicationIntent({taskId:'task',attemptId:'attempt',changeId:'change',snapshot,changeSet,title:'Change the app',description:'## Changes\n\n'+ 'Detailed description and meaningful validation. '.repeat(5)});
  const receipt=await f.adapter.publish({intent});assert.equal(f.createCalls,1);assert.equal(git(f.root,'--git-dir='+f.origin,'show',receipt.review.revision+':app.txt'),'changed');
  assert.deepEqual(await f.adapter.publish({intent}),receipt);assert.equal(f.createCalls,1);
  const record=await f.store.read('publication:'+intent.idempotencyKey);assert.equal(record.phase,'published');assert.equal(record.intent.review.description,intent.review.description);
  const read=await f.adapter.readChange({publication:receipt});assert.equal(read.review.revision,receipt.review.revision);assert.equal(read.review.canUpdate,provider==='github');
});
for(const [provider,repository,path,requiresEvidence] of [
  ['github','example/project','ui.css',false],
  ['artifacts','example/project','ui.css',false],
  ['artifacts',cabinitronRepository,'ui.css',true],
  ['artifacts',cabinitronRepository,'app.txt',false],
])test(`review evidence for ${provider} ${repository} ${path}`,async t=>{
  const f=await fixture(t,provider,repository);
  const snapshot=await f.adapter.resolve({source:f.source});
  await f.adapter.prepare({snapshot,workspaceHandle:f.workspace});
  await writeFile(join(f.workspace,path),'updated');
  const {changeSet}=await f.adapter.collect({snapshot,workspaceHandle:f.workspace});
  const intent=await publicationIntent({taskId:'task',attemptId:'attempt',changeId:'change',snapshot,changeSet,title:'Review change',description:'Test review without screenshots.'});
  if(requiresEvidence) {
    await assert.rejects(f.adapter.publish({intent}),/review_ui_evidence_required/);
    assert.equal(f.createCalls,0);
    assert.equal(git(f.root,'--git-dir='+f.origin,'for-each-ref','--format=%(refname)','refs/heads'),'refs/heads/main');
  } else {
    await f.adapter.publish({intent});
    assert.equal(f.createCalls,1);
  }
});
test('affected-test Git baseline has the pinned revision and no remote or captured metadata',async t=>{
  const f=await fixture(t,'artifacts',cabinitronRepository);
  const adapter=createArtifactsAdapter({...f.config,localBaseline:true});
  const snapshot=await adapter.resolve({source:f.source});
  await adapter.prepare({snapshot,workspaceHandle:f.workspace});
  assert.equal(git(f.workspace,'rev-parse','HEAD'),snapshot.revision);
  assert.equal(git(f.workspace,'remote'), '');
  assert.equal(git(f.workspace,'status','--porcelain'), '');
  await writeFile(join(f.workspace,'ui.css'),'body { color: green; }');
  assert.equal(git(f.workspace,'ls-files','--others','--exclude-standard'),'ui.css');
  await writeFile(join(f.workspace,'app.txt'),'changed');
  assert.equal(git(f.workspace,'diff','--name-only','HEAD'),'app.txt');
  const {changeSet}=await adapter.collect({snapshot,workspaceHandle:f.workspace});
  assert.deepEqual(changeSet.changes.map(change=>change.path),['app.txt','ui.css']);
});
test('FTOPS migration checks distinguish edits and new migrations on the pinned local baseline',async t=>{
  const f=await fixture(t,'github','noahpeters/ftops');
  const migrations='apps/api/migrations';
  await mkdir(join(f.seed,migrations),{recursive:true});
  await writeFile(join(f.seed,migrations,'001.sql'),'select 1;');
  git(f.seed,'add',migrations);git(f.seed,'commit','-m','seed migration');git(f.seed,'push','origin','main');
  const adapter=createGitHubAdapter({...f.config,localBaseline:true});
  const snapshot=await adapter.resolve({source:f.source});
  await adapter.prepare({snapshot,workspaceHandle:f.workspace});
  assert.equal(git(f.workspace,'rev-parse','HEAD'),snapshot.revision);
  assert.equal(git(f.workspace,'remote'),'');
  assert.equal(git(f.workspace,'status','--porcelain=1',migrations),'');
  await writeFile(join(f.workspace,migrations,'001.sql'),'select 2;');
  await writeFile(join(f.workspace,migrations,'002.sql'),'select 3;');
  assert.equal(git(f.workspace,'status','--porcelain=1',migrations),'M '+migrations+'/001.sql\n?? '+migrations+'/002.sql');
  const {changeSet}=await adapter.collect({snapshot,workspaceHandle:f.workspace});
  assert.deepEqual(changeSet.changes.map(change=>change.path),[migrations+'/001.sql',migrations+'/002.sql']);
});
test('lost GitHub create response reconciles the existing PR without rerunning or duplicate creation',async t=>{
  const f=await fixture(t),snapshot=await f.adapter.resolve({source:f.source});await f.adapter.prepare({snapshot,workspaceHandle:f.workspace});await writeFile(join(f.workspace,'app.txt'),'new\n');const {changeSet}=await f.adapter.collect({snapshot,workspaceHandle:f.workspace});const intent=await publicationIntent({taskId:'t',attemptId:'a',changeId:'c',snapshot,changeSet,title:'Title',description:'Description'});f.loseNextCreate();await assert.rejects(f.adapter.publish({intent}));const receipt=await f.adapter.publish({intent});assert.equal(receipt.review.id,'1');assert.equal(f.createCalls,1);
});
for(const scenario of ['clean','conflict','rewritten','artifacts'])test('publication after target movement: '+scenario,async t=>{
  const f=await fixture(t,scenario==='artifacts'?'artifacts':'github');
  const snapshot=await f.adapter.resolve({source:f.source});
  await f.adapter.prepare({snapshot,workspaceHandle:f.workspace});
  await writeFile(join(f.workspace,'app.txt'),'verified edit');
  const {changeSet}=await f.adapter.collect({snapshot,workspaceHandle:f.workspace});
  const intent=await publicationIntent({taskId:'t',attemptId:'a',changeId:'c',snapshot,changeSet,title:'Title',description:'Description'});
  if(scenario==='rewritten')git(f.seed,'checkout','--orphan','replacement');
  await writeFile(join(f.seed,scenario==='conflict'?'app.txt':'other.txt'),'concurrent change');
  git(f.seed,'add','.');git(f.seed,'commit','-m','target changes');
  git(f.seed,'push','--force','origin','HEAD:main');
  const target=git(f.seed,'rev-parse','HEAD');
  if(scenario==='clean'){
    const receipt=await f.adapter.publish({intent});
    assert.equal(receipt.baseRevision,snapshot.revision);
    assert.equal(git(f.root,'--git-dir='+f.origin,'rev-parse',receipt.review.revision+'^'),snapshot.revision);
    assert.equal(git(f.root,'--git-dir='+f.origin,'rev-parse','main'),target);
    assert.deepEqual(await f.adapter.publish({intent}),receipt);
    assert.equal(f.createCalls,1);
  }else{
    await assert.rejects(f.adapter.publish({intent}),/stale_target_base/);
    assert.equal(f.createCalls,0);
  }
});
test('unsafe workspace symlinks and source bindings fail closed',async t=>{
  const f=await fixture(t),snapshot=await f.adapter.resolve({source:f.source});await f.adapter.prepare({snapshot,workspaceHandle:f.workspace});await rm(join(f.workspace,'app.txt'));await symlink('/etc/passwd',join(f.workspace,'app.txt'));await assert.rejects(f.adapter.collect({snapshot,workspaceHandle:f.workspace}),/unsafe_workspace/);
  await assert.rejects(f.adapter.resolve({source:{...f.source,repository:'other/project'}}),/not_configured/);
});
test('repository execution stores captured work and retries publication without a second Codex invocation',async t=>{
  const f=await fixture(t);let calls=0,fail=true;const realPublish=f.adapter.publish;
  const adapter={...f.adapter,async publish(args){if(fail){fail=false;throw Error('provider unavailable');}return realPublish(args);}};
  const task={taskId:'attempt',logicalTaskId:'task',repositoryBinding:'example',instructions:'Implement the change',review:{title:'Title',description:'Description'}};
  const execute=async(task,auth,{workspacePath})=>{calls++;await writeFile(join(workspacePath,'app.txt'),'executed');return {state:'completed',result:{taskId:task.taskId,threadId:'codex-thread',operation:'codex_exec',billingMode:'included_subscription',exitCode:0,turnCompleted:true,commandCount:1}};};
  const first=await runRepositoryTask(task,'{}',f.config,{store:f.store,adapter,execute});assert.equal(first.result.repository.publication.state,'blocked');
  const retry=await runRepositoryTask({...task,taskId:'publication-retry',executionId:'attempt'},'{}',f.config,{store:f.store,adapter,execute});assert.equal(retry.result.repository.publication.state,'published');assert.equal(calls,1);
});
test('GitHub rework applies earlier work to a fresh base and conditionally updates the same PR',async t=>{
  const f=await fixture(t),snapshot=await f.adapter.resolve({source:f.source});await f.adapter.prepare({snapshot,workspaceHandle:f.workspace});await writeFile(join(f.workspace,'app.txt'),'first submitted implementation\n');const {changeSet}=await f.adapter.collect({snapshot,workspaceHandle:f.workspace});
  const first=await publicationIntent({taskId:'task',attemptId:'attempt-1',changeId:'change',snapshot,changeSet,title:'Title',description:'Description'}),publication=await f.adapter.publish({intent:first});
  await writeFile(join(f.seed,'new-base.txt'),'base changed');git(f.seed,'add','.');git(f.seed,'commit','-m','advance target');git(f.seed,'push','origin','main');
  const submittedChange=await f.adapter.readChange({publication}),latest=await f.adapter.resolve({source:f.source}),workspace=join(f.root,'rework');await mkdir(workspace);
  const prepared=await f.adapter.prepareRework({snapshot:latest,submittedChange,reason:'refresh_base',workspaceHandle:workspace});assert.deepEqual(prepared.conflicts,[]);assert.equal(await readFile(join(workspace,'app.txt'),'utf8'),'first submitted implementation\n');assert.equal(await readFile(join(workspace,'new-base.txt'),'utf8'),'base changed');
  await writeFile(join(workspace,'app.txt'),'revised implementation\n');const collected=await f.adapter.collect({snapshot:latest,workspaceHandle:workspace});
  const intent=await publicationIntent({taskId:'task',attemptId:'attempt-2',changeId:'change',snapshot:latest,changeSet:collected.changeSet,title:'Title',description:'Revised review body',rework:{reason:'fix_issues',previousPublication:publication,submittedChange}},['https://github.com']);
  const updated=await f.adapter.update({intent});assert.equal(updated.review.id,publication.review.id);assert.notEqual(updated.review.revision,publication.review.revision);assert.equal(updated.parentIdempotencyKey,publication.idempotencyKey);assert.equal(f.createCalls,1);assert.equal(f.comments.length,1);
  await f.adapter.update({intent});assert.equal(f.comments.length,1);
});
test('Artifacts rework fails before any write when conditional review updates are unavailable',async t=>{
  const f=await fixture(t,'artifacts');assert.equal(f.adapter.id,'artifacts');
  // Provider explicitly reports non-updateability; source publication remains
  // available and never silently reopens or replaces a terminal review.
  const snapshot=await f.adapter.resolve({source:f.source});await f.adapter.prepare({snapshot,workspaceHandle:f.workspace});await writeFile(join(f.workspace,'app.txt'),'first');const {changeSet}=await f.adapter.collect({snapshot,workspaceHandle:f.workspace});
  const intent=await publicationIntent({taskId:'t',attemptId:'a',changeId:'c',snapshot,changeSet,title:'Title',description:'Detailed review body and validation. '.repeat(5)}),published=await f.adapter.publish({intent});
  const read=await f.adapter.readChange({publication:published});assert.equal(read.review.canUpdate,false);assert.equal(f.createCalls,1);
});

test('public GitHub media uses an immutable, dedicated branch without adding images to the source PR',async t=>{
  const f=await fixture(t),adapter=createGitHubAdapter({...f.config,allowPublicMediaBranch:true});
  const snapshot=await adapter.resolve({source:f.source});await adapter.prepare({snapshot,workspaceHandle:f.workspace});await writeFile(join(f.workspace,'app.txt'),'new');const {changeSet}=await adapter.collect({snapshot,workspaceHandle:f.workspace}),digest=await changeSetDigest(changeSet,snapshot),bytes=png(),content=await f.store.put(bytes);
  const image={content,mimeType:'image/png',byteLength:bytes.length,width:2,height:1,alt:'UI',caption:'',capture:{scenario:'fixture',route:'/tasks',viewport:{width:2,height:1,deviceScaleFactor:1},fullPage:false}};
  const intent=await publicationIntent({taskId:'t',attemptId:'a',changeId:'c',snapshot,changeSet,title:'Title',description:'Description',comparisons:[{id:'ui',label:'UI',before:{...image,subject:{kind:'source_revision',revision:snapshot.revision}},after:{...image,subject:{kind:'change_set',sha256:digest}}}]});
  const receipt=await adapter.publish({intent});assert.match(f.reviews[0].body,/raw.githubusercontent.com/);assert.ok(!git(f.root,'--git-dir='+f.origin,'ls-tree','-r',receipt.review.revision).includes('.png'));
  assert.match(git(f.root,'--git-dir='+f.origin,'for-each-ref','--format=%(refname)'),/refs\/heads\/codex\/metis-media-/);
});
test('real text conflicts are exposed for rework rather than losing either side',async t=>{
  const f=await fixture(t),snapshot=await f.adapter.resolve({source:f.source});await f.adapter.prepare({snapshot,workspaceHandle:f.workspace});await writeFile(join(f.workspace,'app.txt'),'submitted side\n');const {changeSet}=await f.adapter.collect({snapshot,workspaceHandle:f.workspace});const intent=await publicationIntent({taskId:'t',attemptId:'a',changeId:'c',snapshot,changeSet,title:'Title',description:'Description'}),publication=await f.adapter.publish({intent});
  await writeFile(join(f.seed,'app.txt'),'target side\n');git(f.seed,'add','.');git(f.seed,'commit','-m','conflicting target');git(f.seed,'push','origin','main');const latest=await f.adapter.resolve({source:f.source}),read=await f.adapter.readChange({publication}),workspace=join(f.root,'conflict');await mkdir(workspace);
  const prepared=await f.adapter.prepareRework({snapshot:latest,submittedChange:read,reason:'resolve_conflicts',workspaceHandle:workspace});assert.ok(prepared.conflicts.includes('app.txt'));const text=await readFile(join(workspace,'app.txt'),'utf8');assert.match(text,/target side/);assert.match(text,/submitted side/);assert.match(text,/<<<<<<</);await assert.rejects(f.adapter.collect({snapshot:latest,workspaceHandle:workspace}),/conflicts_unresolved/);await writeFile(join(workspace,'app.txt'),'combined target and submitted sides\n');assert.ok((await f.adapter.collect({snapshot:latest,workspaceHandle:workspace})).changeSet);
});

test('configured cloud capture flows through PNG verification, durable content, source collection and Markdown publication',async t=>{
  const f=await fixture(t),capture={command:[process.execPath,'-e',`require('fs').writeFileSync('capture.png',Buffer.from(${JSON.stringify(png().toString('base64'))},'base64'))`],output:'capture.png',scenario:'fixture',route:'/tasks',viewport:{width:2,height:1,deviceScaleFactor:1}};
  const adapter=createGitHubAdapter({...f.config,allowPublicMediaBranch:true}),task={taskId:'attempt',logicalTaskId:'task',repositoryBinding:'example',instructions:'Update the UI',review:{title:'Update UI',description:'Implemented and tested the UI change.'}};
  const execute=async(task,auth,{workspacePath})=>{await writeFile(join(workspacePath,'ui.css'),'body {color: green;}');return {state:'completed',result:{taskId:task.taskId,operation:'codex_exec',threadId:'thread',billingMode:'included_subscription',exitCode:0,turnCompleted:true,commandCount:1}};};
  const result=await runRepositoryTask(task,'{}',{...f.config,capture,allowPublicMediaBranch:true},{store:f.store,adapter,execute});assert.equal(result.result.repository.publication.state,'published');const execution=await f.store.read('execution:attempt');assert.equal(execution.intent.review.comparisons.length,1);assert.deepEqual(execution.intent.changeSet.changes.map(c=>c.path),['ui.css']);assert.match(f.reviews[0].body,/### Before/);assert.match(f.reviews[0].body,/### After/);
});
test('a blocked repository agent cannot publish partial edits and retains the Codex thread and blocker',async t=>{
  const f=await fixture(t),task={taskId:'blocked-attempt',logicalTaskId:'task',repositoryBinding:'example',instructions:'Implement',review:{title:'Title',description:'Description'}};
  const execute=async(task,auth,{workspacePath})=>{await writeFile(join(workspacePath,'app.txt'),'unfinished changes');return {state:'blocked',reason:'repository_agent_blocked',result:{threadId:'blocked-thread',blockers:['Human input required']}};};
  const receipt=await runRepositoryTask(task,'{}',f.config,{store:f.store,adapter:f.adapter,execute});assert.equal(receipt.state,'blocked');assert.equal(receipt.result.threadId,'blocked-thread');assert.equal(f.createCalls,0);assert.equal((await f.store.read('execution:blocked-attempt')).state,'blocked');
});
test('a first-slice agent blocker preserves local edits for a later retry without publishing them',async t=>{
  const f=await fixture(t),task={taskId:'blocked-work',logicalTaskId:'task',repositoryBinding:'example',
    executionSlice:0,instructions:'Implement',review:{title:'Title',description:'Description'}};
  const options={store:f.store,adapter:f.adapter};
  const receipt=await runRepositoryTask(task,'{}',f.config,{...options,async execute(task,auth,{workspacePath}){
    await writeFile(join(workspacePath,'app.txt'),'awaiting decision');
    return {state:'blocked',reason:'repository_agent_blocked',result:{blockers:['Clarify the requested behavior']}};
  }});
  assert.equal(receipt.state,'blocked');
  assert.equal(f.createCalls,0);
  const prior=await f.store.read('execution:'+task.taskId);
  assert.equal(prior.intent,undefined);
  assert.equal((await f.store.read('checkpoint:'+task.taskId+':0')).status,'saved');
  await f.store.save('retry-checkpoint',{snapshot:prior.snapshot,changeSet:prior.changeSet});
  let restored;
  await runRepositoryTask({...task,taskId:'retry-blocked-work'},'{}',{...f.config,checkpointAttemptId:task.taskId},
    {...options,async execute(task,auth,{workspacePath}){
      restored=await readFile(join(workspacePath,'app.txt'),'utf8');
      return {state:'blocked',reason:'repository_agent_blocked',result:{blockers:['Still waiting']}};
    }});
  assert.equal(restored,'awaiting decision');assert.equal(f.createCalls,0);
  const broken=await runRepositoryTask({...task,taskId:'blocked-capture-failure'},'{}',f.config,{
    ...options,adapter:{...f.adapter,collect:async()=>{throw Error('synthetic capture failure');}},
    execute:async()=>({state:'blocked',reason:'repository_agent_blocked',result:{blockers:['Clarify scope']}})
  });
  assert.equal(broken.reason,'repository_agent_blocked');assert.deepEqual(broken.result.blockers,['Clarify scope']);
  assert.equal((await f.store.read('checkpoint:blocked-capture-failure:0')).status,'collection_failed');
  assert.equal(f.createCalls,0);
});
test('repository execution receives the binding deadline without the former five-minute clamp',async t=>{
  const f=await fixture(t),task={taskId:'deadline-attempt',logicalTaskId:'task',repositoryBinding:'example',instructions:'Inspect',review:{title:'Title',description:'Description'}};
  let received;
  const execute=async(task,auth,options)=>{received=options.timeoutMs;return {state:'blocked',reason:'execution_timeout',result:{executionProgress:{elapsedMs:600000,idleMs:50000,lastEvent:'item.completed:reasoning',commands:[],commandsTruncated:0,lastCommand:null}}};};
  const receipt=await runRepositoryTask(task,'{}',{...f.config,executionTimeoutMs:600000},{store:f.store,adapter:f.adapter,execute});
  assert.equal(received,600000);assert.equal(receipt.reason,'execution_timeout');assert.equal(f.createCalls,0);
  assert.deepEqual((await f.store.read('execution:deadline-attempt')).result,receipt.result);
});
test('full execution reports stay durable while the task API receipt remains bounded',async t=>{
  const f=await fixture(t),task={taskId:'long-report',logicalTaskId:'task',repositoryBinding:'example',instructions:'Inspect source',review:{title:'Title',description:'Description'}};
  const execute=async task=>({state:'completed',result:{taskId:task.taskId,threadId:'thread',commandCount:1,finalMessage:'x'.repeat(20000),agentOutcome:{status:'completed',summary:'x'.repeat(20000),blockers:[]}}});
  const receipt=await runRepositoryTask(task,'{}',f.config,{store:f.store,adapter:f.adapter,execute});assert.equal(receipt.state,'completed');assert.ok(receipt.result.finalMessage.length<4100);assert.equal(receipt.result.agentOutcome,undefined);assert.equal((await f.store.read('execution:long-report')).result.finalMessage.length,20000);
});

for(const provider of ['github','artifacts'])test(`${provider}: Git-reference source exceeds old limits while only changed bytes enter the store`,async t=>{
  const f=await fixture(t,provider);
  // More than 50 MiB overall, and every binary exceeds the former 5 MiB cap.
  for(let n=0;n<9;n++)await writeFile(join(f.seed,'large-'+n+'.bin'),Buffer.alloc(6*1024*1024,n));
  git(f.seed,'add','.');git(f.seed,'commit','-m','existing large assets');git(f.seed,'push','origin','main');
  const puts=[],originalPut=f.store.put.bind(f.store);f.store.put=async bytes=>{puts.push(Buffer.byteLength(bytes));return originalPut(bytes);};
  const adapter=(provider==='github'?createGitHubAdapter:createArtifactsAdapter)({...f.config});
  const snapshot=await adapter.resolve({source:f.source});assert.equal(snapshot.adapterVersion,'git-reference-v1');assert.ok(puts.every(n=>n<1000));assert.equal(puts.length,1);
  await adapter.prepare({snapshot,workspaceHandle:f.workspace});assert.equal((await readFile(join(f.workspace,'large-8.bin'))).length,6*1024*1024);
  assert.equal((await adapter.collect({snapshot,workspaceHandle:f.workspace})).changeSet,null);
  await writeFile(join(f.workspace,'app.txt'),'no-op documentation test\n');await writeFile(join(f.workspace,'new.bin'),Buffer.from([0,255,128]));await rm(join(f.workspace,'large-0.bin'));
  const {changeSet}=await adapter.collect({snapshot,workspaceHandle:f.workspace});assert.deepEqual(changeSet.changes.map(c=>c.path),['app.txt','large-0.bin','new.bin']);
  const intent=await publicationIntent({taskId:'t',attemptId:'a',changeId:'c',snapshot,changeSet,title:'No-op review',description:'Documentation-only fixture publication and binary transport validation. '.repeat(3)});
  const receipt=await adapter.publish({intent});assert.equal(git(f.root,'--git-dir='+f.origin,'show',receipt.review.revision+':app.txt'),'no-op documentation test');assert.equal(git(f.root,'--git-dir='+f.origin,'ls-tree',receipt.review.revision,'large-0.bin'),'');assert.ok(git(f.root,'--git-dir='+f.origin,'ls-tree',receipt.review.revision,'large-8.bin'));assert.ok(puts.every(n=>n<1000),'unchanged repository blobs must not enter D1');
  await writeFile(join(f.workspace,'new.bin'),Buffer.alloc(6*1024*1024));await assert.rejects(adapter.collect({snapshot,workspaceHandle:f.workspace}),/unsafe_workspace_entry/);
});

for(const provider of ['github','artifacts'])test(`${provider}: isolated publisher applies only the saved task-bound package and reconciles repeat submissions`,async t=>{
  const {runPublisherCommand}=await import('../runtime/repositories/publisher.mjs');const f=await fixture(t,provider),snapshot=await f.adapter.resolve({source:f.source});await f.adapter.prepare({snapshot,workspaceHandle:f.workspace});await writeFile(join(f.workspace,'app.txt'),'published by service\n');await writeFile(join(f.workspace,'added.bin'),Buffer.from([0,255,3]));
  const {changeSet}=await f.adapter.collect({snapshot,workspaceHandle:f.workspace});const intent=await publicationIntent({taskId:'task',attemptId:'attempt',changeId:'task',snapshot,changeSet,title:'Controlled package',description:'Apply the captured change package through the trusted publisher. '.repeat(3)});
  const claims={binding:'example',logicalTaskId:'task',executionId:'attempt'},config={...f.config,binding:'example'},command={claims,operation:'publish',intent};
  let result=await runPublisherCommand(command,config,{store:f.store,adapter:f.adapter});assert.equal(result.reason,'publisher_execution_not_completed');assert.equal(f.createCalls,0);
  await f.store.save('execution:attempt',{state:'completed',intent});
  result=await runPublisherCommand({...command,claims:{...claims,logicalTaskId:'other'}},config,{store:f.store,adapter:f.adapter});assert.equal(result.ok,false);assert.equal(f.createCalls,0);
  result=await runPublisherCommand({...command,intent:{...intent,review:{...intent.review,description:'tampered'}}},config,{store:f.store,adapter:f.adapter});assert.equal(result.ok,false);assert.equal(f.createCalls,0);
  result=await runPublisherCommand(command,config,{store:f.store,adapter:f.adapter});assert.equal(result.ok,true,result.reason);assert.equal(f.createCalls,1);assert.equal(git(f.root,'--git-dir='+f.origin,'show',result.value.review.revision+':app.txt'),'published by service');
  assert.deepEqual(await runPublisherCommand(command,config,{store:f.store,adapter:f.adapter}),result);assert.equal(f.createCalls,1);
  const observed=await runPublisherCommand({claims,operation:'observe',publication:result.value},config,{store:f.store,adapter:{observe:async()=>({review:'observed'})}});assert.equal(observed.ok,true);assert.deepEqual(observed.value,{review:'observed'});
  for(const operation of ['merge','approve','deploy'])assert.equal((await runPublisherCommand({claims,operation},config,{store:f.store,adapter:f.adapter})).ok,false);
});
test('execution-side adapter delegates all publication operations without a repository write credential',async t=>{
  const {createExecutionAdapter}=await import('../runtime/repositories/execution-adapter.mjs'),f=await fixture(t),seen=[];
  const adapter=createExecutionAdapter({source:f.source,remote:'https://broker.example/v1/repositories/example/git',authorization:'Bearer read-capability',broker:{origin:'https://broker.example/v1/repositories/example/commands',token:'task-capability'}},f.store,{fetchImpl:async(url,options)=>{seen.push(JSON.parse(options.body));assert.equal(options.headers.authorization,'Bearer task-capability');assert.ok(!options.body.includes('test-credential'));return Response.json({ok:true,value:{received:true}});}});
  for(const method of ['publish','update','readChange','observe'])assert.deepEqual(await adapter[method](method==='publish'||method==='update'?{intent:{sample:'captured'}}:{publication:{sample:'recorded'}}),{received:true});assert.deepEqual(seen.map(x=>x.operation),['publish','update','readChange','observe']);
});
test('source metadata rejects legacy full-tree manifests and exports raw Git bytes without checkout filters',async t=>{
  const f=await fixture(t);await writeFile(join(f.seed,'.gitattributes'),'*.txt text eol=crlf\n');git(f.seed,'add','.gitattributes');git(f.seed,'commit','-m','attributes');git(f.seed,'push','origin','main');
  const snapshot=await f.adapter.resolve({source:f.source});await f.adapter.prepare({snapshot,workspaceHandle:f.workspace});assert.equal(await readFile(join(f.workspace,'app.txt'),'utf8'),'original\n');assert.equal((await f.adapter.collect({snapshot,workspaceHandle:f.workspace})).changeSet,null);
  const content=await f.store.put(JSON.stringify({files:[{path:'app.txt',mode:'100644',sha256:'0'.repeat(64)}]})),other=join(f.root,'legacy');await mkdir(other);await assert.rejects(f.adapter.prepare({snapshot:{...snapshot,adapterVersion:'git-v1',content},workspaceHandle:other}),/invalid_git_reference/);
});

test('repository progress persists before execution finishes without overwriting execution state',async t=>{
 const f=await fixture(t),task={taskId:'live-attempt',logicalTaskId:'task',repositoryBinding:'example',instructions:'Inspect',review:{title:'Title',description:'Description'}};
 const progress={threadId:'11111111-1111-4111-8111-111111111111',commandCount:0,executionProgress:{elapsedMs:5000,idleMs:1000,lastEvent:'item.started:command_execution',commandsTruncated:0,commands:[{hint:'pnpm_test',status:'running',elapsedMs:1000,startedMs:4000}],lastCommand:{hint:'pnpm_test',status:'running',elapsedMs:1000}}};
 const execute=async(task,auth,options)=>{assert.equal(options.captureCommandOutput,true);await options.onProgress(progress);assert.equal((await f.store.read('execution:live-attempt')).state,'running');assert.deepEqual(await f.store.read('progress:live-attempt'),progress);return {state:'blocked',reason:'execution_timeout',result:progress};};
 const receipt=await runRepositoryTask(task,'{}',{...f.config,captureCommandOutput:true},{store:f.store,adapter:f.adapter,execute});assert.equal(receipt.state,'blocked');assert.equal((await f.store.read('execution:live-attempt')).state,'blocked');assert.equal(f.createCalls,0);
});


test('read-only diagnostic receives the longer deadline and cannot publish captured edits',async t=>{
 const f=await fixture(t),task={taskId:'diagnostic-attempt',logicalTaskId:'task',repositoryBinding:'example',instructions:'Read only',review:{title:'Title',description:'Description'}};
 const execute=async(task,auth,{workspacePath,timeoutMs})=>{
  assert.equal(timeoutMs,2100000);await writeFile(join(workspacePath,'app.txt'),'unexpected edit');
  return {state:'completed',result:{threadId:'diagnostic-thread',commandCount:1}};
 };
 const receipt=await runRepositoryTask(task,'{}',{...f.config,readOnlyDiagnostic:true,executionTimeoutMs:2100000},{store:f.store,adapter:f.adapter,execute});
 assert.equal(f.createCalls,0);assert.equal(receipt.result.repository.captureFailure,'diagnostic_source_changes');
 assert.equal((await f.store.read('execution:diagnostic-attempt')).intent,null);
});

for(const provider of ['github','artifacts'])test(`${provider}: setup package-manager caches stay outside captured source`,async t=>{
 const f=await fixture(t,provider),metadata=join(f.root,'setup-environment.json');
 const task={taskId:'setup-cache-attempt',logicalTaskId:'task',repositoryBinding:'example',instructions:'Inspect source only',review:{title:'Title',description:'Description'}};
 const script=`const fs=require('node:fs'),path=require('node:path');const cache=process.env.XDG_CACHE_HOME||path.join(process.env.HOME,'.cache');const file=path.join(cache,'pnpm/v11/metadata/typescript.jsonl');fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,Buffer.alloc(6*1024*1024));fs.writeFileSync(${JSON.stringify(metadata)},JSON.stringify({home:process.env.HOME,cache,cwd:process.cwd(),file}));`;
 const execute=async()=>({state:'completed',result:{threadId:'setup-cache-thread',commandCount:1}});
 const verifyCache=`const fs=require('node:fs'),path=require('node:path');const cache=process.env.XDG_CACHE_HOME||path.join(process.env.HOME,'.cache');if(fs.statSync(path.join(cache,'pnpm/v11/metadata/typescript.jsonl')).size!==6*1024*1024)process.exit(1);`;
 const receipt=await runRepositoryTask(task,'{}',{...f.config,setupCommands:[[process.execPath,'-e',script],[process.execPath,'-e',verifyCache]]},{store:f.store,adapter:f.adapter,execute});
 assert.equal(receipt.state,'completed');
 assert.equal(receipt.result.repository.captureFailure,undefined);
 assert.equal(receipt.result.repository.publication.state,'no_changes');
 const setup=JSON.parse(await readFile(metadata,'utf8'));
 assert.notEqual(setup.home,setup.cwd);
 assert.ok(!setup.cache.startsWith(setup.cwd+'/'));
 await assert.rejects(readFile(setup.file),{code:'ENOENT'});
 assert.equal(f.createCalls,0);
 assert.equal((await f.store.read('execution:setup-cache-attempt')).intent,null);
});

test('failed setup removes its private home and cache without invoking Codex',async t=>{
 const f=await fixture(t),metadata=join(f.root,'failed-setup-home');
 const task={taskId:'failed-setup',logicalTaskId:'task',repositoryBinding:'example',instructions:'Inspect',review:{title:'Title',description:'Description'}};
 const script=`const fs=require('node:fs');fs.mkdirSync(process.env.XDG_CACHE_HOME,{recursive:true});fs.writeFileSync(${JSON.stringify(metadata)},process.env.HOME);process.exit(7);`;
 const receipt=await runRepositoryTask(task,'{}',{...f.config,setupCommands:[[process.execPath,'-e',script]]},{store:f.store,adapter:f.adapter,execute:()=>assert.fail('Setup failure must stop execution')});
 assert.equal(receipt.state,'blocked');assert.equal(receipt.reason,'repository_setup_failed');
 const home=await readFile(metadata,'utf8');
 await assert.rejects(readFile(join(home,'cache','anything')),{code:'ENOENT'});
 const {lstat}=await import('node:fs/promises');await assert.rejects(lstat(home),{code:'ENOENT'});
 assert.equal(f.createCalls,0);
});


test('repository timeout checkpoints binary files, modes and deletions before continuing on the pinned base',async t=>{
  const f=await fixture(t);
  const task={taskId:'checkpoint-attempt',logicalTaskId:'checkpoint-task',repositoryBinding:'example',
    instructions:'Implement the change',review:{title:'Title',description:'Description'},executionSlice:0};
  const firstReceipt={state:'failed',reason:'execution_timeout',result:{commandCount:6}};
  const options={store:f.store,adapter:f.adapter,async execute(task,auth,{workspacePath,timeoutMs,idleTimeoutMs}){
    assert.equal(timeoutMs,600000);
    assert.equal(idleTimeoutMs,90000);
    await writeFile(join(workspacePath,'app.txt'),'first slice');
    await writeFile(join(workspacePath,'binary.bin'),Buffer.from([0,255,1]),{mode:0o755});
    await rm(join(workspacePath,'AGENTS.md'));
    return firstReceipt;
  }};
  const initial=await runRepositoryTask(task,'{}',f.config,options);
  assert.equal(initial.state,'continuing');
  assert.equal(f.createCalls,0);
  const saved=await f.store.read('execution:'+task.taskId);
  assert.equal(saved.state,'checkpointed');
  const checkpoint=await f.store.read('checkpoint:'+task.taskId+':0');
  assert.equal(checkpoint.status,'saved');
  assert.equal(checkpoint.executionSlice,0);
  assert.ok(checkpoint.endedAtMs>=checkpoint.startedAtMs);
  const duplicate=await runRepositoryTask(task,'{}',f.config,{...options,execute:()=>assert.fail('duplicate slice')});
  assert.deepEqual(duplicate,initial);
  const result=await runRepositoryTask({...task,executionSlice:1},'{}',f.config,{...options,async execute(task,auth,{workspacePath}){
    assert.match(task.instructions,/restored workspace edits/);
    assert.equal(await readFile(join(workspacePath,'app.txt'),'utf8'),'first slice');
    assert.deepEqual(await readFile(join(workspacePath,'binary.bin')),Buffer.from([0,255,1]));
    const {stat}=await import('node:fs/promises');
    assert.ok((await stat(join(workspacePath,'binary.bin'))).mode&0o111);
    await assert.rejects(readFile(join(workspacePath,'AGENTS.md')),{code:'ENOENT'});
    await writeFile(join(workspacePath,'app.txt'),'finished');
    return {state:'completed',result:{taskId:task.taskId,threadId:'finished-thread',commandCount:1}};
  }});
  assert.equal(result.state,'completed');
  assert.equal(result.result.repository.publication.state,'published');
  assert.equal(result.result.repository.publication.receipt.baseRevision,saved.snapshot.revision);
  assert.equal(f.createCalls,1);
});

test('new verification categories extend an unchanged checkpoint once, without publication',async t=>{
  const f=await fixture(t),task={taskId:'verifying',logicalTaskId:'task',repositoryBinding:'example',instructions:'Implement and verify',review:{title:'Task',description:'Change'}};
  const hints=['pnpm_lint','pnpm_lint','pnpm_test','pnpm_test'];
  for(const [slice,hint] of hints.entries()){
    const receipt=await runRepositoryTask({...task,executionSlice:slice},'{}',f.config,{store:f.store,adapter:f.adapter,
      execute:async(_task,_auth,{workspacePath})=>{
        if(slice===0)await writeFile(join(workspacePath,'app.txt'),'verified source');
        return {state:'failed',reason:'execution_timeout',result:{executionProgress:{commands:[{hint,status:'completed'}]}}};
      }});
    assert.equal(receipt.state,slice===3?'failed':'continuing');
    assert.equal(f.createCalls,0);
  }
});

test('repeated timeout without source progress ends as a failed execution with retained evidence',async t=>{
  const f=await fixture(t);
  const task={taskId:'stalled-attempt',logicalTaskId:'stalled-task',repositoryBinding:'example',
    instructions:'Implement the change',review:{title:'Title',description:'Description'},executionSlice:0};
  const result={threadId:'stalled-thread',commandCount:6};
  const options={store:f.store,adapter:f.adapter,execute:async()=>({state:'failed',reason:'execution_timeout',result})};
  assert.equal((await runRepositoryTask(task,'{}',f.config,options)).state,'continuing');
  assert.deepEqual(await runRepositoryTask({...task,executionSlice:1},'{}',f.config,options),
    {state:'failed',reason:'execution_timeout',result});
  assert.equal((await f.store.read('execution:'+task.taskId)).state,'failed');
  assert.equal(f.createCalls,0);
});


test('the resumed repository turn receives the npm policy and the edited dependency manifests',async t=>{
 const f=await fixture(t);
 const task={taskId:'dependency-attempt',logicalTaskId:'dependency-task',repositoryBinding:'metis',
   instructions:'Add and update a dependency',review:{title:'Dependency change',description:'Description'},executionSlice:0};
 const config={...f.config,packageRegistry:'npm'};
 const packageJson=JSON.stringify({name:'fixture',version:'1.0.0',dependencies:{'is-number':'7.0.0'}});
 const lockfile=JSON.stringify({name:'fixture',version:'1.0.0',lockfileVersion:3,
   packages:{'':{dependencies:{'is-number':'7.0.0'}},'node_modules/is-number':{version:'7.0.0'}}});
 let setups=0,setupStore;
 const base={store:f.store,adapter:f.adapter,async installDependencies(workspace,{pnpmStore}){
   assert.ok(pnpmStore);
   setupStore=pnpmStore;
   if(++setups===1)return null; // No package in the original source.
   assert.equal(await readFile(join(workspace,'package-lock.json'),'utf8'),lockfile);
   await mkdir(join(workspace,'node_modules'));
   await writeFile(join(workspace,'node_modules','dependency.js'),'module.exports = 7');
   return {command:'npm ci',ok:true};
 }};
 const checkpoint=await runRepositoryTask(task,'{}',config,{...base,async execute(task,auth,options){
   assert.equal(options.packageRegistry,'npm');
   await writeFile(join(options.workspacePath,'package.json'),packageJson);
   await writeFile(join(options.workspacePath,'package-lock.json'),lockfile);
   return {state:'failed',reason:'execution_timeout',result:{commandCount:1}};
 }});
 assert.equal(checkpoint.state,'continuing');
 assert.equal(f.createCalls,0);
 const resumed=await runRepositoryTask({...task,executionSlice:1},'{}',config,{...base,async execute(task,auth,options){
   assert.equal(options.packageRegistry,'npm');
   assert.match(task.instructions,/workspace setup ran npm ci successfully/);
   assert.equal(options.pnpmStore,setupStore);
   assert.equal(await readFile(join(options.workspacePath,'package.json'),'utf8'),packageJson);
   assert.equal(await readFile(join(options.workspacePath,'package-lock.json'),'utf8'),lockfile);
   return {state:'completed',result:{taskId:task.taskId,threadId:'dependency-continuation',commandCount:1}};
 }});
 assert.equal(resumed.state,'completed');
 assert.equal(resumed.result.repository.publication.state,'published');
});


test('a blocked attempt restores its saved files on newer main and records recovery in the next receipt',async t=>{
  const f=await fixture(t);
  const middle='\nstable line one\nstable line two\nstable line three\n';
  const original='original'+middle+'original tail\n',saved='saved edit'+middle+'original tail\n';
  const target='original'+middle+'upstream tail\n',combined='saved edit'+middle+'upstream tail\n';
  await writeFile(join(f.seed,'app.txt'),original);
  git(f.seed,'add','.');git(f.seed,'commit','-m','pinned starting text');git(f.seed,'push','origin','main');
  const task={taskId:'prior-attempt',logicalTaskId:'same-task',repositoryBinding:'example',
    instructions:'Implement and verify',review:{title:'Title',description:'Description'},executionSlice:0};
  const options={store:f.store,adapter:f.adapter};
  await runRepositoryTask(task,'{}',f.config,{...options,async execute(task,auth,{workspacePath}){
    await writeFile(join(workspacePath,'app.txt'),saved);
    await writeFile(join(workspacePath,'checkpoint.bin'),Buffer.from([0,128,255]),{mode:0o755});
    await rm(join(workspacePath,'AGENTS.md'));
    return {state:'failed',reason:'execution_timeout',result:{commandCount:1}};
  }});
  await runRepositoryTask({...task,executionSlice:1},'{}',f.config,{...options,
    execute:async()=>({state:'blocked',reason:'local_tests_failed',result:{containerStopped:true}})});
  const prior=await f.store.read('execution:'+task.taskId);
  assert.equal(prior.state,'blocked');
  await f.store.save('retry-checkpoint',{snapshot:prior.snapshot,changeSet:prior.changeSet});
  await writeFile(join(f.seed,'app.txt'),target);
  await writeFile(join(f.seed,'test-config'),'enable localhost');
  git(f.seed,'add','.');git(f.seed,'commit','-m','unrelated main change');git(f.seed,'push','origin','main');
  const baseRevision=git(f.seed,'rev-parse','HEAD');
  const retry={...task,taskId:'retry-attempt'};
  const recoveryConfig={...f.config,checkpointAttemptId:task.taskId};
  const expected={attemptId:task.taskId,files:3,baseRevision};
  const interrupted=await runRepositoryTask(retry,'{}',recoveryConfig,{...options,async execute(task,auth,{workspacePath}){
    assert.match(task.instructions,/publisher opens or updates the review/);
    assert.match(task.instructions,/full repository verification suite/);
    assert.equal(await readFile(join(workspacePath,'test-config'),'utf8'),'enable localhost');
    assert.equal(await readFile(join(workspacePath,'app.txt'),'utf8'),combined);
    assert.deepEqual(await readFile(join(workspacePath,'checkpoint.bin')),Buffer.from([0,128,255]));
    const {stat}=await import('node:fs/promises');
    assert.ok((await stat(join(workspacePath,'checkpoint.bin'))).mode&0o111);
    await assert.rejects(readFile(join(workspacePath,'AGENTS.md')),{code:'ENOENT'});
    return {state:'failed',reason:'execution_timeout',result:{commandCount:1}};
  }});
  assert.equal(interrupted.state,'continuing');
  assert.deepEqual(interrupted.result.checkpointRecovery,expected);
  const duplicate=await runRepositoryTask(retry,'{}',recoveryConfig,{...options,execute:()=>assert.fail('Duplicate retry slice')});
  assert.deepEqual(duplicate,interrupted);
  const receipt=await runRepositoryTask({...retry,executionSlice:1},'{}',f.config,{...options,async execute(task,auth,{workspacePath}){
    assert.equal(await readFile(join(workspacePath,'app.txt'),'utf8'),combined);
    return {state:'completed',result:{threadId:'retry-thread',commandCount:1}};
  }});
  assert.equal(receipt.state,'completed');
  assert.deepEqual(receipt.result.checkpointRecovery,expected);
  assert.equal(receipt.result.repository.publication.receipt.baseRevision,baseRevision);
  assert.equal(f.createCalls,1);

  const checkpoint={snapshot:prior.snapshot,changeSet:prior.changeSet};
  const corrupted=structuredClone(checkpoint);
  corrupted.changeSet.changes.find(change=>change.path==='app.txt').before.sha256='a'.repeat(64);
  const current=await f.adapter.resolve({source:f.source});
  await assert.rejects(f.adapter.rebaseCheckpoint(current,corrupted),/repository_checkpoint_base_unverified/);

  await writeFile(join(f.seed,'app.txt'),'upstream edit on the same path');
  git(f.seed,'add','.');git(f.seed,'commit','-m','conflicting main change');git(f.seed,'push','origin','main');
  const conflict=await runRepositoryTask({...retry,taskId:'conflicted-attempt'},'{}',recoveryConfig,{...options,
    execute:()=>assert.fail('Conflicted checkpoint must not start the agent')});
  assert.equal(conflict.state,'blocked');
  assert.equal(conflict.reason,'repository_checkpoint_merge_conflict');
  git(f.seed,'checkout','--orphan','unrelated-history');git(f.seed,'add','.');
  git(f.seed,'commit','-m','independent root');git(f.seed,'push','--force','origin','HEAD:main');
  const rewritten=await f.adapter.resolve({source:f.source});
  await assert.rejects(f.adapter.rebaseCheckpoint(rewritten,checkpoint),/repository_checkpoint_ancestry_unverified/);

  assert.equal(f.createCalls,1);
});

test('required evidence is announced, and capture can recover after the implementation workspace and runner are gone',async t=>{
  const f=await fixture(t,'artifacts',cabinitronRepository);
  const before=png(),after=png([0,0,255,255,0,255,0,255]);
  const mediaPublisher=async({intent,store})=>Promise.all(
    ['before','after'].map(async side=>{
      const image=intent.review.comparisons[0][side];
      assert.deepEqual(await store.get(image.content),side==='before'?before:after);
      return {...image.content,url:'https://reviews.example.test/api/operator/reviews/media/'+image.content.sha256+'.png'};
    })
  );
  const adapter=createArtifactsAdapter({...f.config,mediaPublisher,mediaOrigins:['https://reviews.example.test']});
  const capture={output:'capture.png',scenario:'fixture',route:'/tasks',viewport:{width:2,height:1,deviceScaleFactor:1}};
  const task={taskId:'attempt',logicalTaskId:'task',repositoryBinding:'example',instructions:'Improve the UI',review:{title:'UI',description:'Explain the change and its validation. '.repeat(5)}};
  let implementationWorkspace,calls=0;
  const execute=async(input,auth,{workspacePath})=>{
    calls++;
    assert.match(input.instructions,/Review publication requires before\/after browser screenshots/);
    implementationWorkspace=workspacePath;
    await writeFile(join(workspacePath,'ui.css'),'body {color: green;}');
    return {state:'completed',result:{taskId:input.taskId,finalMessage:'Verification passed.'}};
  };
  const first=await runRepositoryTask(task,'{}',{...f.config,capture:{...capture,command:[process.execPath,'-e','process.exit(1)']}},{store:f.store,adapter,execute});
  assert.equal(first.state,'completed');
  assert.equal(first.result.repository.publication.state,'recovering');
  assert.equal(first.result.repository.publication.detail.evidence.stage,'before');
  await assert.rejects(readFile(join(implementationWorkspace,'ui.css')),{code:'ENOENT'});
  const execution=await f.store.read('execution:attempt');
  assert.equal(execution.intent.review.comparisons.length,0);
  assert.equal(execution.result.finalMessage,'Verification passed.');
  assert.equal(f.createCalls,0);

  const retry={...task,taskId:'recovery',executionId:'attempt',repositoryOperation:'publish'};
  const unavailable=await runRepositoryTask(retry,'{}',f.config,{store:f.store,adapter,execute});
  assert.equal(unavailable.result.repository.publication.state,'blocked');
  assert.match(unavailable.result.repository.publication.detail.requiredAction,/Configure the trusted review capture command/);
  assert.deepEqual(await f.store.read('execution:attempt'),execution);

  const revised=await runRepositoryTask(retry,'{}',{...f.config,capture:{...capture,command:[
    process.execPath,'-e',"const fs=require('node:fs');fs.writeFileSync('app.txt','wrong source');fs.writeFileSync('capture.png',Buffer.from(process.argv[1],'base64'))",before.toString('base64'),
  ]}},{store:f.store,adapter,execute});
  assert.equal(revised.result.repository.publication.detail.evidence.code,'review_capture_source_changed');
  assert.equal(f.createCalls,0);

  const readyFlag=join(f.root,'ready'),beforeCount=join(f.root,'before-count');
  const config={...f.config,capture:{...capture,command:[
    process.execPath,'-e',`const fs=require('node:fs'),changed=fs.existsSync('ui.css');
      if(changed&&!fs.existsSync(process.argv[3]))process.exit(1);
      if(!changed)fs.appendFileSync(process.argv[4],'once');
      fs.writeFileSync('capture.png',Buffer.from(process.argv[changed?2:1],'base64'));`,
    before.toString('base64'),after.toString('base64'),readyFlag,beforeCount,
  ]}};
  const partial=await runRepositoryTask(retry,'{}',config,{store:f.store,adapter,execute});
  assert.equal(partial.result.repository.publication.detail.evidence.stage,'after');
  const cached=(await f.store.read('execution:attempt')).evidenceCapture;
  assert.deepEqual(await f.store.get(cached.before.content),before);
  await writeFile(readyFlag,'ready');
  const store=await new FileRepositoryStore(join(f.root,'durable')).init();
  const restarted=createArtifactsAdapter({...config,store,mediaPublisher,mediaOrigins:['https://reviews.example.test']});
  const options={store,adapter:restarted,execute};
  const results=[await runRepositoryTask(retry,'{}',config,options),await runRepositoryTask(retry,'{}',config,options)];
  assert.ok(results.every(result=>result.result.repository.publication.state==='published'));
  assert.equal(calls,1);
  assert.equal(f.createCalls,1);
  const saved=await store.read('execution:attempt');
  const {before:beforeImage,after:afterImage}=saved.intent.review.comparisons[0];
  assert.equal(saved.intent.attemptId,'attempt');
  assert.equal(beforeImage.subject.revision,execution.intent.snapshot.revision);
  assert.equal(afterImage.subject.sha256,execution.intent.changeSetDigest);
  assert.equal(await readFile(beforeCount,'utf8'),'once');
  assert.deepEqual(saved.result,execution.result);
  assert.deepEqual(saved.intent.changeSet,execution.intent.changeSet);
});

test('an already merged GitHub review must have the exact saved tree before it can be reconciled',async t=>{
  const f=await fixture(t),snapshot=await f.adapter.resolve({source:f.source});
  await f.adapter.prepare({snapshot,workspaceHandle:f.workspace});
  await writeFile(join(f.workspace,'app.txt'),'implemented');
  const {changeSet}=await f.adapter.collect({snapshot,workspaceHandle:f.workspace});
  const intent=await publicationIntent({taskId:'task',attemptId:'attempt',changeId:'task',snapshot,changeSet,title:'Title',description:'Description'});
  git(f.seed,'switch','-c','existing-review');
  await writeFile(join(f.seed,'app.txt'),'incorrect');
  git(f.seed,'commit','-am','Wrong tree');
  git(f.seed,'push','origin','HEAD:refs/heads/existing-review','HEAD:refs/pull/1/head');
  f.reviews.push({number:1,head:{ref:'existing-review',repo:{full_name:f.source.repository}},base:{ref:'main'},state:'closed',merged:true,
    merge_commit_sha:git(f.seed,'rev-parse','HEAD'),html_url:'https://github.com/example/project/pull/1'});
  await assert.rejects(f.adapter.reconcile({intent,reviewNumber:1}),/review_reconciliation_tree_mismatch/);
  assert.equal(await f.store.read('change:task'),null);

  await writeFile(join(f.seed,'app.txt'),'implemented');
  git(f.seed,'commit','-am','Exact saved tree');
  git(f.seed,'push','origin','HEAD:refs/heads/existing-review','HEAD:refs/pull/1/head');
  const receipt=await f.adapter.reconcile({intent,reviewNumber:1});
  assert.equal(receipt.review.revision,git(f.seed,'rev-parse','HEAD'));
  assert.deepEqual(await f.adapter.reconcile({intent,reviewNumber:1}),receipt);
  const observation=await f.adapter.observe({publication:receipt});
  assert.equal(observation.review.state,'integrated');
  assert.equal(observation.deployment.state,'unknown');
  assert.equal(f.createCalls,0);
});

test('Cabinitron child uses its parent tree and declares the native parent independently of main',async t=>{
  const f=await fixture(t,'artifacts',cabinitronRepository);
  git(f.seed,'switch','-c','codex/parent');
  await writeFile(join(f.seed,'parent.txt'),'reviewed parent content');
  git(f.seed,'add','.');git(f.seed,'commit','-m','parent');git(f.seed,'push','origin','codex/parent');
  const parentReview={id:'b'.repeat(32),head:git(f.seed,'rev-parse','HEAD')};
  f.reviews.push({...parentReview,branch:'codex/parent',status:'open'});
  const child=createArtifactsAdapter({...f.config,parentReview});
  const snapshot=await child.resolve({source:f.source});
  assert.equal(snapshot.revision,parentReview.head);
  await child.prepare({snapshot,workspaceHandle:f.workspace});
  assert.equal(await readFile(join(f.workspace,'parent.txt'),'utf8'),'reviewed parent content');
  await writeFile(join(f.workspace,'child.txt'),'child edit');
  const {changeSet}=await child.collect({snapshot,workspaceHandle:f.workspace});
  assert.deepEqual(changeSet.changes.map(c=>c.path),['child.txt']);
  const intent=await publicationIntent({taskId:'child',attemptId:'attempt',changeId:'child',snapshot,changeSet,title:'Child edit',description:'Implement and verify the change requested on top of the reviewed parent.'});
  for(const invalid of [{status:'stale'},{head:'e'.repeat(40)}]){
    Object.assign(f.reviews[0],invalid);
    await assert.rejects(child.publish({intent}),/cabinitron_parent_changed/);
    assert.equal(f.createCalls,0);
    Object.assign(f.reviews[0],parentReview,{status:'open'});
  }
  const publication=await child.publish({intent});
  const row=f.reviews.find(r=>r.id===publication.review.id);
  assert.equal(row.parentId,parentReview.id);assert.equal(row.base,parentReview.head);
  assert.equal(git(f.seed,'ls-remote','origin','refs/heads/main').split(/\s/)[0],git(f.seed,'rev-parse','main'));
  assert.equal(git(f.root,'--git-dir='+f.origin,'rev-parse',row.head+'^'),parentReview.head);
});
