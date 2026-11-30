import {reviewBranchFor} from '../../src/repository-adapters/branch.mjs';
import {cabinitronReviewPurpose} from '../repositories/cabinitron-review.mjs';
import {WorkerEntrypoint} from 'cloudflare:workers';
import {Container} from '@cloudflare/containers';
import {repositoryServiceFetch,repositoryBinding,prepareRepositoryExecution,providerAuthorization,repositoryCapabilities,issueRepositoryCapability} from '../../src/repository-service.mjs';
import {startArtifactsDelivery} from '../cloud/artifacts-delivery.mjs';
import {stopContainerAndConfirm} from '../cloud/container-task.mjs';
export class RepositoryPublisher extends Container {
  defaultPort=8080;
  sleepAfter='6m';
  async run(command){
    if(this.busy)return {ok:false,reason:'publisher_busy'};
    this.busy=true;let result,delivery,phase='authentication';
    try{
      const config=repositoryBinding(this.env,command.claims.binding);
      let artifacts,auth;
      if(config.source.adapter==='artifacts'){
        if(command.claims.repositoryAuthority?.remote!==config.remote){
          this.busy=false;
          return {ok:false,reason:'artifacts_task_authority_changed'};
        }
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
      }else auth=await providerAuthorization(this.env,config,true);
      if(config.machineReview){
        const reviewBranch=await reviewBranchFor(command.claims.logicalTaskId);
        const token=await issueRepositoryCapability(this.env,{...command.claims,purpose:cabinitronReviewPurpose,reviewBranch});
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
  fetch(request){return repositoryServiceFetch(request,this.env);}
  async capabilities(binding){
    const available=repositoryCapabilities(this.env,binding);
    if(available.repositoryAuthority&&!await this.env.ARTIFACTS_BROKER?.allows(available.repositoryAuthority.source.repository))return {configured:false};
    return available;
  }
  executionConfig(binding,task){return prepareRepositoryExecution(this.env,binding,task);}
}
