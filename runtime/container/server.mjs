import {isCabinitron} from '../repositories/cabinitron-cache-contract.mjs';
import {createServer} from 'node:http';
import {runRepositoryTask} from '../repositories/run.mjs';
import {runPublisherCommand} from '../repositories/publisher.mjs';
import {createArtifactsInbox} from '../repositories/artifacts-auth.mjs';
import {runCodex} from './execute.mjs';
let auth=process.env.METIS_CREDENTIAL_JSON??'';
delete process.env.METIS_CREDENTIAL_JSON;
const runnerKey=process.env.METIS_RUNNER_KEY;
delete process.env.METIS_RUNNER_KEY;
let repositoryConfig;try {repositoryConfig=JSON.parse(process.env.METIS_REPOSITORY_CONFIG??'null');} catch {}
delete process.env.METIS_REPOSITORY_CONFIG;
let publisherConfig;try{publisherConfig=JSON.parse(process.env.METIS_PUBLISHER_CONFIG??'null');}catch{}
delete process.env.METIS_PUBLISHER_CONFIG;
let used=false;
let artifactsInbox;
let checkpoint;
let finalCredential;
let sequence=0;
const observeCredential=(raw,final)=>{
  if(raw!==null&&raw!==(checkpoint?.auth??auth))checkpoint={sequence:++sequence,auth:raw};
  if(final)finalCredential=raw===null?null:{sequence,auth:raw};
};
let invokedCodex=false;
let acceptedAttempt;
let asyncAttempt;
let executionResult;
let awaitingReceiptDelivery=false;
let draining=false;
let closing=false;
const execute=(task,auth,options)=>{
  invokedCodex=true;
  return runCodex(task,auth,{...options,onCredentialSnapshot:observeCredential});
};
async function executeTask(task,testCache) {
  let receipt;
  try {
    receipt=task.repositoryBinding?await runRepositoryTask(task,auth,repositoryConfig,{execute,artifactsInbox,testCache}):await execute(task,auth);
  }catch {
    receipt={state:'blocked',reason:'runtime_request_error'};
  }finally {
    artifactsInbox=undefined;
  }
  finalCredential??=!invokedCodex&&auth?{sequence:0,auth}:null;
  auth='';
  return {receipt,credential:finalCredential};
}

// No logs of request bodies, credentials or raw Codex output. Only the private
// Container DO can route to this port; the runtime Worker has no public route.
const server=createServer(async(req,res)=>{
  const send=(body,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));};
  const sendReceipt=value=>{
    res.once('finish',()=>{
      if(!awaitingReceiptDelivery)return;
      awaitingReceiptDelivery=false;
      if(draining)setTimeout(closeServer,5000).unref();
    });
    send(value);
  };
  if(req.url==='/health')return send({ok:true});
  if(['/execute','/execution-result','/credential-update','/credential-return'].includes(req.url)&&
      !publisherConfig&&(!runnerKey||req.headers['x-metis-runner-key']!==runnerKey)){
    return send({error:'not found'},404);
  }
  if(req.method==='GET'&&req.url==='/execution-result'&&!publisherConfig){
    res.setHeader('cache-control','no-store');
    if(!asyncAttempt||req.headers['x-metis-attempt']!==asyncAttempt)return send({state:'not_started'},404);
    return executionResult?sendReceipt(executionResult):send({state:'running'},202);
  }
  if(req.url==='/artifacts-credential'){
    const key=req.headers['x-metis-artifacts-delivery'];
    try {
      let body;
      if(req.method==='POST'){
        let buffer='';
        for await(const chunk of req){buffer+=chunk;if(Buffer.byteLength(buffer)>8192)return send({error:'request too large'},413);}
        body=JSON.parse(buffer);
      }
      const message=artifactsInbox?.message(req.method,key,body);
      res.setHeader('cache-control','no-store');
      if(message)return send(message);
      res.writeHead(204);return res.end();
    }catch{return send({error:'credential_delivery_failed'},400);}
  }
  if(req.method==='GET'&&req.url==='/credential-update'&&!publisherConfig){
    res.setHeader('cache-control','no-store');
    if(finalCredential)return send({...finalCredential,final:true});
    if(checkpoint)return send(checkpoint);
    res.writeHead(204);return res.end();
  }
  if(req.method==='POST'&&req.url==='/credential-return'&&!publisherConfig){
    res.setHeader('cache-control','no-store');
    const attempt=req.headers['x-metis-attempt'];
    if(!attempt||(acceptedAttempt&&acceptedAttempt!==attempt))return send({error:'not found'},404);
    if(!used){
      // Fence an unaccepted launch before certifying the original cache.
      used=true;
      acceptedAttempt=attempt;
      finalCredential=auth?{sequence:0,auth,launchFenced:true}:null;
      auth='';
    }
    if(finalCredential)return send(finalCredential);
    res.writeHead(204);return res.end();
  }
  if(req.method!=='POST'||req.url!==(publisherConfig?'/publish':'/execute'))return send({error:'not found'},404);
  if(used)return send({state:'blocked',reason:'container_already_used'},409);
  let buffer='';
  const acceptsCache=!publisherConfig&&isCabinitron(repositoryConfig?.source);
  const taskLimit=1048576;
  try {
    for await (const chunk of req){buffer+=chunk;if(Buffer.byteLength(buffer)>taskLimit+(acceptsCache?768*1024:0))return send({error:'request too large'},413);}
    const {cabinitronTestCache,...task}=JSON.parse(buffer);
    if(acceptsCache&&Buffer.byteLength(JSON.stringify(task))>taskLimit)
      return send({error:'request too large'},413);
    const testCache=acceptsCache?cabinitronTestCache:undefined;
    if(used)return send({state:'blocked',reason:'container_already_used'},409);
    const config=publisherConfig??repositoryConfig;
    const delivery=req.headers['x-metis-artifacts-delivery'];
    if(config?.artifactsCredential&&(publisherConfig||task.repositoryOperation!=='observe')){
      if(typeof delivery!=='string')return send({state:'blocked',reason:'artifacts_credential_delivery_missing'},403);
      artifactsInbox=createArtifactsInbox(delivery,{remote:config.remote,scope:publisherConfig?'write':'read'});
    }
    if(publisherConfig){used=true;return send(await runPublisherCommand(task,publisherConfig,{artifactsInbox}));}
    if(typeof task.taskId!=='string'||typeof task.instructions!=='string'||!task.instructions.trim()||task.instructions.length>10000)return send({error:'invalid task'},400);
    used=true;
    acceptedAttempt=task.taskId;
    awaitingReceiptDelivery=true;
    res.setHeader('cache-control','no-store');
    if(task.repositoryBinding&&req.headers['x-metis-execution-mode']==='poll') {
      asyncAttempt=task.taskId;
      void executeTask(task,testCache).then(result=>{executionResult=result;});
      return send({state:'running'},202);
    }
    sendReceipt(await executeTask(task,testCache));
  }catch {send({state:'blocked',reason:'runtime_request_error'},500);}
  finally{if(!asyncAttempt)artifactsInbox=undefined;}
});
// Explicit handlers are required when Node is the container's PID 1.
function closeServer(){
  if(closing)return;
  closing=true;
  auth='';
  server.close(()=>process.exit(0));
  server.closeAllConnections();
  setTimeout(()=>process.exit(1),2000).unref();
}
const shutdown=()=>{
  if(!awaitingReceiptDelivery)return closeServer();
  if(draining)return;
  draining=true;
  // A rollout can signal PID 1 before the supervisor has the final cache.
  // Keep the accepted task and its private receipt endpoints alive during
  // Cloudflare's 15-minute drain window. The single-use launch stays fenced.
  setTimeout(closeServer,14*60_000).unref();
};
process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
server.listen(Number(process.env.PORT??8080),'0.0.0.0',()=>{
  // IPC is present only in the subprocess lifecycle test; production logs stay empty.
  process.send?.({port:server.address().port});
});
