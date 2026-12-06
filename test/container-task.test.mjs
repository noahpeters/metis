import test from 'node:test';
import assert from 'node:assert/strict';
import {executeContainerTask,pollRepositoryExecution,stopContainerAndConfirm} from '../runtime/cloud/container-task.mjs';
const task={taskId:'t',instructions:'work'};
function controller(overrides={}){return {startAndWaitForPorts:async()=>{},containerFetch:async()=>Response.json({state:'completed',result:{taskId:'t'}}),stop:async()=>{},destroy:async()=>{},getState:async()=>({status:'stopped'}),...overrides};}
test('container lifecycle distinguishes startup, request, response and shutdown failures without raw exception text',async()=>{
  for(const [overrides,reason] of [
    [{startAndWaitForPorts:async()=>{throw Error('maximum container instances: secret-token');}},'container_startup_capacity'],
    [{startAndWaitForPorts:async()=>{throw Error('No container instance available');}},'container_startup_unavailable'],
    [{containerFetch:async()=>{throw Error('connection reset: secret-token');}},'container_request_connection'],
    [{containerFetch:async()=>new Response('{invalid')},'container_response_unknown'],
    [{stop:async()=>{throw Error('connection reset: secret-token');},destroy:async()=>{throw Error('connection reset: secret-token');}},'container_shutdown_connection'],
    [{containerFetch:async()=>new Response('',{status:503})},'container_http_503']]){
    const receipt=await executeContainerTask(controller(overrides),task,'secret-token');assert.equal(receipt.state,'blocked');assert.equal(receipt.reason,reason);assert.doesNotMatch(JSON.stringify(receipt),/secret-token/);
  }
});
test('runner HTTP 500 records a safe disconnect, proxy failure, or application error',async()=>{
  for(const [body,reason] of [
    ['Container suddenly disconnected, try again','container_request_connection'],
    ['Error proxying request to container: connection reset secret-token','container_proxy_connection'],
    ['Error proxying request to container: out of memory secret-token','container_proxy_memory'],
    ['Failed to start container: permission denied secret-token','container_proxy_startup_permission'],
    ['{"state":"blocked","reason":"runtime_request_error"}','runtime_request_error'],
    ['unrecognized response secret-token','container_http_500'],
  ]){
    const receipt=await executeContainerTask(controller({
      containerFetch:async()=>new Response(body,{status:500}),
    }),task,'secret-token',{});
    assert.equal(receipt.reason,reason);
    assert.doesNotMatch(JSON.stringify(receipt),/secret-token/);
  }
});
test('lost launch response and transient poll errors do not launch the repository run twice',async()=>{
  const requests=[];
  const replies=[
    new Error('connection reset with secret-token'),
    new Response(null,{status:202}),
    new Response('proxy error with secret-token',{status:500}),
    new Error('connection reset with secret-token'),
    new Response(null,{status:202}),
    Response.json({receipt:{state:'completed',result:{taskId:'t'}}}),
  ];
  const envelope=await pollRepositoryExecution(async request=>{
    requests.push(request);
    const reply=replies.shift();
    if(reply instanceof Error)throw reply;
    return reply;
  },task,{},12000,{wait:async()=>{}});
  assert.equal(envelope.receipt.state,'completed');
  assert.equal(requests.filter(request=>request.method==='POST').length,1);
  assert.equal(requests[0].headers.get('x-metis-execution-mode'),'poll');
  assert.ok(requests.slice(1).every(request=>request.url.endsWith('/execution-result')&&request.headers.get('x-metis-attempt')==='t'));
  assert.doesNotMatch(JSON.stringify(envelope),/secret-token/);
});
test('a missing launch cannot be replayed and an exited process is distinguished from transport failures',async()=>{
  let launches=0;
  const uncertain=await pollRepositoryExecution(async request=>{
    if(request.method==='POST'){launches++;throw Error('connection reset');}
    return new Response(null,{status:404});
  },task,{},12000,{wait:async()=>{}});
  assert.equal(uncertain.receipt.reason,'container_launch_connection');
  assert.equal(launches,1);
  const exited=await pollRepositoryExecution(async request=>{
    if(request.method==='POST')return new Response(null,{status:202});
    throw Error('container_process_exited');
  },task,{},12000,{wait:async()=>{}});
  assert.equal(exited.receipt.reason,'container_process_exited');
});
test('an accepted run keeps its absolute deadline through repeated read timeouts',async()=>{
  for(const timedOutReads of [true,false]){
    let now=0;
    const evidence={};
    const result=await pollRepositoryExecution(async request=>{
      if(request.method==='POST')return new Response(null,{status:202});
      if(now===0){now=timedOutReads?600000:780000;return new Response(null,{status:202});}
      now=Math.min(780000,now+8000);
      throw new DOMException('Request timed out with secret-token','TimeoutError');
    },{...task,executionSlice:0},{},780000,{now:()=>now,wait:async ms=>{now+=ms;},evidence});
    assert.equal(result.receipt.reason,'container_result_timeout');
    assert.equal(evidence.executionSlice,0);
    assert.equal(evidence.deadlineAtMs,780000);
    assert.equal(evidence.budgetMs,780000);
    assert.equal(evidence.accepted,true);
    assert.ok(evidence.lastResponsiveAtMs>0);
    assert.equal(evidence.exit,'deadline');
    if(timedOutReads)assert.ok(evidence.consecutiveFailures>4);
    else assert.equal(evidence.consecutiveFailures,0);
    assert.equal(evidence.endedAtMs,780000);
    assert.doesNotMatch(JSON.stringify(evidence),/secret-token/);
  }
});
test('an accepted run delivers its receipt after a prolonged status outage without another launch',async()=>{
  for(const lostLaunchReply of [false,true]){
    let now=0,reads=0,launches=0;
    const result=await pollRepositoryExecution(async request=>{
      if(request.method==='POST'){
        launches++;
        if(lostLaunchReply)throw Error('connection reset');
        return new Response(null,{status:202});
      }
      reads++;
      if(reads===1)return new Response(null,{status:202});
      if(reads<=5)throw new DOMException('timed out','TimeoutError');
      if(reads<=9)return new Response(null,{status:503});
      return Response.json({receipt:{state:'completed'}});
    },task,{},60000,{now:()=>now,wait:async ms=>{now+=ms;}});
    assert.equal(result.receipt.state,'completed');
    assert.equal(launches,1);
    assert.equal(reads,10);
  }
});
test('persistent access denial stops status reads even after an accepted launch',async()=>{
  let now=0,reads=0;
  const evidence={};
  const result=await pollRepositoryExecution(async request=>{
    if(request.method==='POST')return new Response(null,{status:202});
    reads++;
    return new Response(null,{status:403});
  },task,{},60000,{now:()=>now,wait:async ms=>{now+=ms;},evidence});
  assert.equal(result.receipt.reason,'container_result_http_403');
  assert.equal(evidence.exit,'consecutive_failures');
  assert.equal(reads,4);
});
test('a polled run uses the final credential receipt and confirms shutdown',async()=>{
  const calls=[];
  const runner=controller({
    containerFetch:async()=>assert.fail('SDK fetch can boot another runner'),
    async fetchRunning(request){
      calls.push(request.method);
      if(request.method==='POST')return new Response(null,{status:202});
      return Response.json({receipt:{state:'completed',result:{taskId:'t',operation:'codex_exec'}},
        credential:{sequence:2,auth:'synthetic-checkin'}});
    },
    stop:async()=>calls.push('stop'),
  });
  const receipt=await executeContainerTask(runner,task,'synthetic',{},{
    grant:{slot:1,leaseId:'synthetic-lease'},broker:{async checkin(...args){calls.push(args);return true;}},
  });
  assert.deepEqual(calls,['POST','GET',['t',1,'synthetic-lease','synthetic-checkin',2],'stop']);
  assert.equal(receipt.result.credentialCheckin,'confirmed');
  assert.equal(receipt.result.containerStopped,true);
  assert.equal(receipt.result.containerPoll.exit,'receipt');
  assert.equal(receipt.result.containerPoll.lastPollStatus,200);
});
test('cloud delivery preserves note grants and safely retries pre-launch note-service failures',async()=>{
  const {transientReceipt}=await import('../src/native-recovery.mjs');
  const notes={url:'https://control.example/v1/task-notes/mcp',token:'private-note-grant',taskId:'logical-task',attemptId:'t'};
  const receipt=await executeContainerTask(controller({
    async containerFetch(request){
      assert.deepEqual((await request.json()).notes,notes);
      return Response.json({receipt:{state:'failed',reason:'task_notes_unavailable'},credential:{auth:'original',sequence:0}});
    },
  }),{...task,notes},'original',undefined,{
    broker:{async checkin(id,slot,lease,auth){assert.equal(auth,'original');return true;}},
    grant:{slot:1,leaseId:'lease'},
  });
  assert.equal(receipt.result.containerStopped,true);
  assert.equal(receipt.result.credentialCheckin,'confirmed');
  assert.equal(transientReceipt(receipt),true);
  assert.doesNotMatch(JSON.stringify(receipt),/private-note-grant|original/);
});
test('only the stopped supervisor records expiry for a missing final credential',async()=>{
  const expiresAt=Date.now()+2700000, capabilityExpiresAtMs=expiresAt+10000;
  for(const [stop,lease,capability,closure,eligible] of [
    [true,expiresAt,capabilityExpiresAtMs,null,true],
    [true,expiresAt,capabilityExpiresAtMs,'closed',true],
    [true,expiresAt,capabilityExpiresAtMs,'pending',false],
    [false,expiresAt,capabilityExpiresAtMs,null,false],
    [true,undefined,capabilityExpiresAtMs,null,false],
    [true,expiresAt,undefined,null,false],
  ]){
    const runner=controller({
      fetchRunning:async()=>{throw Error('container_process_exited');},
      getState:async()=>{if(!stop)throw Error('state unavailable');return {status:'stopped'};},
    });
    const receipt=await executeContainerTask(runner,{...task,executionSlice:0},'synthetic',{capabilityExpiresAtMs:capability},{
      grant:{slot:1,leaseId:'private-lease',expiresAt:lease},
      broker:{returnStatus:async()=>'unknown',checkin:async()=>assert.fail('no final credential')},
      artifacts:closure?{request:{taskId:'t'},broker:{close:async()=>({kind:closure})}}:undefined,
    });
    assert.equal(receipt.reason,'container_process_exited');
    assert.equal(receipt.result.credentialCheckin,'unconfirmed');
    assert.deepEqual(receipt.result.credentialRecovery,eligible?{
      leaseExpiresAtMs:expiresAt,capabilityExpiresAtMs,artifactsGrant:closure??'none',
    }:undefined);
    assert.doesNotMatch(JSON.stringify(receipt),/private-lease|synthetic/);
  }
});

test('a rejected launch returns the original credential only after the runner fences it',async()=>{
  const requests=[];
  const checkins=[];
  const broker={checkin:async(...args)=>{checkins.push(args);return true;}};
  const receipt=await executeContainerTask(controller({
    async fetchRunning(request){
      requests.push(new URL(request.url).pathname);
      if(request.url.endsWith('/execute'))return new Response(null,{status:403});
      assert.equal(request.headers.get('x-metis-attempt'),'t');
      return Response.json({sequence:0,auth:'original'});
    },
  }),task,'original',{}, {broker,grant:{slot:1,leaseId:'lease',requestId:'slice-id'}});
  assert.deepEqual(requests,['/execute','/credential-return']);
  assert.deepEqual(checkins,[['slice-id',1,'lease','original',0]]);
  assert.equal(receipt.reason,'container_http_403');
  assert.equal(receipt.result.credentialCheckin,'confirmed');
});

test('a lost check-in reply is reconciled, while an unconfirmed return blocks completion',async()=>{
  for(const status of ['returned','active']){
    let checkins=0;
    const broker={
      checkin:async()=>{checkins++;throw Error('lost check-in reply');},
      returnStatus:async()=>status,
    };
    const receipt=await executeContainerTask(controller({
      containerFetch:async()=>Response.json({
        receipt:{state:'completed',result:{taskId:'t',operation:'codex_exec'}},
        credential:{sequence:1,auth:'final'},
      }),
    }),task,'original',undefined,{broker,grant:{slot:1,leaseId:'lease'}});
    assert.equal(receipt.state,status==='returned'?'completed':'blocked');
    assert.equal(receipt.result.credentialCheckin,status==='returned'?'confirmed':'unconfirmed');
    assert.equal(checkins,status==='returned'?1:6);
    if(status==='active')assert.equal(receipt.reason,'credential_return_unconfirmed');
  }
});

test('a transient final-file read can recover the rotated credential before stopping the runner',async()=>{
  let reads=0,returned=false;
  const receipt=await executeContainerTask(controller({
    async fetchRunning(request){
      if(request.url.endsWith('/execute'))return new Response(null,{status:403});
      assert.equal(new URL(request.url).pathname,'/credential-return');
      assert.equal(request.headers.get('x-metis-attempt'),'t');
      return ++reads===1?new Response(null,{status:503}):Response.json({sequence:2,auth:'synthetic-rotated'});
    },
    async stop(){assert.equal(returned,true);},
  }),task,'synthetic-original',{},{
    grant:{slot:1,leaseId:'lease'},broker:{async checkin(id,slot,lease,auth,sequence){
      assert.deepEqual([auth,sequence],['synthetic-rotated',2]);returned=true;return true;
    }},
  });
  assert.equal(reads,2);
  assert.equal(receipt.result.credentialCheckin,'confirmed');
  assert.equal(receipt.reason,'container_http_403');
});

test('an accepted launch with no final credential never returns an older snapshot',async()=>{
  const receipt=await executeContainerTask(controller({
    fetchRunning:async request=>new Response(null,{status:request.url.endsWith('/execute')?403:204}),
  }),task,'original',{},{
    broker:{checkin:async()=>assert.fail('An older credential must not be returned')},
    grant:{slot:1,leaseId:'lease'},
  });
  assert.equal(receipt.result.credentialCheckin,'unconfirmed');
});

test('cold instance acquisition gets its own bounded window before port readiness',async()=>{
  let options;
  const receipt=await executeContainerTask(controller({startAndWaitForPorts:async value=>{options=value;}}),task,'auth');
  assert.equal(receipt.state,'completed');
  assert.deepEqual(options.cancellationOptions,{instanceGetTimeoutMS:60000,portReadyTimeoutMS:30000});
});
test('failed cleanup does not mask the original startup failure, and successful receipts are preserved',async()=>{
  let stops=0;
  const failed=await executeContainerTask(controller({startAndWaitForPorts:async()=>{throw Error('timeout');},stop:async()=>{stops++;throw Error('closed');}}),task,'auth');
  assert.equal(failed.reason,'container_startup_timeout');assert.equal(stops,1);
  assert.deepEqual(await executeContainerTask(controller(),task,'auth'),{state:'completed',result:{taskId:'t',containerStopped:true,containerStopForced:false}});
});
test('SIGTERM returning with a healthy container must force termination and confirm release',async()=>{
  let running=true;let destroyed=0;
  const cleanup=await stopContainerAndConfirm(controller({getState:async()=>({status:running?'healthy':'stopped'}),destroy:async()=>{destroyed++;running=false;}}),{delay:async()=>{},graceMs:200,forceMs:200});
  assert.equal(cleanup.forced,true);assert.equal(destroyed,1);assert.equal(running,false);
  await assert.rejects(stopContainerAndConfirm(controller({getState:async()=>({status:'healthy'})}),{delay:async()=>{},graceMs:0,forceMs:0}),/shutdown_not_confirmed/);
});

test('long repository execution extends the request deadline while standalone proofs keep their deadline',async t=>{
  const values=[];t.mock.method(AbortSignal,'timeout',ms=>{values.push(ms);return new AbortController().signal;});
  await executeContainerTask(controller(),task,'auth',{executionTimeoutMs:600000});
  await executeContainerTask(controller(),task,'auth',{readOnlyDiagnostic:true,executionTimeoutMs:2100000});
  await executeContainerTask(controller(),task,'auth');
  await executeContainerTask(controller(),{...task,verification:'intake_plan_v1'},'auth');
  assert.deepEqual(values,[780000,2280000,120000,300000]);
});

test('broker receives a private in-flight credential event and final check-in before shutdown',async()=>{
  const updated='synthetic-refreshed-file';
  const grant={slot:2,leaseId:'lease'};
  const calls=[];
  let finish;
  const broker={
    async checkpoint(...args){calls.push(['checkpoint',...args]);finish();return true;},
    async checkin(...args){calls.push(['checkin',...args]);return true;},
  };
  const instance=controller({
    containerFetch:async request=>{
      if(new URL(request.url).pathname==='/credential-update')return Response.json({sequence:1,auth:updated});
      await new Promise(resolve=>{finish=resolve;});
      return Response.json({receipt:{state:'completed',result:{operation:'codex_exec'}},credential:{sequence:1,auth:updated}});
    },
    stop:async()=>calls.push(['stop']),
  });
  const receipt=await executeContainerTask(instance,task,'synthetic-initial-file',undefined,{broker,grant});
  assert.deepEqual(calls,[
    ['checkpoint','t',2,'lease',1,updated],
    ['checkin','t',2,'lease',updated,1],
    ['stop'],
  ]);
  assert.equal(receipt.result.authSource,'credential_broker');
  assert.doesNotMatch(JSON.stringify(receipt),/synthetic|lease/);
});


test('the credential can return while the runner is still preparing its result',async()=>{
  const config={executionTimeoutMs:90000};
  let completeRun;
  const receipt=await executeContainerTask(controller({
    containerFetch:request=>request.url.endsWith('/credential-update')
      ?Response.json({sequence:1,auth:'final',final:true})
      :new Promise(resolve=>{completeRun=resolve;}),
  }),task,'initial',config,{
    grant:{slot:1,leaseId:'lease'},
    broker:{async checkin(...args){
      assert.deepEqual(args,['t',1,'lease','final',1]);
      completeRun(Response.json({receipt:{state:'completed',result:{operation:'codex_exec'}}}));
      return true;
    }},
  });
  assert.equal(receipt.state,'completed');
  assert.equal(receipt.result.credentialCheckin,'confirmed');
});

test('repository continuation requires container shutdown and credential checkin',async()=>{
  const request={...task,executionSlice:0};
  const config={executionTimeoutMs:90000};
  const grant={slot:1,leaseId:'lease'};
  const response=()=>Response.json({
    receipt:{state:'continuing',reason:'execution_timeout',result:{}},
    credential:{sequence:0,auth:'auth'}
  });
  const run=(checkin,cleanup={})=>executeContainerTask(controller({containerFetch:async()=>response(),...cleanup}),
    request,'auth',config,{grant,broker:{checkin:async()=>checkin}});
  const safe=await run(true);
  assert.equal(safe.state,'continuing');
  assert.equal(safe.result.containerStopped,true);
  assert.equal(safe.result.credentialCheckin,'confirmed');
  const missingCheckin=await run(false);
  assert.equal(missingCheckin.state,'blocked');
  assert.equal(missingCheckin.reason,'checkpoint_cleanup_unconfirmed');
  const unknownShutdown=await run(true,{stop:async()=>{throw Error('stopped?');},destroy:async()=>{throw Error('unknown');}});
  assert.equal(unknownShutdown.state,'blocked');
  assert.equal(unknownShutdown.result.containerStopped,undefined);
});

test('only a fenced launch with confirmed cleanup is eligible to retry an unknown launch error',async()=>{
  const {transientReceipt}=await import('../src/native-recovery.mjs');
  const broker={checkin:async()=>true};
  for(const fenced of [true,false]){
    const receipt=await executeContainerTask(controller({async fetchRunning(request){
      if(request.url.endsWith('/execute'))throw Error('unclassified launch failure');
      if(request.url.endsWith('/credential-return'))return Response.json({sequence:0,auth:'original',launchFenced:fenced});
      return new Response(null,{status:404});
    }}),task,'original',{}, {broker,grant:{slot:1,leaseId:'lease',requestId:'slice-id'}});
    assert.equal(receipt.reason,'container_launch_unknown');
    assert.equal(transientReceipt(receipt),fenced);
    assert.doesNotMatch(JSON.stringify(receipt),/original/);
    assert.equal(transientReceipt({...receipt,result:{...receipt.result,credentialCheckin:'unconfirmed'}}),false);
    assert.equal(transientReceipt({...receipt,result:{...receipt.result,artifactsCredentialRevocation:'pending'}}),false);
  }
});

test('failed intake records shutdown only after the stopped container is observed',async()=>{
  const planner={...task,verification:'intake_plan_v1'};
  const failed=async()=>Response.json({state:'blocked',reason:'execution_timeout'});
  const receipt=await executeContainerTask(controller({containerFetch:failed}),planner,'synthetic');
  assert.equal(receipt.result.containerStopped,true);
  const unclear=await executeContainerTask(controller({containerFetch:failed,stop:async()=>{throw Error()},destroy:async()=>{throw Error()}}),planner,'synthetic');
  assert.notEqual(unclear.result?.containerStopped,true);
});
