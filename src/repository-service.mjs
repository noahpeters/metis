import {JsonApi} from '../runtime/repositories/http.mjs';
import {verifiedConflictResolution} from '../runtime/repositories/conflict-resolution.mjs';
import {observeGithubReview} from '../runtime/repositories/github-observation.mjs';
import {githubHeaders, repositoryInstallation, githubTrackingOptions, discoveryPermissions, missingPublishingPermissions, writePermissions, githubAppCredentials, publicGithubTrackingOptions} from './github-installation.mjs';
import {bindingPattern,loadRegistration,listRegistrations,parseRegistration,parseRepositoryDiscovery} from './repository-registration.mjs';
import {cabinitronRepository,cabinitronReviewOrigin,cabinitronReviewPurpose,cabinitronReviewRequest,checkedParentReview} from '../runtime/repositories/cabinitron-review.mjs';
import {createGithubAppJwt} from './github.mjs';
import {repositoryLeaseSeconds,repositoryCapabilitySeconds,repositoryExecutionTimeoutMs} from '../runtime/repositories/deadline.mjs';
import {checkpointSelectionSQL} from './execution-recovery.mjs';
const uuid=/^[a-f0-9-]{36}$/;
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json','cache-control':'no-store'}});
function requireValue(condition){if(!condition)throw Error('repository_service_rejected');}
export function matchesAuthority(pin,config){
  return pin?.remote===config.remote&&pin.source?.adapter===config.source.adapter&&
    pin.source?.repository===config.source.repository&&pin.source?.ref===config.source.ref;
}
function requireAuthority(pin,config){
  if((config.source.adapter==='artifacts'||config.requiresAuthority||pin)&&!matchesAuthority(pin,config)){
    if(config.source.adapter==='artifacts')throw Error(pin?'artifacts_task_authority_changed':'artifacts_task_authority_missing');
    throw Error('repository_task_authority_changed');
  }
}
function base64(bytes){return btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');}
function decode(text){return Uint8Array.from(atob(text.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));}
async function key(secret){requireValue(typeof secret==='string'&&secret.length>=32);return crypto.subtle.importKey('raw',new TextEncoder().encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);}
export async function issueRepositoryCapability(env,claims,now=Math.floor(Date.now()/1000)){
  const config=repositoryBinding(env,claims.binding);
  requireAuthority(claims.repositoryAuthority,config);
  const body=base64(new TextEncoder().encode(JSON.stringify({...claims,readOnlyDiagnostic:config.readOnlyDiagnostic===true,expires:now+repositoryCapabilitySeconds(config)}))),signature=await crypto.subtle.sign('HMAC',await key(env.REPOSITORY_CAPABILITY_KEY),new TextEncoder().encode(body));return body+'.'+base64(new Uint8Array(signature));
}
export async function verifyRepositoryCapability(env,token,now=Math.floor(Date.now()/1000)){
  const parts=String(token).split('.');requireValue(parts.length===2&&await crypto.subtle.verify('HMAC',await key(env.REPOSITORY_CAPABILITY_KEY),decode(parts[1]),new TextEncoder().encode(parts[0])));
  const claims=JSON.parse(new TextDecoder().decode(decode(parts[0]))),config=repositoryBinding(env,claims.binding);requireAuthority(claims.repositoryAuthority,config);requireValue((claims.readOnlyDiagnostic===true)===(config.readOnlyDiagnostic===true)&&Number.isInteger(claims.expires)&&claims.expires>now&&claims.expires<=now+repositoryCapabilitySeconds(config)&&/^[a-z][a-z0-9_-]{0,63}$/.test(claims.binding)&&uuid.test(claims.taskId)&&uuid.test(claims.logicalTaskId)&&uuid.test(claims.executionId));return claims;
}
function protectedBindings(env){return JSON.parse(env.REPOSITORY_PROVIDERS_JSON??'{}');}
function sharedRepositoryStore(bindings){
  const stores=new Map(Object.values(bindings).flatMap(row=>row?.store?.origin&&row.store.token?
    [[JSON.stringify([row.store.origin,row.store.token]),row.store]]:[]));
  requireValue(stores.size===1);
  return stores.values().next().value;
}
const githubAppFor=(env,config)=>config.discoverInstallation
  ? !!githubAppCredentials(env,config.source.repository)
  : !!(githubAppCredentials(env)&&env.GITHUB_APP_INSTALLATION_ID);

export async function repositoryRegistrationEnv(env,binding){
  const registration=await loadRegistration(env.DB,binding);
  return registration?{...env,repositoryRegistration:registration}:env;
}
export function repositoryBinding(env,binding){
  const bindings=protectedBindings(env);
  let config=Object.hasOwn(bindings,binding)?bindings[binding]:undefined;
  if(binding==='cabinitron'&&env.CABINITRON_ARTIFACTS_REMOTE&&env.CABINITRON_REVIEWS?.fetch){
    // The existing enrollments identify the shared private D1 bridge. Refuse
    // to inherit a bridge if the enrollments disagree about its destination.
    config={...config,source:{adapter:'artifacts',repository:cabinitronRepository,ref:'main'},
      remote:env.CABINITRON_ARTIFACTS_REMOTE,origin:cabinitronReviewOrigin,store:sharedRepositoryStore(bindings),
      machineReview:true,readOnlyDiagnostic:false};
  }
  const settings=env.repositoryRegistration;
  if(settings?.binding===binding){
    const previousRef=config?.source?.ref;
    if(settings.credentialBinding==='github-app'){
      requireValue(binding!=='cabinitron'&&!config&&githubAppCredentials(env,settings.repository));
      config={source:{adapter:'github',repository:settings.repository,ref:settings.ref},
        remote:'https://github.com/'+settings.repository+'.git',store:sharedRepositoryStore(bindings),discoverInstallation:true};
    }else{
      const credentialAlias=settings.credentialBinding.slice(10);
      if(credentialAlias!==binding){
        requireValue(!config);
        config=repositoryBinding({...env,repositoryRegistration:undefined},credentialAlias);
      }
      requireValue(config?.source?.repository===settings.repository);
      requireValue(config.source.adapter==='github'||config.source.ref===settings.ref);
      config={...config,source:{...config.source,ref:settings.ref}};
    }
    config={...config,managed:true,requiresAuthority:previousRef!==settings.ref,executionTimeoutMs:settings.executionTimeoutMs,
      requiredChecks:settings.requiredChecks,requiredDeploymentWorkflows:settings.requiredDeploymentWorkflows};
  }
  requireValue(config);const url=new URL(config.remote);
  requireValue(['github','artifacts'].includes(config.source?.adapter)&&url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash&&config.store?.origin&&config.store?.token);
  if(config.source.adapter==='github')requireValue(url.origin==='https://github.com'&&url.pathname==='/'+config.source.repository+'.git');
  else requireValue(/^[a-f0-9]{32}\.artifacts\.cloudflare\.net$/.test(url.hostname)&&url.href==='https://'+url.hostname+'/git/'+config.source.repository+'.git');
  requireValue(config.source.ref&&config.source.ref!=='HEAD');return {...config,binding};
}
async function priorCheckpointAttempt(db,task) {
  // Do not replay work from before a completion or a confirmed checkpoint
  // conflict. The next retry starts clean and can save a new checkpoint.
  const row=await db.prepare(`SELECT (${checkpointSelectionSQL()}) AS id FROM native_task_attempts current WHERE current.id=? AND current.task_id=?`).bind(task.taskId,task.logicalTaskId).first();
  return row?.id??null;
}
export async function prepareRepositoryExecution(env,binding,task){
  const config=repositoryBinding(env,binding);requireValue(uuid.test(task.taskId)&&uuid.test(task.logicalTaskId)&&uuid.test(task.executionId??task.taskId));
  requireAuthority(task.repositoryAuthority,config);
  // Queue task payloads never carry this private diagnostic marker. Recheck at
  // execution time as well as admission, including after binding reconfiguration.
  requireValue(config.readOnlyDiagnostic!==true||task.readOnlyDiagnostic===true);
  const origin=new URL(env.REPOSITORY_PUBLIC_ORIGIN);requireValue(origin.protocol==='https:'&&origin.origin===env.REPOSITORY_PUBLIC_ORIGIN);
  const checkpointAttemptId=task.executionSlice===0&&!task.executionId&&!task.reworkReason&&!config.readOnlyDiagnostic
    ?await priorCheckpointAttempt(env.DB,task):null;
  const executionSlice=!task.executionId&&!config.readOnlyDiagnostic&&Number.isSafeInteger(task.executionSlice)&&task.executionSlice>=0?task.executionSlice:null;
  const issuedAt=Math.floor(Date.now()/1000);
  const capabilityExpiresAtMs=(issuedAt+repositoryCapabilitySeconds(config))*1000;
  const token=await issueRepositoryCapability(env,{binding,taskId:task.taskId,logicalTaskId:task.logicalTaskId,executionId:task.executionId??task.taskId,source:config.source,repositoryAuthority:task.repositoryAuthority,...(executionSlice!==null&&{executionSlice}),...(task.repositoryOperation==='reconcile'?{reviewNumber:task.reviewNumber}:{}),...(checkpointAttemptId?{checkpointAttemptId}:{})},issuedAt);const prefix=origin.origin+'/v1/repositories/'+binding;
  const parentReview=task.repositoryAuthority?.parentReview;
  if(parentReview){
    requireValue(binding==='cabinitron'&&config.machineReview&&config.source.repository===cabinitronRepository);
    if(!task.repositoryOperation)await checkedParentReview(env.CABINITRON_REVIEWS,parentReview);
  }
  const artifacts=config.source.adapter==='artifacts';
  const localBaseline=config.readOnlyDiagnostic!==true&&(
    (binding==='ftops'&&!artifacts&&config.source.repository==='noahpeters/ftops')||
    (binding==='cabinitron'&&artifacts&&config.source.repository===cabinitronRepository));
  return {source:config.source,...(parentReview&&{parentReview}),capabilityExpiresAtMs,...(localBaseline?{localBaseline:true}:{}),...(checkpointAttemptId?{checkpointAttemptId}:{}),...(config.readOnlyDiagnostic===true?{}:{packageRegistry:'npm'}),remote:artifacts?config.remote:prefix+'/git',...(artifacts?{artifactsCredential:true}:{authorization:'Bearer '+token}),broker:{origin:prefix+'/commands',token},store:{origin:prefix+'/store',token},reviewOrigin:config.origin,executionTimeoutMs:config.executionTimeoutMs,readOnlyDiagnostic:config.readOnlyDiagnostic===true,setupCommands:config.setupCommands,capture:config.capture,captureCommandOutput:config.captureCommandOutput===true,taskUiOrigin:config.taskUiOrigin};
}
export function repositoryCapabilities(env,binding){
  try{const c=repositoryBinding(env,binding);const app=githubAppFor(env,c);const read=c.source.adapter==='github'?(app||c.readToken):true;const write=c.source.adapter==='github'?(app||c.token):(c.session||c.machineReview===true);return {configured:c.readOnlyDiagnostic!==true&&!!(read&&write&&env.REPOSITORY_CAPABILITY_KEY&&env.REPOSITORY_PUBLIC_ORIGIN),canRework:c.source.adapter==='github',hasCapture:!!c.capture,hasMedia:!!(c.media||c.artifactsMedia||c.allowPublicMediaBranch),...(c.source.adapter==='artifacts'||c.managed?{repositoryAuthority:{source:c.source,remote:c.remote}}:{})};}catch{return {configured:false};}
}
function protectedEntries(env){
  const aliases=new Set(Object.keys(protectedBindings(env)).filter(alias=>bindingPattern.test(alias)));
  if(env.CABINITRON_ARTIFACTS_REMOTE)aliases.add('cabinitron');
  return [...aliases].flatMap(binding=>{
    try{
      const config=repositoryBinding(env,binding);
      return [{binding,repository:config.source.repository,adapter:config.source.adapter,ref:config.source.ref,
        credentialBinding:'protected:'+binding,configured:repositoryCapabilities(env,binding).configured,
        version:0,executionTimeoutMs:repositoryExecutionTimeoutMs(config),
        requiredChecks:config.requiredChecks??[],requiredDeploymentWorkflows:config.requiredDeploymentWorkflows??[]}];
    }catch{return [];}
  });
}
export async function repositoryCatalog(env){
  const base=protectedEntries(env);
  const entries=new Map(base.map(row=>[row.binding,row]));
  for(const settings of await listRegistrations(env.DB)){
    let config;
    try{config=repositoryBinding({...env,repositoryRegistration:settings},settings.binding);}catch{}
    entries.set(settings.binding,{...settings,adapter:config?.source.adapter??(settings.credentialBinding==='github-app'?'github':base.find(row=>row.credentialBinding===settings.credentialBinding)?.adapter),
      configured:repositoryCapabilities({...env,repositoryRegistration:settings},settings.binding).configured});
  }
  const credentials=base.map(({credentialBinding,repository,adapter,ref})=>({id:credentialBinding,repository,adapter,ref}));
  if(githubAppCredentials(env)||env.GITHUB_APPS_BY_OWNER_JSON)credentials.unshift({id:'github-app',adapter:'github'});
  return {repositories:[...entries.values()].sort((a,b)=>a.binding.localeCompare(b.binding)),credentials};
}
export async function validateRepositoryRegistration(env,input,fetchImpl=fetch){
  const settings=parseRegistration(input);
  if(!settings)return {ok:false,message:'Invalid repository settings.'};
  let config;
  try{config=repositoryBinding({...env,repositoryRegistration:settings},settings.binding);}
  catch{return {ok:false,message:'Check that the credential is enrolled for this repository, the alias is available, and the repository store is configured.'};}
  if(config.source.adapter==='artifacts'){
    if(!await env.ARTIFACTS_BROKER?.allows(config.source.repository))
      return {ok:false,message:'The Artifacts broker has not authorized this repository for publication.'};
    return {ok:true};
  }
  const appRegistration=settings.credentialBinding==='github-app';
  if(!appRegistration&&repositoryBinding(env,settings.credentialBinding.slice(10)).source.ref===settings.ref)return {ok:true};
  let authorization,setupUrl;
  try{
    if(appRegistration){
      const access=await repositoryInstallation(env,settings.repository,fetchImpl,true);
      setupUrl=access.setupUrl;
      if(!access.installation)return {ok:false,message:access.error,setupUrl};
      const missing=missingPublishingPermissions(access.installation,settings);
      if(missing.length)return {ok:false,message:'Grant the GitHub App these repository permissions and approve the update on the installation: '+missing.join(', ')+'.',setupUrl};
      config.installationId=access.installation.id;
    }
    const grant=await providerAuthorization(env,config,appRegistration,fetchImpl);
    authorization='Bearer '+grant.token;
    const headers={authorization,'accept':'application/vnd.github+json','user-agent':'metis-repository-service','x-github-api-version':'2022-11-28'};
    const prefix='https://api.github.com/repos/'+config.source.repository;
    const fetchGithub=path=>fetchImpl(path,{headers,redirect:'manual',signal:AbortSignal.timeout(5000)});
    const repo=await fetchGithub(prefix);
    if(!repo.ok||(await repo.json()).full_name!==config.source.repository)
      return {ok:false,message:'The GitHub App could not verify this repository. Check its installation and the canonical owner and name.',setupUrl};
    const ref=config.source.ref.replace(/^refs\/heads\//,'').split('/').map(encodeURIComponent).join('/');
    const branch=await fetchGithub(prefix+'/git/ref/heads/'+ref);
    if(!branch.ok)return {ok:false,message:'GitHub could not verify that branch for this repository.',setupUrl};
    return {ok:true};
  }catch{return {ok:false,message:appRegistration
    ?'GitHub could not verify publishing access. Check the App installation and permissions.'
    :'GitHub could not verify the branch. Check the enrolled read credential.',setupUrl};}
  finally{
    if(authorization&&githubAppFor(env,config))await fetchImpl('https://api.github.com/installation/token',{method:'DELETE',redirect:'manual',
      headers:{authorization,'user-agent':'metis-repository-service','x-github-api-version':'2022-11-28'},signal:AbortSignal.timeout(5000)}).catch(()=>{});
  }
}
export async function discoverRepositoryTrackingOptions(env,input,fetchImpl=fetch){
  const target=parseRepositoryDiscovery(input);
  if(!target)return {ok:false,message:'Enter an owner, repository, and target branch.'};
  let authorization,setupUrl,usesApp=false;
  try{
    let config,permissions;
    if(target.credentialBinding==='github-app'){
      if(!githubAppCredentials(env,target.repository))return {ok:false,message:'Ask the Métis administrator to configure the GitHub App.'};
      const access=await repositoryInstallation(env,target.repository,fetchImpl,true);
      setupUrl=access.setupUrl;
      if(!access.installation){
        const options=await publicGithubTrackingOptions(target.repository,target.ref,fetchImpl);
        return options?{ok:true,...options,setupMessage:access.error,setupUrl}:{ok:false,message:access.error,setupUrl};
      }
      config={source:{adapter:'github',repository:target.repository},discoverInstallation:true,installationId:access.installation.id};
      permissions=discoveryPermissions(access.installation);
    }else{
      config=repositoryBinding(env,target.credentialBinding.slice(10));
      if(config.source.adapter!=='github'||config.source.repository!==target.repository)
        return {ok:false,message:'The selected credential is not a GitHub binding for this repository.'};
      permissions={contents:'read',pull_requests:'read',actions:'read',checks:'read',statuses:'read'};
    }
    usesApp=githubAppFor(env,config);
    const grant=await githubAuthorization(env,config,permissions,config.readToken,fetchImpl);
    authorization='Bearer '+grant.token;
    const options=await githubTrackingOptions(target.repository,target.ref,grant.token,fetchImpl);
    return {ok:true,...options,setupUrl};
  }catch{return {ok:false,message:'GitHub could not load tracking options. Check App access or enter the names manually.',setupUrl};}
  finally{
    if(authorization&&usesApp)await fetchImpl('https://api.github.com/installation/token',{method:'DELETE',redirect:'manual',
      headers:{authorization,'user-agent':'metis-repository-service','x-github-api-version':'2022-11-28'},signal:AbortSignal.timeout(5000)}).catch(()=>{});
  }
}

export async function providerAuthorization(env,config,write=false,fetchImpl=fetch){
  requireValue(!write||config.readOnlyDiagnostic!==true);
  const permissions=write?writePermissions:{contents:'read'};
  return githubAuthorization(env,config,permissions,write?config.token:config.readToken,fetchImpl);
}

export async function providerObservationAuthorization(env,config,fetchImpl=fetch){
  // GitHub commit comparisons establish ancestry after human conflict resolution.
  const permissions={pull_requests:'read',contents:'read'};
  if(config.requiredDeploymentWorkflows?.length)permissions.actions='read';
  if(config.requiredChecks?.length)Object.assign(permissions,{checks:'read',statuses:'read'});
  if(config.discoverInstallation&&githubAppFor(env,config)){
    const {installation}=await repositoryInstallation(env,config.source.repository,fetchImpl);
    if(!installation)throw Error('github_review_installation_unavailable');
    const granted=discoveryPermissions(installation);
    if(!granted.pull_requests||!granted.contents)throw Error('github_review_read_access_missing');
    // An unavailable optional permission must not prevent reading the PR.
    // The provider still verifies checks and deployment before recording either.
    const scoped=Object.fromEntries(Object.entries(permissions).filter(([key])=>granted[key]));
    return githubAuthorization(env,{...config,installationId:installation.id},scoped,undefined,fetchImpl);
  }
  return githubAuthorization(env,config,permissions,config.token??config.readToken,fetchImpl);
}

async function githubAuthorization(env,config,permissions,token,fetchImpl){
  requireValue(config.source.adapter==='github');
  if(githubAppFor(env,config)){
    const installationId=config.installationId??(config.discoverInstallation
      ? (await repositoryInstallation(env,config.source.repository,fetchImpl)).installation?.id
      : env.GITHUB_APP_INSTALLATION_ID);
    requireValue(installationId);
    const {appId,privateKey}=githubAppCredentials(env,config.discoverInstallation?config.source.repository:undefined);
    const jwt=await createGithubAppJwt(appId,privateKey);
    const response=await fetchImpl('https://api.github.com/app/installations/'+installationId+'/access_tokens',{
      method:'POST',redirect:'manual',
      headers:{authorization:'Bearer '+jwt,'content-type':'application/json','user-agent':'metis-repository-service','x-github-api-version':'2022-11-28'},
      body:JSON.stringify({repositories:[config.source.repository.split('/')[1]],permissions}),
      signal:AbortSignal.timeout(30000),
    });
    requireValue(response.ok);
    ({token}=await response.json());
  }
  requireValue(token);
  return {token,authorization:'Basic '+btoa('x-access-token:'+token)};
}
async function boundedJSON(request,max=1024*1024){const reader=request.body?.getReader();requireValue(reader);let count=0;const chunks=[];try{while(true){const {done,value}=await reader.read();if(done)break;count+=value.length;requireValue(count<=max);chunks.push(value);}}catch(e){await reader.cancel().catch(()=>{});throw e;}const bytes=new Uint8Array(count);let at=0;for(const chunk of chunks){bytes.set(chunk,at);at+=chunk.length;}return JSON.parse(new TextDecoder().decode(bytes));}
async function storeCall(env,config,body){requireValue(env.REPOSITORY_STORE?.fetch);const r=await env.REPOSITORY_STORE.fetch(config.store.origin,{method:'POST',redirect:'manual',headers:{authorization:'Bearer '+config.store.token,'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(60000)});requireValue(r.ok);return r.json();}
const objectScope=claims=>JSON.stringify([claims.binding,claims.source.adapter,claims.source.repository]);
async function grant(env,binding,content){requireValue(/^sha256:[a-f0-9]{64}$/.test(content.ref)&&content.ref==='sha256:'+content.sha256);await env.DB.prepare('INSERT OR IGNORE INTO repository_object_grants(binding,ref) VALUES(?,?)').bind(binding,content.ref).run();}
async function grantReturnedContent(env,binding,value){if(!value||typeof value!=='object')return;if(typeof value.ref==='string'&&typeof value.sha256==='string')await grant(env,binding,value);for(const child of Object.values(value))if(child&&typeof child==='object')await grantReturnedContent(env,binding,child);}
async function requireGrantedContent(env,scope,value){
  const refs=new Set();
  const visit=item=>{if(!item||typeof item!=='object')return;const ref=typeof item.contentRef==='string'?item.contentRef:(typeof item.ref==='string'&&typeof item.sha256==='string'?item.ref:null);if(ref){requireValue(/^sha256:[a-f0-9]{64}$/.test(ref));refs.add(ref);}for(const child of Object.values(item))if(child&&typeof child==='object')visit(child);};visit(value);
  const all=[...refs];for(let i=0;i<all.length;i+=80){const batch=all.slice(i,i+80),rows=await env.DB.prepare('SELECT ref FROM repository_object_grants WHERE binding=? AND ref IN ('+batch.map(()=>'?').join(',')+')').bind(scope,...batch).all();requireValue(rows.results.length===batch.length);}
}
export async function repositoryServiceFetch(request,env,{fetchImpl=fetch,publish=command=>env.PUBLISHER.getByName('publisher').run(command)}={}){
  try{
    const url=new URL(request.url),match=/^\/v1\/repositories\/([a-z][a-z0-9_-]{0,63})\/(git(?:\/.*)?|store|commands|native-review)$/.exec(url.pathname);if(!match)return json({error:'not_found'},404);
    const claims=await verifyRepositoryCapability(env,(request.headers.get('authorization')??'').replace(/^Bearer /,''));requireValue(claims.binding===match[1]);const config=repositoryBinding(env,claims.binding),route=match[2];requireValue(claims.source?.adapter===config.source.adapter&&claims.source?.repository===config.source.repository&&claims.source?.ref===config.source.ref);
    if(route==='native-review'){
      requireValue(request.method==='POST'&&!url.search&&config.machineReview===true&&
        config.source.repository===cabinitronRepository&&claims.purpose===cabinitronReviewPurpose);
      return await cabinitronReviewRequest(env.CABINITRON_REVIEWS,claims.reviewBranch,await boundedJSON(request),claims.repositoryAuthority?.parentReview);
    }
    requireValue(claims.purpose===undefined);
    if(route==='git'||route.startsWith('git/')){
      requireValue(route.startsWith('git/')&&config.source.adapter==='github');
      const suffix=route.slice(3),query=[...url.searchParams.entries()];
      requireValue((request.method==='GET'&&suffix==='/info/refs'&&query.length===1&&query[0][0]==='service'&&query[0][1]==='git-upload-pack')||(request.method==='POST'&&suffix==='/git-upload-pack'&&query.length===0&&request.headers.get('content-type')==='application/x-git-upload-pack-request'));
      const auth=await providerAuthorization(env,config,false,fetchImpl),headers={authorization:auth.authorization};const protocol=request.headers.get('git-protocol');if(protocol){requireValue(protocol==='version=2'||protocol==='version=1');headers['git-protocol']=protocol;}if(request.method==='POST')headers['content-type']='application/x-git-upload-pack-request';
      // Stream pack responses. Never buffer or store repository contents in D1.
      const response=await fetchImpl(config.remote+suffix+url.search,{method:request.method,headers,body:request.method==='POST'?request.body:undefined,duplex:'half',redirect:'manual',signal:AbortSignal.timeout(120000)});
      if(!response.ok)return json({error:'repository_read_failed'},502);const type=response.headers.get('content-type');requireValue(type===(request.method==='GET'?'application/x-git-upload-pack-advertisement':'application/x-git-upload-pack-result'));return new Response(response.body,{status:200,headers:{'content-type':type,'cache-control':'no-store'}});
    }
    requireValue(request.method==='POST'&&!url.search);
    if(route==='store'){
      const body=await boundedJSON(request,8*1024*1024),execution='execution:'+claims.executionId;
      if(body.action==='put'){const content=await storeCall(env,config,body);await grant(env,objectScope(claims),content);return json(content);}
      if(body.action==='get'){requireValue(await env.DB.prepare('SELECT ref FROM repository_object_grants WHERE binding=? AND ref=?').bind(objectScope(claims),body.content?.ref??'').first());return json(await storeCall(env,config,body));}
      if(body.action==='read'&&body.key==='retry-checkpoint'){
        const prior=claims.checkpointAttemptId;
        requireValue(uuid.test(prior??'')&&prior!==claims.executionId&&!claims.readOnlyDiagnostic);
        const record=await storeCall(env,config,{action:'read',key:'execution:'+prior});
        const changeSet=record?.state==='running'?record.previousCheckpoint:
          ['blocked','failed','checkpointed'].includes(record?.state)?record.changeSet:null;
        requireValue(record?.snapshot&&changeSet);
        return json({snapshot:record.snapshot,changeSet});
      }
      if(body.action==='read')requireValue(body.key===execution||body.key==='change:'+claims.logicalTaskId||/^publication:metis-review-[a-f0-9]{64}$/.test(body.key));
      else if(body.action==='save'){
        const slice=claims.executionSlice;
        const checkpoint=Number.isSafeInteger(slice)&&slice>=0&&body.key==='checkpoint:'+claims.executionId+':'+slice;
        requireValue((body.key===execution||body.key==='progress:'+claims.executionId||checkpoint)&&body.changeId===execution);
        if(checkpoint){
          const {executionSlice,status,startedAtMs,endedAtMs}=body.value??{};
          requireValue(executionSlice===slice&&Number.isSafeInteger(startedAtMs)&&startedAtMs>0&&
            (status==='started'?endedAtMs===undefined:
              ['saved','no_progress','collection_failed'].includes(status)&&Number.isSafeInteger(endedAtMs)&&endedAtMs>=startedAtMs));
          body.value={executionSlice,status,startedAtMs,endedAtMs};
        }
      }
      else if(['lock','unlock'].includes(body.action))requireValue(body.changeId===execution);
      else throw Error('store_action_rejected');
      if(body.action==='lock')body.leaseSeconds=repositoryLeaseSeconds(config);
      const value=await storeCall(env,config,body);if(body.action==='read'&&body.key.startsWith('publication:'))requireValue(!value||(value.intent?.taskId??value.receipt?.taskId)===claims.logicalTaskId);return json(value);
    }
    const body=await boundedJSON(request);requireValue(['publish','update','reconcile','readChange','observe'].includes(body.operation));
    requireValue(config.readOnlyDiagnostic!==true||!['publish','update','reconcile'].includes(body.operation));
    if(body.operation==='reconcile')requireValue(Number.isSafeInteger(claims.reviewNumber)&&claims.reviewNumber>0&&config.source.adapter==='github');
    if(['publish','update','reconcile'].includes(body.operation))await requireGrantedContent(env,objectScope(claims),body.intent);
    const value=await publish({claims,operation:body.operation,intent:body.intent,publication:body.publication});if(value.ok)await grantReturnedContent(env,objectScope(claims),value.value);return json(value);
  }catch{return json({error:'repository_service_rejected'},403);}
}

// Verify the publisher receipt against the enrolled repository directly. A
// delivery outage in the execution container cannot prevent this read.
export async function observeRecordedGithubReview(env,binding,{taskId,publication,repositoryAuthority},fetchImpl=fetch){
  const config=repositoryBinding(env,binding);
  requireAuthority(repositoryAuthority,config);
  requireValue(publication?.taskId===taskId&&publication.changeId===taskId&&config.source.adapter==='github'&&
    publication.adapter==='github'&&publication.repository===config.source.repository&&publication.targetRef===config.source.ref);
  return readGithubReview(env,config,publication,fetchImpl);
}

// This path has no publisher or implementation receipt. The operator pins a
// real pull request and both task markers must match on every observation.
export async function inspectPlanningGithubReview(env,binding,proof,fetchImpl=fetch){
  const config=repositoryBinding(env,binding);
  requireValue(config.managed&&config.source.adapter==='github'&&!config.readOnlyDiagnostic&&
    uuid.test(proof.taskId)&&/^[a-f0-9]{64}$/.test(proof.briefSha256)&&/^[a-f0-9]{40}$/.test(proof.head)&&
    /^[1-9]\d{0,9}$/.test(proof.number));
  if(proof.repository!==config.source.repository||proof.targetRef!==config.source.ref||
    proof.url!=='https://github.com/'+config.source.repository+'/pull/'+proof.number||
    !['requiredChecks','requiredDeploymentWorkflows'].every(key=>Array.isArray(proof[key])&&
      JSON.stringify([...proof[key]].sort())===JSON.stringify([...(config[key]??[])].sort())))return {state:'mismatch'};
  const review={id:proof.number,revision:proof.head,url:proof.url};
  try{
    const seen=await readGithubReview(env,config,{targetRef:proof.targetRef,review},fetchImpl,proof);
    if(seen.review.state==='closed')return {state:'closed'};
    if(seen.checks.state==='failed')return {state:'checks_failed'};
    if(seen.deployment.state==='failed')return {state:'deployment_failed'};
    if(seen.integration.state!=='integrated')return {state:'in_review',checks:seen.checks.state};
    const merge=seen.integration.revision;
    if(/^[0-9a-f]{40}$/.test(merge)&&seen.deployment.state==='succeeded'&&seen.deployment.revision===merge&&
      (!config.requiredChecks?.length||seen.checks.state==='passed'))return {state:'deployed',deployedRevision:merge};
    return {state:'awaiting_deployment',checks:seen.checks.state};
  }catch(error){
    if(error.code==='provider_review_mismatch')return {state:'mismatch'};
    throw error;
  }
}

async function readGithubReview(env,config,publication,fetchImpl,taskProof){
  const auth=await providerObservationAuthorization(env,config,fetchImpl);
  try{
    const api=new JsonApi({origin:'https://api.github.com',headers:async()=>githubHeaders('Bearer '+auth.token),fetchImpl});
    return await observeGithubReview(api,publication,{repository:config.source.repository,requiredChecks:config.requiredChecks,
      requiredDeploymentWorkflows:config.requiredDeploymentWorkflows,verifyTarget:true,taskProof});
  }finally{
    if(githubAppFor(env,config))await fetchImpl('https://api.github.com/installation/token',{method:'DELETE',redirect:'manual',
      headers:githubHeaders('Bearer '+auth.token),signal:AbortSignal.timeout(5000)}).catch(()=>{});
  }
}

// Read-only provider probe; no execution runner or subscription credential is needed.
export async function repositoryReworkStatus(env,binding,{taskId,publication,repositoryAuthority,verifyConflictResolution=false},fetchImpl=fetch) {
  let auth,config;
  try {
    config=repositoryBinding(env,binding);
    requireAuthority(repositoryAuthority,config);
    if(publication?.taskId!==taskId||publication.repository!==config.source.repository||publication.adapter!==config.source.adapter||publication.targetRef!==config.source.ref)return {ok:false,blocker:'Queued review repository or target differs from the enrolled binding. Restore the original binding before Unblock.'};
    if(config.source.adapter!=='github')return {ok:false,blocker:'Provider does not support atomic same-review updates.'};
    const reviewId=String(publication.review?.id);
    if(!/^[1-9]\d*$/.test(reviewId))return {ok:false,blocker:'The submitted review has no valid GitHub pull request number.'};
    auth=await providerObservationAuthorization(env,config,fetchImpl);
    const response=await fetchImpl('https://api.github.com/repos/'+config.source.repository+'/pulls/'+reviewId,{
      headers:githubHeaders('Bearer '+auth.token),redirect:'manual',signal:AbortSignal.timeout(5000),
    });
    if(!response.ok)return {ok:false};
    const row=await response.json();
    if(String(row.number)!==reviewId||!['open','closed'].includes(row.state)||typeof row.merged!=='boolean')return {ok:false};
    if(row.merged)return {ok:false,blocker:'Review is merged. Create a new task for follow-up work.'};
    if(row.state==='closed')return {ok:false,blocker:'Review is closed. Ask the owner to reopen it, then Unblock.'};
    if(verifyConflictResolution&&publication.changeId===taskId){
      const api=new JsonApi({origin:'https://api.github.com',headers:async()=>githubHeaders('Bearer '+auth.token),fetchImpl});
      const evidence=await verifiedConflictResolution(api,config,publication,row);
      if(evidence)return {ok:false,...evidence};
    }
    if(row.head?.sha!==publication.review.revision||row.base?.ref!==publication.targetRef||row.head?.repo?.full_name!==publication.repository||row.base?.repo?.full_name!==publication.repository)
      return {ok:false,blocker:'Review head or target changed. Reconcile the existing review before Unblock.'};
    return {ok:true};
  } catch(error) {
    if(['repository_task_authority_changed','artifacts_task_authority_changed','artifacts_task_authority_missing'].includes(error.message))return {ok:false,blocker:'Repository authority changed. Restore the original enrolled repository and target before Unblock.'};
    return {ok:false};
  } finally {
    if(auth?.token&&config&&githubAppFor(env,config))await fetchImpl('https://api.github.com/installation/token',{method:'DELETE',redirect:'manual',headers:{authorization:'Bearer '+auth.token,'user-agent':'metis','x-github-api-version':'2022-11-28'},signal:AbortSignal.timeout(5000)}).catch(()=>{});
  }
}
