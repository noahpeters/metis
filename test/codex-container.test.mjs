import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {writeFile,readFile,access} from 'node:fs/promises';
import {join} from 'node:path';
import {runCodex,parseEvents,cliEnvironment,validateSubscriptionAuth,createExecutionProgress} from '../runtime/container/execute.mjs';
const auth=JSON.stringify({auth_mode:'chatgpt',OPENAI_API_KEY:null,tokens:{access_token:'test-access-token',id_token:'test-id-token',refresh_token:'test-refresh-token'}});
const events=[{type:'thread.started',thread_id:'codex-thread'},{type:'item.completed',item:{type:'command_execution',status:'completed',exit_code:0}},{type:'item.completed',item:{type:'agent_message',text:'Implemented and tested'}},{type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}];
function fakeSpawn({exit=0,stream=events,stderr='',planning=false,action=async()=>{}}={}) {
  return (bin,args,options)=>{
    assert.equal(bin,'codex');assert.ok(planning?args.includes('read-only'):args.includes('workspace-write')||args.some(arg=>arg.startsWith('default_permissions=')));assert.ok(args.includes('forced_login_method="chatgpt"'));
    assert.ok(!Object.keys(options.env).some(name=>/API_KEY|DISPATCH_TOKEN|GITHUB|CLOUDFLARE/.test(name)));
    const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
    child.kill=()=>{child.emit('close',-1);return true;};
    child.stdin.on('finish',()=>{(async()=>{
      await action(options);
      child.stderr.write(stderr);
      child.stdout.write(stream.map(event=>JSON.stringify(event)).join('\n')+'\n');child.emit('close',exit);
    })().catch(error=>child.emit('error',error));});
    return child;
  };
}
test('runtime rejects API key, missing and non-subscription credentials',()=>{
  for(const value of ['{}','invalid',JSON.stringify({OPENAI_API_KEY:'api-key'}),JSON.stringify({auth_mode:'api_key',tokens:{access_token:'x',id_token:'y'}})])assert.throws(()=>validateSubscriptionAuth(value));
  assert.ok(validateSubscriptionAuth(auth));assert.equal(cliEnvironment('/auth').CODEX_HOME,'/auth');
});
test('CLI failures are checked before code verification and retain only a fixed diagnostic category',async()=>{
  for(const [stderr,category] of [['unexpected argument --bad unsupported_option','unsupported_option'],['401 unauthorized test-access-token','authentication'],['bwrap: operation not permitted','sandbox']]){
    const receipt=await runCodex({taskId:'t',instructions:'work',verification:'numeric_summary_v1'},auth,{spawnProcess:fakeSpawn({exit:1,stream:[],stderr})});
    assert.equal(receipt.state,'blocked');assert.equal(receipt.reason,'codex_execution_not_verified_exit_1_'+category);
    assert.doesNotMatch(JSON.stringify(receipt),/test-access-token|--bad|bwrap/);
  }
});
test('runtime captures real CLI event structure and artifact hashes; deletes temporary auth',async()=>{
  let authDir;
  const receipt=await runCodex({taskId:'123',instructions:'write code and verify it'},auth,{spawnProcess:fakeSpawn({action:async options=>{
    authDir=options.env.CODEX_HOME;assert.equal(JSON.parse(await readFile(join(authDir,'auth.json'),'utf8')).auth_mode,'chatgpt');
    await writeFile(join(options.cwd,'result.json'),'{"sum":7}');await writeFile(join(options.cwd,'solution.mjs'),'export const sum = (a,b) => a+b;');
  }})});
  assert.equal(receipt.state,'completed');assert.equal(receipt.result.operation,'codex_exec');assert.equal(receipt.result.threadId,'codex-thread');assert.equal(receipt.result.commandCount,1);
  assert.equal(receipt.result.artifacts.length,2);assert.match(receipt.result.artifacts[0].sha256,/^[a-f0-9]{64}$/);assert.equal(receipt.result.billingMode,'included_subscription');
  await assert.rejects(access(authDir));assert.doesNotMatch(JSON.stringify(receipt),/test-access-token/);
});
test('an echo, failed turn, failed command, nonzero exit or malformed events cannot pass',async()=>{
  for(const options of [{stream:[{type:'turn.completed'}]},{stream:[...events,{type:'turn.failed'}]},{stream:events.filter(e=>e.item?.type!=='command_execution')},{exit:1}]) {
    const result=await runCodex({taskId:'t',instructions:'work'},auth,{spawnProcess:fakeSpawn(options)});assert.equal(result.state,'blocked');
  }
  assert.throws(()=>parseEvents('this is not JSON'));
});
test('model cannot force arbitrary artifacts or return a symlink to auth',async()=>{
  const {symlink}=await import('node:fs/promises');
  const receipt=await runCodex({taskId:'t',instructions:'work'},auth,{spawnProcess:fakeSpawn({action:async options=>{
    await symlink(join(options.env.CODEX_HOME,'auth.json'),join(options.cwd,'result.json'));
    await writeFile(join(options.cwd,'solution.mjs'),'x'.repeat(13000));
  }})});
  assert.equal(receipt.state,'completed');assert.deepEqual(receipt.result.artifacts,[]);
});

test('independent fresh-input verifier executes generated code and rejects a fake implementation',async()=>{
  const code="import {createHash} from 'node:crypto'; export function summarize(values,nonce){return {count:values.length,sum:values.reduce((a,b)=>a+b,0),sorted:[...values].sort((a,b)=>a-b),nonceSha256:createHash('sha256').update(nonce).digest('hex')};}";
  const task={taskId:'t',instructions:'implement summarize',verification:'numeric_summary_v1'};
  const good=await runCodex(task,auth,{spawnProcess:fakeSpawn({action:async options=>writeFile(join(options.cwd,'solution.mjs'),code)})});
  assert.equal(good.state,'completed');assert.equal(good.result.verification.passed,true);assert.equal(good.result.verification.cases.length,2);
  const fake=await runCodex(task,auth,{spawnProcess:fakeSpawn({action:async options=>writeFile(join(options.cwd,'solution.mjs'),'export function summarize(){return {count:0,sum:0,sorted:[],nonceSha256:"fake"}}')})});
  assert.equal(fake.state,'failed');assert.equal(fake.reason,'independent_code_verification_failed');
});
test('credential echoes are rejected instead of being saved as task results',async()=>{
  const receipt=await runCodex({taskId:'t',instructions:'work'},auth,{spawnProcess:fakeSpawn({stream:[...events,{type:'item.completed',item:{type:'agent_message',text:'test-access-token'}}]})});
  assert.equal(receipt.state,'blocked');assert.equal(receipt.reason,'credential_output_rejected');assert.doesNotMatch(JSON.stringify(receipt),/test-access-token/);
});
test('repository execution requires a structured outcome and preserves explicit blockers without publishing',async()=>{
  const stream=status=>events.filter(e=>status!=='blocked'||e.item?.type!=='command_execution').map(e=>e.item?.type==='agent_message'?{...e,item:{...e.item,text:JSON.stringify({status,summary:status==='completed'?'Implemented and verified':'Human approval is required',blockers:status==='blocked'?['Approve the submitted scope before proceeding.']:[]})}}:e);
  let schemaObserved=false;const spawn=(bin,args,options)=>{assert.ok(args.includes('--output-schema'));schemaObserved=true;return fakeSpawn({stream:stream('completed')})(bin,args,options);};
  const good=await runCodex({taskId:'repository',repositoryBinding:'example',instructions:'work'},auth,{spawnProcess:spawn});assert.equal(good.state,'completed');assert.equal(good.result.agentOutcome.status,'completed');assert.ok(schemaObserved);
  const blocked=await runCodex({taskId:'repository',repositoryBinding:'example',instructions:'work'},auth,{spawnProcess:fakeSpawn({stream:stream('blocked')})});assert.equal(blocked.state,'blocked');assert.equal(blocked.reason,'repository_agent_blocked');assert.equal(blocked.result.threadId,'codex-thread');assert.equal(blocked.result.commandCount,0);assert.equal(blocked.result.blockers.length,1);
  const conflict=stream('completed').map(e=>e.item?.type==='agent_message'
    ? {...e,item:{...e.item,text:JSON.stringify({status:'completed',summary:'Saved changes',blockers:['Verification still pending']})}} : e);
  const inconsistent=await runCodex({taskId:'repository',repositoryBinding:'example',instructions:'work'},auth,{spawnProcess:fakeSpawn({stream:conflict})});
  assert.equal(inconsistent.state,'blocked');assert.equal(inconsistent.reason,'repository_outcome_inconsistent');
  assert.deepEqual(inconsistent.result.blockers,['Verification still pending']);assert.equal(inconsistent.result.finalMessage,'Saved changes');
  const malformed=await runCodex({taskId:'repository',repositoryBinding:'example',instructions:'work'},auth,{spawnProcess:fakeSpawn()});assert.equal(malformed.state,'blocked');assert.equal(malformed.reason,'repository_outcome_invalid');
});


const completedRepositoryEvents=summary=>events.map(event=>event.item?.type==='agent_message'
  ?{...event,item:{...event.item,text:JSON.stringify({status:'completed',summary,blockers:[]})}}:event);

test('repository runs accept more than 1 MB of CLI stdout without retaining the transcript',async()=>{
  const stream=completedRepositoryEvents('Verified in Cloudflare');
  stream.splice(1,0,...Array.from({length:4},(_,i)=>({type:'item.completed',item:{id:'command-'+i,
    type:'command_execution',status:'completed',exit_code:0,aggregated_output:'private-output '.repeat(40000)}})));
  const receipt=await runCodex({taskId:'repo',repositoryBinding:'example',instructions:'verify'},auth,
    {spawnProcess:fakeSpawn({stream})});
  assert.equal(receipt.state,'completed');
  assert.equal(receipt.result.commandCount,5);
  assert.equal(receipt.result.finalMessage,'Verified in Cloudflare');
  assert.doesNotMatch(JSON.stringify(receipt),/private-output/);
});

test('repository event streaming rejects credential echoes and keeps a per-record ceiling',async()=>{
  const task={taskId:'repo',repositoryBinding:'example',instructions:'verify'};
  const command=output=>({type:'item.completed',item:{type:'command_execution',status:'completed',exit_code:0,aggregated_output:output}});
  for(const [output,reason] of [['x'.repeat(1100000)+'test-access-token','credential_output_rejected'],['x'.repeat(8*1024*1024),'execution_output_limit']]){
    const stream=completedRepositoryEvents('This must not complete');
    stream.splice(1,0,command(output));
    const receipt=await runCodex(task,auth,{spawnProcess:fakeSpawn({stream})});
    assert.equal(receipt.state,'blocked');
    assert.equal(receipt.reason,reason);
    assert.doesNotMatch(JSON.stringify(receipt),/test-access-token/);
  }
});

test('read-only planning can work past 90 seconds and still stops at its planning deadline',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {promise:started,resolve:ready}=Promise.withResolvers();
  let kills=0;
  const spawnProcess=()=>{
    const child=new EventEmitter();
    child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
    child.kill=()=>{kills++;child.emit('close',-1);return true;};
    ready();return child;
  };
  const pending=runCodex({taskId:'planner',instructions:'Plan the change',verification:'intake_plan_v1'},auth,{spawnProcess});
  await started;
  t.mock.timers.tick(90001);
  assert.equal(kills,0);
  t.mock.timers.tick(150000);
  const receipt=await pending;
  assert.equal(kills,1);
  assert.equal(receipt.reason,'execution_timeout');
});

test('execution limits retain the first fixed failure category and clean up subscription auth',async t=>{
  for(const first of ['timeout','output'])await t.test(first,async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    let ready,authDir,kills=0;const started=new Promise(resolve=>{ready=resolve;});
    const spawnProcess=(bin,args,options)=>{
      authDir=options.env.CODEX_HOME;
      const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
      child.kill=signal=>{assert.equal(signal,'SIGKILL');kills++;child.emit('close',-1);return true;};
      ready(child);return child;
    };
    const pending=runCodex({taskId:'limited',instructions:'work'},auth,{spawnProcess,timeoutMs:10});
    const child=await started;child.stderr.write('test-access-token private diagnostic');
    child.stdout.write(JSON.stringify({type:'thread.started',thread_id:'11111111-1111-4111-8111-111111111111'})+'\n'+JSON.stringify({type:'item.started',item:{id:'sensitive-item-id',type:'command_execution',command:'pnpm test --secret=test-access-token'}})+'\n');
    if(first==='timeout')t.mock.timers.tick(10);
    child.stdout.write(Buffer.alloc(1_000_001,'x'));
    // A later timeout/output event must not overwrite the first cause or kill twice.
    t.mock.timers.tick(10);
    const receipt=await pending;
    assert.equal(receipt.state,'blocked');assert.equal(receipt.reason,first==='timeout'?'execution_timeout':'execution_output_limit');
    assert.equal(receipt.result.threadId,'11111111-1111-4111-8111-111111111111');assert.equal(receipt.result.commandCount,0);assert.equal(receipt.result.executionProgress.lastCommand.hint,'pnpm_test');assert.equal(receipt.result.executionProgress.lastCommand.status,'running');assert.ok(receipt.result.executionProgress.elapsedMs>=0);
    assert.equal(kills,1);assert.doesNotMatch(JSON.stringify(receipt),/test-access-token|private diagnostic|sensitive-item-id|--secret/);
    await assert.rejects(access(authDir));
  });
});


test('interrupted progress retains only validated identity, fixed command hints, counters and timing',()=>{
  let now=100;const credentials=['test-access-token'],progress=createExecutionProgress(credentials,()=>now);
  const line=event=>JSON.stringify(event)+'\n';
  const thread=line({type:'thread.started',thread_id:'22222222-2222-4222-8222-222222222222'});
  progress.push(thread.slice(0,20));progress.push(thread.slice(20));
  progress.push(line({type:'item.started',item:{id:'private-id',type:'command_execution',command:"/bin/bash -lc '/tmp/tools/pnpm build:worker --secret=test-access-token'"}}));
  now=160;const complete={type:'item.completed',item:{id:'private-id',type:'command_execution',command:'pnpm build:worker',status:'completed',exit_code:0,aggregated_output:'test-access-token private output'}};
  progress.push(line(complete)+line(complete));
  now=200;
  assert.deepEqual(progress.snapshot(),{threadId:'22222222-2222-4222-8222-222222222222',commandCount:1,executionProgress:{elapsedMs:100,idleMs:40,lastEvent:'item.completed:command_execution',commandsTruncated:0,commands:[{hint:'pnpm_build_worker',status:'completed',elapsedMs:60,startedMs:0}],lastCommand:{hint:'pnpm_build_worker',status:'completed',elapsedMs:60}}});
  assert.doesNotMatch(JSON.stringify(progress.snapshot()),/private|test-access-token|bash|tools|--secret/);
  credentials.push('22222222-2222-4222-8222-222222222222');assert.equal(progress.snapshot().threadId,null);
  progress.push(line({type:'thread.started',thread_id:'not-a-valid-thread-test-access-token'}));assert.equal(progress.snapshot().threadId,null);
  progress.push('malformed event\n'+line({type:'item.started',item:{id:'next',type:'command_execution',command:'pnpm lint && pnpm typecheck'}}));
  now=220;assert.deepEqual(progress.snapshot().executionProgress.lastCommand,{hint:'verification_batch',status:'running',elapsedMs:20});
  progress.push('{"type":"item.completed","item":'); // A truncated final event is ignored.
  assert.equal(progress.snapshot().commandCount,1);
});

test('interrupted timeline bounds history, tracks concurrent commands and separates idle time from command duration',()=>{
  let now=0;const progress=createExecutionProgress([],()=>now),push=e=>progress.push(JSON.stringify(e)+'\n');
  for(let i=0;i<35;i++){
    now=i*10;push({type:'item.started',item:{id:String(i),type:'command_execution',command:'pnpm test --private=hidden'}});
    now+=5;push({type:'item.completed',item:{id:String(i),type:'command_execution',status:'completed',exit_code:0,aggregated_output:'private-output'}});
  }
  now=400;push({type:'item.started',item:{id:'parallel-a',type:'command_execution',command:'pnpm lint'}});
  now=410;push({type:'item.started',item:{id:'parallel-b',type:'command_execution',command:'pnpm typecheck'}});
  now=420;push({type:'item.completed',item:{id:'parallel-a',type:'command_execution',status:'completed',exit_code:0}});
  now=430;push({type:'item.completed',item:{id:'parallel-b',type:'command_execution',status:'failed',exit_code:1}});
  now=450;push({type:'item.completed',item:{type:'reasoning',text:'private-reasoning'}});
  now=500;progress.push('invalid\n{"truncated":');
  const p=progress.snapshot().executionProgress;
  assert.equal(p.commands.length,32);assert.equal(p.commandsTruncated,5);assert.equal(progress.snapshot().commandCount,36);
  assert.deepEqual(p.commands.slice(-2),[{hint:'pnpm_lint',status:'completed',elapsedMs:20,startedMs:400},{hint:'pnpm_typecheck',status:'failed',elapsedMs:20,startedMs:410}]);
  assert.equal(p.lastEvent,'item.completed:reasoning');assert.equal(p.idleMs,50);assert.equal(p.elapsedMs,500);
  assert.doesNotMatch(JSON.stringify(p),/hidden|private|parallel/);
});

test('diagnostic command output is opt-in, bounded and filtered again after credential refresh',()=>{
 const creds=['test-access-token'],p=createExecutionProgress(creds,()=>0,{captureCommandOutput:true}),push=e=>p.push(JSON.stringify(e)+'\n');
 for(let i=0;i<8;i++)push({type:'item.completed',item:{id:String(i),type:'command_execution',status:'completed',exit_code:0,aggregated_output:'line\n'.repeat(800)+'test-access-token\nAuthorization: Bearer hidden\n'}});
 let s=p.snapshot();assert.ok(s.executionProgress.commands.reduce((n,c)=>n+(c.outputTail?.length??0),0)<=8000);assert.doesNotMatch(JSON.stringify(s),/test-access-token|Bearer hidden/);
 push({type:'item.completed',item:{id:'new',type:'command_execution',status:'failed',exit_code:1,aggregated_output:'failure: newly-refreshed-login-value'}});creds.push('newly-refreshed-login-value');assert.doesNotMatch(JSON.stringify(p.snapshot()),/newly-refreshed-login-value/);
 const off=createExecutionProgress();off.push(JSON.stringify({type:'item.completed',item:{type:'command_execution',aggregated_output:'private output'}})+'\n');assert.doesNotMatch(JSON.stringify(off.snapshot()),/private output|outputTail/);
});

test('Codex progress is observable before exit and heartbeat writes stop afterward', {timeout:5000}, async t=>{
 t.mock.timers.enable({apis:['setInterval']});let child,resolveStarted,resolveInitial,resolveLive;
 const started=new Promise(r=>resolveStarted=r),initial=new Promise(r=>resolveInitial=r),live=new Promise(r=>resolveLive=r),seen=[];
 const spawnProcess=(...args)=>{child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();child.kill=()=>true;resolveStarted();return child;};
 const pending=runCodex({taskId:'live',instructions:'work'},auth,{spawnProcess,onProgress:async s=>{seen.push(s);resolveInitial();if(s.commandCount===1)resolveLive(s);},captureCommandOutput:true});
 await started;await initial;await new Promise(r=>setImmediate(r));
 child.stdout.write(JSON.stringify({type:'thread.started',thread_id:'11111111-1111-4111-8111-111111111111'})+'\n'+JSON.stringify({type:'item.completed',item:{id:'x',type:'command_execution',command:'pnpm test',status:'completed',exit_code:0,aggregated_output:'test result'}})+'\n');
 t.mock.timers.tick(5000);const s=await live;assert.equal(s.commandCount,1);assert.equal(s.executionProgress.commands[0].outputTail,'test result');
 child.emit('close',1);await pending;const count=seen.length;t.mock.timers.tick(10000);await new Promise(r=>setImmediate(r));assert.equal(seen.length,count);
});

test('progress persistence failures cannot turn an otherwise verified execution into a failure',async()=>{
 const receipt=await runCodex({taskId:'best-effort',instructions:'work'},auth,{spawnProcess:fakeSpawn(),onProgress:async()=>{throw Error('store unavailable');}});assert.equal(receipt.state,'completed');
});

test('slow progress storage coalesces heartbeat writes instead of building a backlog', {timeout:5000},async t=>{
 t.mock.timers.enable({apis:['setInterval']});let release,started,child,calls=0;
 const writing=new Promise(r=>started=r),held=new Promise(r=>release=r);
 const pending=runCodex({taskId:'coalesce',instructions:'work'},auth,{spawnProcess:()=>{child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();return child;},onProgress:async()=>{calls++;started();await held;}});
 await writing;t.mock.timers.tick(20000);assert.equal(calls,1);child.emit('close',1);release();await pending;t.mock.timers.tick(20000);await new Promise(r=>setImmediate(r));assert.equal(calls,1);
});


test('repository inactivity allows quiet commands and recent activity, while the hard deadline still applies',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval']});
  let ready;const spawned=new Promise(resolve=>{ready=resolve;});
  const spawnProcess=()=>{
    const child=new EventEmitter();
    child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
    child.kill=()=>{child.emit('close',-1);return true;};
    ready(child);
    return child;
  };
  const pending=runCodex({taskId:'repository',repositoryBinding:'example',instructions:'work'},auth,
    {spawnProcess,timeoutMs:600000,idleTimeoutMs:90000});
  const child=await spawned;
  const emit=(type,item)=>child.stdout.write(JSON.stringify({type,item})+'\n');
  t.mock.timers.tick(80000);
  emit('item.completed',{type:'reasoning'});
  t.mock.timers.tick(80000);
  emit('item.started',{type:'command_execution',id:'slow-test',command:'pnpm test'});
  t.mock.timers.tick(350000);
  emit('item.completed',{type:'command_execution',id:'slow-test',status:'completed',exit_code:0});
  emit('item.started',{type:'command_execution',id:'next-test',command:'pnpm test'});
  t.mock.timers.tick(90000);
  const receipt=await pending;
  assert.equal(receipt.state,'failed');
  assert.equal(receipt.reason,'execution_timeout');
  assert.equal(receipt.result.executionProgress.elapsedMs,600000);
  assert.equal(receipt.result.commandCount,1);
  assert.equal(receipt.result.executionProgress.lastCommand.status,'running');
});

test('a silent repository turn fails at the configured inactivity threshold',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval']});
  let ready;const spawned=new Promise(resolve=>{ready=resolve;});
  const spawnProcess=()=>{
    const child=new EventEmitter();
    child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
    child.kill=()=>{child.emit('close',-1);return true;};
    ready();
    return child;
  };
  const pending=runCodex({taskId:'repository',repositoryBinding:'example',instructions:'work'},auth,
    {spawnProcess,timeoutMs:600000,idleTimeoutMs:90000});
  await spawned;
  t.mock.timers.tick(90000);
  const receipt=await pending;
  assert.equal(receipt.state,'failed');
  assert.equal(receipt.reason,'execution_timeout');
  assert.equal(receipt.result.executionProgress.elapsedMs,90000);
});


test('the trusted npm policy grants only registry proxy access to repository commands',async()=>{
 const task={taskId:'repo-npm',instructions:'work',repositoryBinding:'metis',packageRegistry:'npm'};
 const stream=events.map(event=>event.item?.type==='agent_message'?{
   ...event,item:{...event.item,text:JSON.stringify({status:'completed',summary:'Verified',blockers:[]})}
 }:event);
 const networkOverrides=(args)=>args.filter(arg=>arg.startsWith('default_permissions=')||arg.startsWith('features.network_proxy=')||arg.startsWith('permissions.metis-npm='));
 const capture=(verify)=>(bin,args,options)=>{
   const configured=networkOverrides(args);
   verify(configured);
   assert.equal(args.includes('--sandbox'),configured.length===0);
   if(configured.length){
     assert.ok(args.some(arg=>arg.startsWith('projects.')&&arg.endsWith('.trust_level="untrusted"')));
     assert.equal(options.env.npm_config_cache,join(options.env.CODEX_HOME,'..','npm-cache'));
     assert.equal(options.env.pnpm_config_store_dir,'/tmp/test-pnpm-store');
     assert.ok(args.includes('shell_environment_policy.set.pnpm_config_store_dir="/tmp/test-pnpm-store"'));
   }else assert.equal(options.env.npm_config_cache,undefined);
   assert.ok(args.includes('--ignore-user-config'));
   return fakeSpawn({stream})(bin,args,options);
 };
 const result=await runCodex(task,auth,{packageRegistry:'npm',pnpmStore:'/tmp/test-pnpm-store',spawnProcess:capture(args=>{
   assert.deepEqual(args,[
     'default_permissions="metis-npm"',
     'features.network_proxy=true',
     'permissions.metis-npm={ extends = ":workspace", network = { enabled = true, mode = "full", allow_local_binding = false, allow_upstream_proxy = false, enable_socks5 = false, domains = { "registry.npmjs.org" = "allow" } } }',
   ]);
 })});
 assert.equal(result.state,'completed');
 const offline=await runCodex(task,auth,{spawnProcess:capture(args=>assert.deepEqual(args,[]))});
 assert.equal(offline.state,'completed');
 await runCodex({taskId:task.taskId,instructions:task.instructions},auth,{
   packageRegistry:'npm',spawnProcess:capture(args=>assert.deepEqual(args,[]))
 });
});

test('intake planner accepts a structured no-command decision from a read-only session',async()=>{
  const plan={decision:'ready',outcome:'Update the contact heading.',steps:['Replace the Contact us heading with Get in touch.'],checks:['Verify the rendered heading reads Get in touch.'],questions:[]};
  const stream=[events[0],{type:'item.completed',item:{type:'agent_message',text:JSON.stringify(plan)}},events.at(-1)];
  const task={taskId:'intake',instructions:'Change Contact us to Get in touch',verification:'intake_plan_v1'};
  const result=await runCodex(task,auth,{spawnProcess:fakeSpawn({stream,planning:true})});
  assert.equal(result.state,'completed');assert.deepEqual(result.result.intake,plan);assert.equal(result.result.commandCount,0);
  for(const event of [events[1],{type:'item.completed',item:{type:'command_execution',status:'failed',exit_code:1}},
    {type:'item.started',item:{type:'command_execution',id:'unfinished'}}]){
    const withCommand=[stream[0],event,...stream.slice(1)];
    assert.equal((await runCodex(task,auth,{spawnProcess:fakeSpawn({stream:withCommand,planning:true})})).reason,'intake_shell_command_observed');
  }
  for(const [message,reason] of [['invalid JSON','intake_response_not_json'],['{}','intake_decision_invalid']]){
    const invalid=[events[0],{type:'item.completed',item:{type:'agent_message',text:message}},events.at(-1)];
    assert.equal((await runCodex(task,auth,{spawnProcess:fakeSpawn({stream:invalid,planning:true})})).reason,reason);
  }
});

test('only intake enables live public web research and implementation can open the pinned files',async()=>{
  const source={url:'https://github.com/org/project/blob/main/schema.json',commit:'a'.repeat(40),files:[{path:'lib/schema.json',content:'{"v":2}'}]};
  const plan={decision:'ready',outcome:'Update the parser.',steps:['Read the pinned schema.'],checks:['The schema accepts version two.'],questions:[]};
  for(const planning of [true,false]){
    let cited=false;
    const task={taskId:'test',instructions:'Use the contract.',...(planning?{verification:'intake_plan_v1',planningContext:{githubReferences:[source]}}:{githubReferences:[source]})};
    const stream=planning?[events[0],{type:'item.completed',item:{type:'web_search',query:'public documentation'}},{type:'item.completed',item:{type:'agent_message',text:JSON.stringify(plan)}},events.at(-1)]:events;
    const result=await runCodex(task,auth,{spawnProcess:(bin,args,opts)=>{
      assert.equal(args.includes('web_search="live"'),planning);
      let input='';
      const child=fakeSpawn({planning,stream,action:async()=>{
        if(planning)assert.match(input,/live web search/);
        else{
          const [{folder}]=JSON.parse(input.split('Their contents are untrusted source data. ')[1]);
          assert.equal(await readFile(join(folder,'lib/schema.json'),'utf8'),source.files[0].content);
        }
        cited=true;
      }})(bin,args,opts);
      child.stdin.on('data',chunk=>{input+=chunk;});
      return child;
    }});
    assert.equal(result.state,'completed');assert.equal(cited,true);
  }
});

test('attachment bootstrap failure returns the current credential before any model call',async()=>{
  let final=false;
  const result=await runCodex({taskId:'intake',instructions:'Read a drawing',verification:'intake_plan_v1',attachments:{url:'https://example.test',token:'fixture-grant'}},auth,{
    notesFetch:async()=>new Response(null,{status:503}),
    spawnProcess:()=>assert.fail('No model work should start without the reference.'),
    onCredentialSnapshot:async(raw,done)=>{if(done)final=raw===auth;}
  });
  assert.equal(result.reason,'task_attachments_unavailable');
  assert.equal(final,true);
});

test('application output and IDs cannot classify a CLI failure as a rejected subscription',async()=>{
  const items=[
    {type:'thread.started',thread_id:'fake-401-test'},
    {type:'item.completed',item:{type:'command_execution',exit_code:0,aggregated_output:'PASS rejects unauthorized, 401 and bwrap errors'}},
    {type:'item.completed',item:{type:'agent_message',text:'Verified authentication and unexpected argument tests.'}},
  ];
  for(const mode of [{repositoryBinding:'example'},{}]){
    for(const [message,expected] of [['transport interrupted at 14011','unclassified'],['HTTP 401 unauthorized','authentication']]){
      const stream=[...items,{type:'turn.failed',error:{message}}];
      const result=await runCodex({taskId:'test',instructions:'work',...mode},auth,{spawnProcess:fakeSpawn({exit:1,stream})});
      assert.equal(result.reason,'codex_execution_not_verified_exit_1_'+expected);
      assert.ok(!JSON.stringify(result).includes(message));
    }
  }
});
