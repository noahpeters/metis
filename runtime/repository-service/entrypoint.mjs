import {planningReferencesForService} from '../../src/planning-references.mjs';
import {bindingPattern} from '../../src/repository-registration.mjs';
import {reviewBranchFor} from '../../src/repository-adapters/branch.mjs';
import {cabinitronReviewPurpose} from '../repositories/cabinitron-review.mjs';
import {WorkerEntrypoint} from 'cloudflare:workers';
import {Container} from '@cloudflare/containers';
import {inspectRecoveredReview} from '../../src/recovered-cabinitron-review.mjs';
import {inspectPlanningGithubReview,observeRecordedGithubReview,repositoryReworkStatus,repositoryServiceFetch,repositoryBinding,prepareRepositoryExecution,providerAuthorization,providerObservationAuthorization,repositoryCapabilities,issueRepositoryCapability,repositoryCatalog,validateRepositoryRegistration,discoverRepositoryTrackingOptions,repositoryRegistrationEnv,matchesAuthority} from '../../src/repository-service.mjs';
import {startArtifactsDelivery} from '../cloud/artifacts-delivery.mjs';
import {stopContainerAndConfirm} from '../cloud/container-task.mjs';
export class RepositoryPublisher extends Container {
  defaultPort=8080;
  sleepAfter='6m';
  async run(command){
    if(this.busy)return {ok:false,reason:'publisher_busy'};
    this.busy=true;let result,delivery,phase='authentication';
    try{
      const env=await repositoryRegistrationEnv(this.env,command.claims.binding);
      const config=repositoryBinding(env,command.claims.binding);
      if((config.requiresAuthority||config.source.adapter==='artifacts'||command.claims.repositoryAuthority)&&!matchesAuthority(command.claims.repositoryAuthority,config)){
        this.busy=false;
        return {ok:false,reason:config.source.adapter==='artifacts'?'artifacts_task_authority_changed':'repository_task_authority_changed'};
      }
      let artifacts,auth;
      if(config.source.adapter==='artifacts'){
        if(!this.env.ARTIFACTS_BROKER){
          this.busy=false;
          return {ok:false,reason:'artifacts_publisher_broker_unconfigured'};
        }
        // Drop any legacy long-lived Git header instead of passing it into the
        // container. The native review session remains separate from Git.
        delete config.authorization;
        delete config.readAuthorization;
        config.artifactsCredential=true;
        artifacts={broker:this.env.ARTIFACTS_BROKER,request:{
          taskId:crypto.randomUUID(),repository:config.source.repository,deadline:Date.now()+420_000,
        }};
      }else auth=['observe','reconcile'].includes(command.operation)
        ?await providerObservationAuthorization(env,config,fetch)
        :await providerAuthorization(this.env,config,true);
      if(config.machineReview){
        const reviewBranch=await reviewBranchFor(command.claims.logicalTaskId);
        const token=await issueRepositoryCapability(env,{...command.claims,purpose:cabinitronReviewPurpose,reviewBranch});
        config.reviewTransport={origin:this.env.REPOSITORY_PUBLIC_ORIGIN+'/v1/repositories/'+config.binding+'/native-review',token};
        delete config.session;
      }
      phase='startup';
      await this.startAndWaitForPorts({ports:8080,startOptions:{envVars:{METIS_PUBLISHER_CONFIG:JSON.stringify({...config,...auth})}},cancellationOptions:{instanceGetTimeoutMS:60000,portReadyTimeoutMS:30000}});
      phase='request';
      if(artifacts)delivery=startArtifactsDelivery(this,artifacts);
      const response=await this.containerFetch(new Request('http://container/publish',{method:'POST',headers:{'content-type':'application/json',...delivery?.headers},body:JSON.stringify(command),signal:AbortSignal.timeout(240000)}));phase='response';result=response.ok?await response.json():{ok:false,reason:'publisher_http_failure'};
    }catch{result={ok:false,reason:'publisher_'+phase+'_unavailable'};}
    if(delivery)await delivery.finish();
    try{await stopContainerAndConfirm(this);}catch{result={ok:false,reason:'publisher_shutdown_unconfirmed'};}
    this.busy=false;return result;
  }
}
export default class RepositoryService extends WorkerEntrypoint {
  readPlanningReferences(urls){return planningReferencesForService(this.env,urls);}
  async fetch(request){
    const binding=new URL(request.url).pathname.split('/')[3];
    if(!bindingPattern.test(binding??''))return repositoryServiceFetch(request,this.env);
    try{return await repositoryServiceFetch(request,await repositoryRegistrationEnv(this.env,binding));}
    catch{return new Response(null,{status:503});}
  }
  inspectRecoveredReview(input){return inspectRecoveredReview(this.env.CABINITRON_REVIEWS,input);}
  async observeRecordedGithubReview(binding,input){return observeRecordedGithubReview(await repositoryRegistrationEnv(this.env,binding),binding,input);}
  async inspectPlanningGithubReview(binding,input){return inspectPlanningGithubReview(await repositoryRegistrationEnv(this.env,binding),binding,input);}
  async reworkStatus(binding,input){return repositoryReworkStatus(await repositoryRegistrationEnv(this.env,binding),binding,input);}
  async capabilities(binding){
    const available=repositoryCapabilities(await repositoryRegistrationEnv(this.env,binding),binding);
    if(available.repositoryAuthority?.source.adapter==='artifacts'&&!await this.env.ARTIFACTS_BROKER?.allows(available.repositoryAuthority.source.repository))return {configured:false};
    return available;
  }
  discoverRepositoryTrackingOptions(input){return discoverRepositoryTrackingOptions(this.env,input);}
  repositoryCatalog(){return repositoryCatalog(this.env);}
  validateRepositoryRegistration(settings){return validateRepositoryRegistration(this.env,settings);}
  async executionConfig(binding,task){return prepareRepositoryExecution(await repositoryRegistrationEnv(this.env,binding),binding,task);}
}
