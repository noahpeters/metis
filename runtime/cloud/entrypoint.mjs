import {checkoutCredential,credentialObservationKey} from './credential-checkout.mjs';
import {safeCredentialObservation} from '../../src/credential-observation.mjs';
import {WorkerEntrypoint} from 'cloudflare:workers';
import {Container} from '@cloudflare/containers';
import {executeOnce, retireStoppedRunner, runnerRetirement} from './execution-ledger.mjs';
import {confirmCredentialReturn,executeContainerTask} from './container-task.mjs';
import {repositoryRequestTimeoutMs,repositorySleepAfter} from '../repositories/deadline.mjs';

async function credentialRequestId(task) {
  if(!task.executionSlice)return task.taskId;
  const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(
    JSON.stringify(['metis-credential-lease',task.taskId,task.executionSlice]),
  )));
  hash[6]=(hash[6]&15)|128;
  hash[8]=(hash[8]&63)|128;
  const id=Array.from(hash.subarray(0,16),byte=>byte.toString(16).padStart(2,'0')).join('');
  return [id.slice(0,8),id.slice(8,12),id.slice(12,16),id.slice(16,20),id.slice(20)].join('-');
}

export class CodexContainer extends Container {
  defaultPort=8080;
  sleepAfter='3m';
  // One trusted task per container identity. No app/Cloudflare/GitHub secrets.
  async execute(task) {
    const identity=JSON.stringify(task);
    if (this.inFlight) return this.inFlightIdentity===identity ? this.inFlight : {state:'blocked',reason:'task_identity_conflict'};
    this.inFlightIdentity=identity;
    this.inFlight=this.#runTask(task).finally(()=>{this.inFlight=null;this.inFlightIdentity=null;});
    return this.inFlight;
  }
  async credentialObservation() {
    return safeCredentialObservation(await this.ctx.storage.get(credentialObservationKey));
  }
  async reconcileStoppedRunner(id,reason) {
    return this.ctx.blockConcurrencyWhile(()=>retireStoppedRunner(this.ctx.storage,id,reason,
      ()=>!this.runnerActive&&this.ctx.container?.running===false));
  }
  fetchRunning(request) {
    const runner=this.ctx.container;
    if(runner?.running!==true)throw new Error('container_process_exited');
    return runner.getTcpPort(this.defaultPort).fetch(request);
  }
  async #runContainer(task,auth,repositoryConfig,checkout) {
    const reserved=await this.ctx.blockConcurrencyWhile(async()=>{
      if(await runnerRetirement(this.ctx.storage,task.taskId))return false;
      this.runnerActive=true;
      return true;
    });
    if(!reserved) {
      // A delayed checkout may finish after the old attempt was retired.
      // Return its unchanged authorization without starting a container.
      if(checkout?.grant) {
        const {broker,grant}=checkout;
        await confirmCredentialReturn(broker,grant.requestId,grant,{auth,sequence:0});
      }
      return {state:'blocked',reason:'execution_retired'};
    }
    try {return await executeContainerTask(this,task,auth,repositoryConfig,checkout);}
    finally {this.runnerActive=false;}
  }
  async #runTask(task) {
    const broker=this.env.CREDENTIAL_BROKER;
    if (!broker && !task.executionId) return {state:'blocked',reason:'credential_broker_unconfigured'};
    let repositoryConfig;
    if(task.repositoryBinding) {
      try {repositoryConfig=await this.env.REPOSITORY_SERVICE?.executionConfig(task.repositoryBinding,task);}
      catch(error){
        const reason=error?.message;
        if(['artifacts_task_authority_missing','artifacts_task_authority_changed','repository_task_authority_changed'].includes(reason))return {state:'blocked',reason,result:{containerStopped:true}};
      }
      if(!repositoryConfig)return {state:'blocked',reason:'repository_binding_not_configured'};
    }
    this.sleepAfter=repositoryConfig?repositorySleepAfter(repositoryConfig,task.executionSlice!=null):'3m';
    return executeOnce(this.ctx.storage,task,async()=>{
      const artifactsBroker=this.env.ARTIFACTS_BROKER;
      const needsArtifacts=repositoryConfig?.artifactsCredential&&task.repositoryOperation!=='observe';
      if(needsArtifacts&&!artifactsBroker)return {state:'blocked',reason:'artifacts_credential_broker_unconfigured',result:{containerStopped:true}};
      const artifacts=needsArtifacts?{
        broker:artifactsBroker,
        request:{taskId:task.taskId,repository:repositoryConfig.source.repository,
          deadline:Date.now()+repositoryRequestTimeoutMs(repositoryConfig,task.executionSlice!=null)+180_000},
      }:undefined;
      if(task.executionId)return this.#runContainer(task,'',repositoryConfig,{artifacts});
      const requestId=await credentialRequestId(task);
      const {grant,reason,waitMs,timing}=await checkoutCredential(broker,requestId,this.ctx.storage);
      if(reason)return {state:'blocked',reason,credentialWait:timing,result:{containerStopped:true,credentialWait:{outcome:reason,waitMs}}};
      const receipt = await this.#runContainer(task,grant.auth,repositoryConfig,{broker,grant:{...grant,requestId},artifacts});
      return {...receipt,credentialWait:timing,result:{...receipt.result,credentialWait:{outcome:'granted',waitMs}}};
    },fn=>this.ctx.blockConcurrencyWhile(fn));
  }
}
export default class CodexRuntime extends WorkerEntrypoint {
  // This Worker has no public execution endpoint. Only a service binding can
  // invoke the RPC method. A task's UUID selects its own durable container.
  fetch() {return new Response('Not found',{status:404});}
  discoverRepositoryTrackingOptions(input){return this.env.REPOSITORY_SERVICE.discoverRepositoryTrackingOptions(input);}
  repositoryCatalog(){return this.env.REPOSITORY_SERVICE.repositoryCatalog();}
  latestAvailableCredentialAt(){return this.env.CREDENTIAL_BROKER.latestAvailableCredentialAt();}
  validateRepositoryRegistration(settings){return this.env.REPOSITORY_SERVICE.validateRepositoryRegistration(settings);}
  async credentialObservation(id) {
    if(typeof id!=='string'||!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))return null;
    return this.env.CODEX_CONTAINER.getByName(id).credentialObservation();
  }
  async reconcileStoppedRunner(id,reason) {
    if(typeof id!=='string'||!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))return false;
    return this.env.CODEX_CONTAINER.getByName(id).reconcileStoppedRunner(id,reason);
  }
  observeRecordedGithubReview(binding,input){return this.env.REPOSITORY_SERVICE.observeRecordedGithubReview(binding,input);}
  repositoryReworkStatus(binding,input){return this.env.REPOSITORY_SERVICE.reworkStatus(binding,input);}
  async repositoryCapabilities(binding) {
    try{
      const available=await this.env.REPOSITORY_SERVICE?.capabilities(binding);
      if(!available?.configured)return {configured:false};
      if(available.repositoryAuthority?.source.adapter==='artifacts'&&!await this.env.ARTIFACTS_BROKER?.allows(available.repositoryAuthority.source.repository))return {configured:false};
      return available;
    }catch{return {configured:false};}
  }
  async execute(task) {
    if (!task || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(task.taskId) || typeof task.instructions!=='string' || !task.instructions.trim() || task.instructions.length>10000 || (task.verification!=null && task.verification!=='numeric_summary_v1')) return {state:'blocked',reason:'invalid_task'};
    if(task.repositoryBinding && (!/^[a-z][a-z0-9_-]{0,63}$/.test(task.repositoryBinding)||typeof task.logicalTaskId!=='string'||typeof task.review?.title!=='string'||typeof task.review?.description!=='string'||task.review.description.length>60000))return {state:'blocked',reason:'invalid_repository_task'};
    if(task.executionSlice!=null&&(!task.repositoryBinding||task.executionId||task.readOnlyDiagnostic||!Number.isSafeInteger(task.executionSlice)||task.executionSlice<0))return {state:'blocked',reason:'invalid_execution_slice'};
    if(task.executionId && !/^[0-9a-f-]{36}$/.test(task.executionId))return {state:'blocked',reason:'invalid_execution_id'};
    const stub=this.env.CODEX_CONTAINER.getByName(task.taskId);
    return stub.execute(task);
  }
}
