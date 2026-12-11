import {retrieveCabinitronCache} from './cabinitron-cache.mjs';
import {intakeRequestMs} from '../../src/intake-plan.mjs';
import {artifactsDeliveryHeader,startArtifactsDelivery} from './artifacts-delivery.mjs';
import {recoverableStoppedPoll} from '../../src/stopped-repository-poll.mjs';
import {repositoryRequestTimeoutMs} from '../repositories/deadline.mjs';
// Never persist an exception's text: startup errors may include credentials.
function category(error) {
  const text=String(error?.message??error);
  if(/maximum.*container|max.*instance|capacity/i.test(text))return 'capacity';
  if(/no.*instance|instance.*unavailable/i.test(text))return 'unavailable';
  if(/timeout|timed out|deadline/i.test(text))return 'timeout';
  if(/permission|unauthorized|forbidden|403/i.test(text))return 'permission';
  if(/image|registry|pull/i.test(text))return 'image';
  if(/out of memory|\boom\b/i.test(text))return 'memory';
  if(/connect|closed|reset|disconnected|canceled|cancelled/i.test(text))return 'connection';
  return 'unknown';
}
async function containerHttpFailure(response) {
  const fallback=`container_http_${response.status}`;
  if(response.status!==500||!response.body) {
    await response.body?.cancel().catch(()=>{});
    return fallback;
  }
  // Read one bounded prefix and report only fixed categories. SDK error
  // messages and JSON returned by the runtime are never persisted verbatim.
  const reader=response.body.getReader();
  try {
    const {value}=await reader.read();
    const prefix=new TextDecoder().decode(value?.subarray(0,256));
    if(prefix.startsWith('Container suddenly disconnected'))return 'container_request_connection';
    if(prefix.startsWith('Failed to start container:'))return 'container_proxy_startup_'+category(prefix);
    if(prefix.startsWith('Error proxying request to container:'))return 'container_proxy_'+category(prefix);
    if(/^\{"state":"blocked","reason":"runtime_request_error"\}/.test(prefix))return 'runtime_request_error';
  }catch {
    return 'container_response_connection';
  }finally{await reader.cancel().catch(()=>{});}
  return fallback;
}

export async function stopContainerAndConfirm(container,{delay=ms=>new Promise(resolve=>setTimeout(resolve,ms)),graceMs=2000,forceMs=5000}={}) {
  const wait=async timeout=>{
    for(let elapsed=0;elapsed<=timeout;elapsed+=100){
      const {status}=await container.getState();
      if(status==='stopped'||status==='stopped_with_code')return true;
      if(elapsed<timeout)await delay(100);
    }
    return false;
  };
  try{await container.stop();if(await wait(graceMs))return {forced:false};}catch{}
  // stop() only signals SIGTERM; destroy() terminates the VM without deleting
  // the Durable Object's task receipts. Do not leave the instance occupied.
  await container.destroy();
  if(!await wait(forceMs))throw new Error('container_shutdown_not_confirmed');
  return {forced:true};
}
// The launch is sent exactly once. If its reply goes missing, only read
// status. Never use the SDK's auto-starting fetch for status requests.
export async function pollRepositoryExecution(fetch,task,headers,timeoutMs,{
  wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)),now=Date.now,evidence={},resumeDeadline,
}={}) {
  const startedAtMs=now(),deadline=resumeDeadline??startedAtMs+timeoutMs;
  Object.assign(evidence,{
    executionSlice:task.executionSlice??null,startedAtMs,deadlineAtMs:deadline,budgetMs:timeoutMs,
    pollCount:0,consecutiveFailures:0,
  });
  const finish=(exit,value)=>{
    Object.assign(evidence,{exit,endedAtMs:now(),accepted});
    return value;
  };
  const blocked=(exit,reason)=>finish(exit,{receipt:{state:'blocked',reason}});
  const request=(path,init)=>fetch(new Request('http://container'+path,{
    ...init,signal:AbortSignal.timeout(Math.max(1,Math.min(8000,deadline-now()))),
  }));
  let launchFailure,accepted=false;
  if(resumeDeadline===undefined)try {
    const reply=await request('/execute',{method:'POST',headers:{
      'content-type':'application/json','x-metis-execution-mode':'poll',...headers,
    },body:JSON.stringify(task)});
    evidence.launchStatus=reply.status;
    if(reply.status===200)return finish('receipt',await reply.json());
    if(reply.status===202){
      accepted=true;
      await reply.body?.cancel().catch(()=>{});
    }
    else if(reply.status<500)return blocked('launch_rejected',await containerHttpFailure(reply));
    else launchFailure=await containerHttpFailure(reply);
  }catch(error) {
    if(error?.message==='container_process_exited')return blocked('process_exited','container_process_exited');
    launchFailure='container_launch_'+category(error);
  }
  if(launchFailure)evidence.launchFailure=launchFailure;
  let failures=0,earlyExitFailures=0,reason='container_result_transport';
  while(now()<deadline||(resumeDeadline!==undefined&&evidence.pollCount===0)) {
    evidence.pollCount++;
    evidence.lastPollAtMs=now();
    evidence.lastPollStatus=null;
    try {
      const reply=await request('/execution-result',{headers:{'x-metis-attempt':task.taskId}});
      evidence.lastPollStatus=reply.status;
      if(reply.status===200)return finish('receipt',await reply.json());
      await reply.body?.cancel().catch(()=>{});
      if(reply.status===202){
        accepted=true;
        evidence.lastResponsiveAtMs=now();
        failures=0;
        earlyExitFailures=0;
      } else {
        reason=reply.status===404?(launchFailure??'container_result_missing'):'container_result_http_'+reply.status;
        failures++;
        const transient=[408,429,500,502,503,504].includes(reply.status);
        earlyExitFailures=accepted&&transient?0:earlyExitFailures+1;
      }
    }catch(error) {
      if(error?.message==='container_process_exited')return blocked('process_exited','container_process_exited');
      reason='container_result_'+category(error);
      failures++;
      earlyExitFailures=accepted&&reason!=='container_result_permission'?0:earlyExitFailures+1;
    }
    evidence.consecutiveFailures=failures;
    if(failures)evidence.lastPollFailure=reason;
    else delete evidence.lastPollFailure;
    // A transient status outage cannot prove that an accepted run stopped.
    // Keep its existing deadline and read only from the original instance.
    if(earlyExitFailures>=4)return blocked('consecutive_failures',reason);
    const remaining=deadline-now();
    if(remaining>0)await wait(Math.min(2000,remaining));
  }
  return blocked('deadline', 'container_result_timeout');
}

const validCredential = value=>typeof value?.auth==='string'&&Number.isSafeInteger(value.sequence)&&value.sequence>=0;

async function readFinalCredential(fetch,attemptId){
  // Repeating this fenced read cannot launch a task or rotate its credential.
  for(const delay of [0,250,750,1500]){
    if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
    try{
      const response=await fetch(new Request('http://container/credential-return',{
        method:'POST',headers:{'x-metis-attempt':attemptId},signal:AbortSignal.timeout(5000),
      }));
      if(response.status===200){
        const credential=await response.json();
        if(validCredential(credential))return credential;
        return null;
      }
      await response.body?.cancel();
      if(![202,204,408,429,500,502,503,504].includes(response.status))break;
    }catch(error){
      if(error?.message==='container_process_exited')break;
    }
  }
  return null;
}

export async function confirmCredentialReturn(broker,requestId,grant,credential){
  const {slot,leaseId}=grant;
  for(let attempt=0;attempt<3;attempt++){
    try {
      if(validCredential(credential)&&await broker.checkin(requestId,slot,leaseId,credential.auth,credential.sequence))return true;
    }catch{}
    try {
      if(await broker.returnStatus?.(requestId,slot,leaseId)==='returned')return true;
    }catch{}
    // A missing final cache cannot be substituted with an earlier checkpoint.
    if(!validCredential(credential))break;
    if(attempt<2)await new Promise(resolve=>setTimeout(resolve,250*2**attempt));
  }
  return false;
}

export async function reconnectContainerTask(container,task,handle,{broker,artifactsBroker,recovery}){
  if(!handle||handle.taskId!==task.taskId||handle.slice!==task.executionSlice||Date.now()>=handle.expiresAt)return null;
  const {runnerKey,requestId,slot,leaseId,deliveryKey}=handle;
  const grant={slot,leaseId};
  if(!broker||(deliveryKey&&!artifactsBroker))return null;
  const fetch=request=>{
    const headers=new Headers(request.headers);
    headers.set('x-metis-runner-key',runnerKey);
    return container.fetchRunning(new Request(request,{headers}));
  };
  let receipt=handle.receipt, credential, delivery;
  try{
    if(container.ctx.container?.running===true){
      // Authenticate the live process before operating on its credentials or lifecycle.
      const status=await fetch(new Request('http://container/execution-result',{headers:{'x-metis-attempt':task.taskId},signal:AbortSignal.timeout(5000)}));
      if(status.status===200){
        const envelope=await status.json();receipt=envelope.receipt;credential=envelope.credential;
      }else{
        await status.body?.cancel();
        if(status.status!==202||receipt||Date.now()>=handle.deadlineAtMs)return null;
        if(deliveryKey)delivery=startArtifactsDelivery({containerFetch:fetch},{broker:artifactsBroker,request:{taskId:requestId}},deliveryKey);
        const evidence={};
        const envelope=await pollRepositoryExecution(fetch,task,{},0,{evidence,resumeDeadline:Math.min(handle.deadlineAtMs,handle.expiresAt)});
        if(evidence.exit!=='receipt')return null;
        receipt=envelope.receipt;credential=envelope.credential;
      }
    }
    if(!receipt||!['completed','continuing','blocked','failed'].includes(receipt.state)||Date.now()>=handle.expiresAt)return null;
    await recovery.stage(receipt);
    if(!validCredential(credential)&&container.ctx.container?.running===true)credential=await readFinalCredential(fetch,task.taskId);
    const returned=await confirmCredentialReturn(broker,requestId,grant,credential);
    let revoked;
    if(deliveryKey){
      const close=delivery?await delivery.finish():await artifactsBroker.close(requestId);
      revoked=close?.kind==='closed'?'confirmed':'pending';
    }
    // Keep the authenticated process available for another final-cache read
    // if the broker is temporarily unreachable. The handle has a hard expiry.
    if(!returned||revoked==='pending')return null;
    const stopped=container.ctx.container?.running===false?{forced:false}:await stopContainerAndConfirm(container);
    const result={...receipt.result,containerStopped:true,containerStopForced:stopped.forced,credentialCheckin:'confirmed',
      ...(revoked&&{artifactsCredentialRevocation:revoked})};
    if(result.operation==='codex_exec')result.authSource='credential_broker';
    return {...receipt,result};
  }catch{return null;}
  finally{await delivery?.pause();}
}

export async function executeContainerTask(container,task,auth,repositoryConfig,{broker,grant,artifacts,recovery,testCacheService}={}) {
  let phase='startup';let receipt;let finalCredential;let lastSequence=0;let credentialReturned=false;
  let pollTimer,pendingUpdate,delivery,artifactsRevocation,pollEvidence;
  const poll=repositoryConfig&&typeof container.fetchRunning==='function';
  const runnerKey=crypto.randomUUID();
  const authorized=request=>{
    const headers=new Headers(request.headers);
    headers.set('x-metis-runner-key',runnerKey);
    return new Request(request,{headers});
  };
  const fetch=request=>poll?container.fetchRunning(authorized(request)):container.containerFetch(authorized(request));
  const fetchActive=typeof container.fetchRunning==='function'?request=>container.fetchRunning(authorized(request)):fetch;
  const requestId=grant?.requestId??task.taskId;
  const sendCheckpoint=async()=>{
    if(credentialReturned)return;
    const reply=await fetchActive(new Request('http://container/credential-update',{signal:AbortSignal.timeout(5000)}));
    if(reply.status!==200)return;
    const update=await reply.json();
    if(!validCredential(update))return;
    if(update.final===true){
      // The final snapshot is immutable once the single-use CLI exits.
      finalCredential=update;
      credentialReturned=await confirmCredentialReturn(broker,requestId,grant,update);
    }else if(update.sequence>lastSequence&&await broker.checkpoint(requestId,grant.slot,grant.leaseId,update.sequence,update.auth)){
      lastSequence=update.sequence;
    }
  };
  try {
    // Use repository authority already resolved by the service, never the task payload.
    const {cabinitronTestCache: _,...launchTask}=task;
    const cache=await retrieveCabinitronCache(testCacheService,repositoryConfig,task);
    if(cache)launchTask.cabinitronTestCache=cache;
    // Instance acquisition has a separate SDK default of only eight seconds.
    // Give cold placement time to finish before the port-readiness window.
    await container.startAndWaitForPorts({ports:8080,startOptions:{envVars:{METIS_CREDENTIAL_JSON:auth,METIS_RUNNER_KEY:runnerKey,...(repositoryConfig?{METIS_REPOSITORY_CONFIG:JSON.stringify(repositoryConfig)}:{})}},cancellationOptions:{instanceGetTimeoutMS:60000,portReadyTimeoutMS:30000}});
    phase='request';
    if(artifacts)delivery=startArtifactsDelivery({containerFetch:fetch},artifacts);
    if(broker)pollTimer=setInterval(()=>{
      if(!pendingUpdate)pendingUpdate=sendCheckpoint().catch(()=>{}).finally(()=>{pendingUpdate=null;});
    },1000);
    const standaloneTimeoutMs=task.verification==='intake_plan_v1'?intakeRequestMs:120000;
    const timeoutMs=repositoryConfig?repositoryRequestTimeoutMs(repositoryConfig,task.executionSlice!=null):standaloneTimeoutMs;
    let value;
    if(poll) {
      if(recovery&&grant&&task.executionSlice!=null){
        await recovery.save({runnerKey,grant,deadlineAtMs:Date.now()+timeoutMs,capabilityExpiresAtMs:repositoryConfig.capabilityExpiresAtMs,
          deliveryKey:delivery?.headers[artifactsDeliveryHeader]??null});
      }
      pollEvidence={};
      value=await pollRepositoryExecution(fetch,launchTask,delivery?.headers,timeoutMs,{evidence:pollEvidence});
      phase='response';
    }else {
      const response=await fetch(new Request('http://container/execute',{method:'POST',headers:{'content-type':'application/json',...delivery?.headers},body:JSON.stringify(launchTask),signal:AbortSignal.timeout(timeoutMs)}));
      phase='response';
      if(response.ok)value=await response.json();
      else receipt={state:'blocked',reason:await containerHttpFailure(response)};
    }
    if(value&&broker){
      receipt=value.receipt;
      if(validCredential(value.credential))finalCredential=value.credential;
      if(recovery&&pollEvidence?.exit==='receipt'&&receipt)await recovery.stage(receipt);
    }else if(value)receipt=value.receipt??value;
  } catch(error) {receipt={state:'blocked',reason:`container_${phase}_${category(error)}`};}
  finally {
    if(pollTimer)clearInterval(pollTimer);
    await pendingUpdate;
    if(broker&&!credentialReturned&&!validCredential(finalCredential)){
      if(phase==='startup')finalCredential={auth,sequence:0};
      else {
        // Final credential delivery is independent of the task receipt. The
        // runner can also fence and close a launch that never reached it.
        finalCredential=await readFinalCredential(fetchActive,task.taskId);
      }
    }
    // Once the single-use CLI has finished, commit its immutable final file
    // before repository cleanup or container shutdown can interrupt delivery.
    if(broker&&phase!=='startup'&&!credentialReturned&&validCredential(finalCredential))
      credentialReturned=await confirmCredentialReturn(broker,requestId,grant,finalCredential);
    if(delivery)artifactsRevocation=(await delivery.finish()).kind==='closed'?'confirmed':'pending';
  }
  receipt??={state:'blocked',reason:'container_receipt_missing'};
  if(pollEvidence?.exit)receipt.result={...receipt.result,containerPoll:pollEvidence};
  let confirmedStop=false;
  try {
    const cleanup=await stopContainerAndConfirm(container);
    confirmedStop=true;
    if(receipt.state==='completed'||repositoryConfig||task.notes||task.attachments||task.verification==='intake_plan_v1'){receipt.result??={};receipt.result.containerStopped=true;receipt.result.containerStopForced=cleanup.forced;}
  } catch(error) {
    if(receipt.state==='completed')receipt={...receipt,state:'blocked',reason:`container_shutdown_${category(error)}`};
  }
  if(broker){
    credentialReturned ||= await confirmCredentialReturn(broker,requestId,grant,finalCredential);
    if(receipt.result?.operation==='codex_exec')receipt.result.authSource='credential_broker';
    if(receipt.result||!credentialReturned){
      receipt.result??={};
      receipt.result.credentialCheckin=credentialReturned?'confirmed':'unconfirmed';
      delete receipt.result.credentialRecovery;
      delete receipt.result.launchNotAccepted;
      if(receipt.reason==='container_launch_unknown'&&pollEvidence?.lastPollStatus===404&&
        finalCredential?.launchFenced===true&&finalCredential.sequence===0&&finalCredential.auth===auth&&
        credentialReturned&&confirmedStop&&(!artifacts||artifactsRevocation==='confirmed')){
        receipt.result.launchNotAccepted=true;
      }
      const capabilityExpiresAtMs=repositoryConfig?.capabilityExpiresAtMs;
      if(!credentialReturned&&confirmedStop&&task.executionSlice!=null&&recoverableStoppedPoll(receipt.reason,pollEvidence)&&
        (!artifacts||artifactsRevocation==='confirmed')&&Number.isSafeInteger(grant.expiresAt)&&grant.expiresAt>0&&
        Number.isSafeInteger(capabilityExpiresAtMs)&&capabilityExpiresAtMs>0){
        receipt.result.credentialRecovery={leaseExpiresAtMs:grant.expiresAt,capabilityExpiresAtMs,artifactsGrant:artifacts?'closed':'none'};
      }
    }
    if(receipt.state==='completed'&&!credentialReturned){
      receipt={...receipt,state:'blocked',reason:'credential_return_unconfirmed'};
    }
  }
  if(artifactsRevocation){
    receipt.result??={};
    receipt.result.artifactsCredentialRevocation=artifactsRevocation;
  }
  if(receipt.state==='continuing'&&(receipt.result?.containerStopped!==true||receipt.result?.credentialCheckin!=='confirmed'||artifactsRevocation==='pending')){
    return {...receipt,state:'blocked',reason:'checkpoint_cleanup_unconfirmed'};
  }
  return receipt;
}
