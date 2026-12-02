import {startArtifactsDelivery} from './artifacts-delivery.mjs';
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
  wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)),now=Date.now,
}={}) {
  const deadline=now()+timeoutMs;
  const blocked=reason=>({receipt:{state:'blocked',reason}});
  const request=(path,init)=>fetch(new Request('http://container'+path,{
    ...init,signal:AbortSignal.timeout(8000),
  }));
  let launchFailure;
  try {
    const reply=await request('/execute',{method:'POST',headers:{
      'content-type':'application/json','x-metis-execution-mode':'poll',...headers,
    },body:JSON.stringify(task)});
    if(reply.status===200)return await reply.json();
    if(reply.status===202)await reply.body?.cancel().catch(()=>{});
    else if(reply.status<500)return blocked(await containerHttpFailure(reply));
    else launchFailure=await containerHttpFailure(reply);
  }catch(error) {
    if(error?.message==='container_process_exited')return blocked('container_process_exited');
    launchFailure='container_launch_'+category(error);
  }
  let failures=0,reason='container_result_transport';
  while(now()<deadline) {
    try {
      const reply=await request('/execution-result',{headers:{'x-metis-attempt':task.taskId}});
      if(reply.status===200)return await reply.json();
      await reply.body?.cancel().catch(()=>{});
      if(reply.status===202)failures=0;
      else {
        reason=reply.status===404?(launchFailure??'container_result_missing'):'container_result_http_'+reply.status;
        failures++;
      }
    }catch(error) {
      if(error?.message==='container_process_exited')return blocked('container_process_exited');
      reason='container_result_'+category(error);
      failures++;
    }
    if(failures>=4)return blocked(reason);
    await wait(2000);
  }
  return blocked('container_result_timeout');
}

export async function executeContainerTask(container,task,auth,repositoryConfig,{broker,grant,artifacts}={}) {
  let phase='startup';let receipt;let finalCredential;let lastSequence=0;
  let pollTimer,pendingUpdate,delivery,artifactsRevocation;
  const poll=repositoryConfig&&typeof container.fetchRunning==='function';
  const fetch=request=>poll?container.fetchRunning(request):container.containerFetch(request);
  const sendCheckpoint=async()=>{
    const reply=await fetch(new Request('http://container/credential-update',{signal:AbortSignal.timeout(5000)}));
    if(reply.status!==200)return;
    const update=await reply.json();
    if(!Number.isSafeInteger(update.sequence)||update.sequence<=lastSequence||typeof update.auth!=='string')return;
    if(await broker.checkpoint(task.taskId,grant.slot,grant.leaseId,update.sequence,update.auth))lastSequence=update.sequence;
  };
  try {
    // Instance acquisition has a separate SDK default of only eight seconds.
    // Give cold placement time to finish before the port-readiness window.
    await container.startAndWaitForPorts({ports:8080,startOptions:{envVars:{METIS_CREDENTIAL_JSON:auth,...(repositoryConfig?{METIS_REPOSITORY_CONFIG:JSON.stringify(repositoryConfig)}:{})}},cancellationOptions:{instanceGetTimeoutMS:60000,portReadyTimeoutMS:30000}});
    phase='request';
    if(artifacts)delivery=startArtifactsDelivery({containerFetch:fetch},artifacts);
    if(broker)pollTimer=setInterval(()=>{
      if(!pendingUpdate)pendingUpdate=sendCheckpoint().catch(()=>{}).finally(()=>{pendingUpdate=null;});
    },1000);
    const timeoutMs=repositoryConfig?repositoryRequestTimeoutMs(repositoryConfig,task.executionSlice!=null):120000;
    let value;
    if(poll) {
      value=await pollRepositoryExecution(fetch,task,delivery?.headers,timeoutMs);
      phase='response';
    }else {
      const response=await fetch(new Request('http://container/execute',{method:'POST',headers:{'content-type':'application/json',...delivery?.headers},body:JSON.stringify(task),signal:AbortSignal.timeout(timeoutMs)}));
      phase='response';
      if(response.ok)value=await response.json();
      else receipt={state:'blocked',reason:await containerHttpFailure(response)};
    }
    if(value&&broker){
      receipt=value.receipt;
      finalCredential=value.credential;
    }else if(value)receipt=value.receipt??value;
  } catch(error) {receipt={state:'blocked',reason:`container_${phase}_${category(error)}`};}
  finally {
    if(pollTimer)clearInterval(pollTimer);
    await pendingUpdate;
    if(delivery)artifactsRevocation=(await delivery.finish()).kind==='closed'?'confirmed':'pending';
  }
  receipt??={state:'blocked',reason:'container_receipt_missing'};
  try {
    const cleanup=await stopContainerAndConfirm(container);
    if(receipt.state==='completed'||repositoryConfig){receipt.result??={};receipt.result.containerStopped=true;receipt.result.containerStopForced=cleanup.forced;}
    if(broker){
      let saved=false;
      if(phase==='startup'){
        try {saved=await broker.checkin(task.taskId,grant.slot,grant.leaseId,auth,0);}catch{}
      }else if(typeof finalCredential?.auth==='string'&&Number.isSafeInteger(finalCredential.sequence)){
        try {saved=await broker.checkin(task.taskId,grant.slot,grant.leaseId,finalCredential.auth,finalCredential.sequence);}catch{}
      }
      if(receipt.result?.operation==='codex_exec')receipt.result.authSource='credential_broker';
      if(receipt.result||!saved){receipt.result??={};receipt.result.credentialCheckin=saved?'confirmed':'unconfirmed';}
    }
  } catch(error) {
    if(receipt?.state==='completed')receipt={state:'blocked',reason:`container_shutdown_${category(error)}`};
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
