import {intakeRequestMs} from '../../src/intake-plan.mjs';
import {checkoutCredential,credentialObservationKey,executionCredentialRequests} from './credential-checkout.mjs';
import {safeCredentialObservation} from '../../src/credential-observation.mjs';
import {WorkerEntrypoint} from 'cloudflare:workers';
import {Container} from '@cloudflare/containers';
import {executeOnce, expireRunnerHandle, hasAcceptedRunner, retireStoppedRunner, runnerRecovery, runnerRetirement} from './execution-ledger.mjs';
import {confirmCredentialReturn,executeContainerTask,reconnectContainerTask} from './container-task.mjs';
import {repositorySleepAfter} from '../repositories/deadline.mjs';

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
    try {return await executeContainerTask(this,task,auth,repositoryConfig,{...checkout,testCacheService:this.env.CABINITRON_TEST_CACHE});}
    finally {this.runnerActive=false;}
  }
  async forgetExpiredRunner(payload){
    await this.ctx.blockConcurrencyWhile(()=>expireRunnerHandle(this.ctx.storage,payload));
  }
  async #runTask(task) {
    const broker=this.env.CREDENTIAL_BROKER;
    if (!broker && !task.executionId) return {state:'blocked',reason:'credential_broker_unconfigured'};
    const lock=fn=>this.ctx.blockConcurrencyWhile(fn);
    const recovery=task.repositoryBinding&&task.executionSlice!=null?runnerRecovery(this.ctx.storage,task,lock,
      (expiresAt,payload)=>this.schedule(new Date(Math.ceil(expiresAt/1000)*1000),'forgetExpiredRunner',payload)):null;
    const reconnect=async()=>{
      const h=await lock(async()=>{
        if(!recovery||await runnerRetirement(this.ctx.storage,task.taskId))return null;
        const handle=await recovery.read();
        if(handle)this.runnerActive=true;
        return handle;
      });
      if(!h)return null;
      try{
        const receipt=await reconnectContainerTask(this,task,h,{broker,artifactsBroker:this.env.ARTIFACTS_BROKER,recovery});
        // Keep retrying the existing RPC inside its normal remediation budget.
        if(!receipt&&await recovery.read())throw Error('existing_runner_receipt_pending');
        return receipt;
      }
      finally{this.runnerActive=false;}
    };
    // A replay needs no new repository capability, checkout or launch. In
    // particular the original parent revision may have landed in the meantime.
    if(await hasAcceptedRunner(this.ctx.storage,task)){
      return executeOnce(this.ctx.storage,task,()=>{throw Error('accepted_runner_missing');},lock,reconnect);
    }
    let repositoryConfig;
    if(task.repositoryBinding) {
      try {repositoryConfig=await this.env.REPOSITORY_SERVICE?.executionConfig(task.repositoryBinding,task);}
      catch(error){
        const reason=error?.message;
        if(['artifacts_task_authority_missing','artifacts_task_authority_changed','repository_task_authority_changed','cabinitron_parent_changed','cabinitron_parent_lookup_failed'].includes(reason))return {state:'blocked',reason,result:{containerStopped:true}};
      }
      if(!repositoryConfig)return {state:'blocked',reason:'repository_binding_not_configured'};
    }
    const standaloneSleep=task.verification==='intake_plan_v1'?`${Math.ceil(intakeRequestMs/60000)+1}m`:'3m';
    this.sleepAfter=repositoryConfig?repositorySleepAfter(repositoryConfig,task.executionSlice!=null):standaloneSleep;
    return executeOnce(this.ctx.storage,task,async()=>{
      const artifactsBroker=this.env.ARTIFACTS_BROKER;
      const {requestId,artifactsRequest}=await executionCredentialRequests(task,repositoryConfig);
      if(artifactsRequest&&!artifactsBroker)return {state:'blocked',reason:'artifacts_credential_broker_unconfigured',result:{containerStopped:true}};
      const artifacts=artifactsRequest?{broker:artifactsBroker,request:artifactsRequest}:undefined;
      if(task.executionId)return this.#runContainer(task,'',repositoryConfig,{artifacts});
      const {grant,reason,waitMs,timing}=await checkoutCredential(broker,requestId,this.ctx.storage);
      if(reason)return {state:'blocked',reason,credentialWait:timing,result:{containerStopped:true,credentialWait:{outcome:reason,waitMs}}};
      const receipt = await this.#runContainer(task,grant.auth,repositoryConfig,{broker,grant:{...grant,requestId},artifacts,recovery});
      return {...receipt,credentialWait:timing,result:{...receipt.result,credentialWait:{outcome:'granted',waitMs}}};
    },lock,reconnect);
  }
}
export default class CodexRuntime extends WorkerEntrypoint {
  // This Worker has no public execution endpoint. Only a service binding can
  // invoke the RPC method. A task's UUID selects its own durable container.
  fetch() {return new Response('Not found',{status:404});}
  discoverRepositoryTrackingOptions(input){return this.env.REPOSITORY_SERVICE.discoverRepositoryTrackingOptions(input);}
  readPlanningReferences(urls){return this.env.REPOSITORY_SERVICE.readPlanningReferences(urls);}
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
  inspectRecoveredReview(input){return this.env.REPOSITORY_SERVICE.inspectRecoveredReview(input);}
  observeRecordedGithubReview(binding,input){return this.env.REPOSITORY_SERVICE.observeRecordedGithubReview(binding,input);}
  inspectPlanningGithubReview(binding,input){return this.env.REPOSITORY_SERVICE.inspectPlanningGithubReview(binding,input);}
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
    if (!task || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(task.taskId) || typeof task.instructions!=='string' || !task.instructions.trim() || task.instructions.length>10000 || (task.verification!=null && !['numeric_summary_v1','intake_plan_v1'].includes(task.verification))) return {state:'blocked',reason:'invalid_task'};
    if(task.repositoryBinding && (!/^[a-z][a-z0-9_-]{0,63}$/.test(task.repositoryBinding)||typeof task.logicalTaskId!=='string'||typeof task.review?.title!=='string'||typeof task.review?.description!=='string'||task.review.description.length>60000))return {state:'blocked',reason:'invalid_repository_task'};
    if(task.executionSlice!=null&&(!task.repositoryBinding||task.executionId||task.readOnlyDiagnostic||!Number.isSafeInteger(task.executionSlice)||task.executionSlice<0))return {state:'blocked',reason:'invalid_execution_slice'};
    if(task.executionId && !/^[0-9a-f-]{36}$/.test(task.executionId))return {state:'blocked',reason:'invalid_execution_id'};
    const stub=this.env.CODEX_CONTAINER.getByName(task.taskId);
    return stub.execute(task);
  }
}
