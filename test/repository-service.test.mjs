import test from 'node:test';import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';import {readFileSync} from 'node:fs';
import {generateKeyPairSync} from 'node:crypto';
import {repositoryAdministration} from '../src/repository-admin.mjs';
import {repositoryCatalog,validateRepositoryRegistration,discoverRepositoryTrackingOptions,repositoryRegistrationEnv,repositoryServiceFetch,issueRepositoryCapability,verifyRepositoryCapability,prepareRepositoryExecution,providerAuthorization,providerObservationAuthorization,repositoryCapabilities} from '../src/repository-service.mjs';
import {repositoryStore} from '../src/repository-store.mjs';import {HttpRepositoryStore} from '../runtime/repositories/store.mjs';
const claims={source:{adapter:'github',repository:'example/project',ref:'main'},binding:'example',taskId:'1'.repeat(36),logicalTaskId:'2'.repeat(36),executionId:'1'.repeat(36)};
function fixture(t){const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());for(const file of ['0020_standalone_dispatch.sql','0021_standalone_d1_proof.sql','0022_standalone_codex_runner.sql','0023_native_tasks.sql','0024_repository_store.sql','0025_repository_object_grants.sql','0027_repository_registrations.sql','0029_manual_task_unblock.sql','0030_force_immediate_run.sql','0031_native_scheduling.sql','0032_native_task_numbers.sql','0033_task_notes.sql','0034_task_archival.sql','0035_task_priority.sql','0036_queued_rework.sql','0038_deployment_archival.sql','0039_runtime_release_guard.sql','0040_recovered_native_reviews.sql','0041_native_child_diff_parents.sql','0042_native_task_planning.sql','0043_planning_references.sql','0045_manual_planning_start.sql','0046_verified_conflict_resolution.sql','0047_direct_planning_runs.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 const DB={prepare(query){let values=[];return {bind(...args){values=args;return this;},async first(){return sql.prepare(query).get(...values)??null;},async run(){return {meta:{changes:Number(sql.prepare(query).run(...values).changes)}};},async all(){return {results:sql.prepare(query).all(...values)};}};},async batch(items){return Promise.all(items.map(s=>s.run()));}};
 const config={source:{adapter:'github',repository:'example/project',ref:'main'},remote:'https://github.com/example/project.git',token:'publisher-secret',readToken:'reader-secret',session:'operator-cookie',authorization:'provider-write-auth',store:{origin:'https://control.example/store',token:'private-store-secret'},capture:{output:'capture.png'},artifactsMedia:{apiToken:'media-secret'}};
 const env={DB,PUBLIC_BASE_URL:'http://localhost',REPOSITORY_CAPABILITY_KEY:'x'.repeat(32),REPOSITORY_PUBLIC_ORIGIN:'https://broker.example',REPOSITORY_PROVIDERS_JSON:JSON.stringify({example:config})};
 return {env,config,sql,async request(path,options={},override={}){const token=await issueRepositoryCapability(env,claims);return repositoryServiceFetch(new Request('https://broker.example/v1/repositories/example/'+path,{...options,headers:{authorization:'Bearer '+token,...options.headers}}),env,override);}};
}
test('capabilities are signed, expire, and bind the task and repository; execution config excludes provider credentials',async t=>{
 const f=fixture(t),token=await issueRepositoryCapability(f.env,claims,1000);assert.equal((await verifyRepositoryCapability(f.env,token,1001)).binding,'example');await assert.rejects(verifyRepositoryCapability(f.env,token,2800));await assert.rejects(verifyRepositoryCapability(f.env,token+'bad',1001));
 const config=await prepareRepositoryExecution(f.env,'example',claims);assert.equal(config.source.repository,'example/project');assert.equal(config.remote,'https://broker.example/v1/repositories/example/git');
 for(const secret of ['publisher-secret','reader-secret','operator-cookie','provider-write-auth','private-store-secret','media-secret'])assert.ok(!JSON.stringify(config).includes(secret));assert.equal(config.artifactsMedia,undefined);
 const r=await repositoryServiceFetch(new Request('https://broker.example/v1/repositories/another/git/info/refs?service=git-upload-pack',{headers:{authorization:'Bearer '+await issueRepositoryCapability(f.env,claims)}}),f.env);assert.equal(r.status,403);
 const retargeted={...f.env,REPOSITORY_PROVIDERS_JSON:JSON.stringify({example:{...f.config,source:{...f.config.source,repository:'example/other'},remote:'https://github.com/example/other.git'}})};assert.equal((await repositoryServiceFetch(new Request('https://broker.example/v1/repositories/example/git/info/refs?service=git-upload-pack',{headers:{authorization:'Bearer '+await issueRepositoryCapability(f.env,claims)}}),retargeted)).status,403);
});
test('smart Git proxy streams advertisements/fetches and rejects all push, path, redirect and header escalation attempts',async t=>{
 const f=fixture(t);let calls=0;
 const fetchImpl=async(url,options)=>{calls++;assert.ok(url.startsWith('https://github.com/example/project.git/'));assert.equal(options.headers.authorization,'Basic '+btoa('x-access-token:reader-secret'));assert.equal(options.redirect,'manual');assert.equal(options.headers.cookie,undefined);return new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('streamed Git pack'));c.close();}}),{headers:{'content-type':options.method==='GET'?'application/x-git-upload-pack-advertisement':'application/x-git-upload-pack-result'}});};
 let response=await f.request('git/info/refs?service=git-upload-pack',{}, {fetchImpl});assert.equal(response.status,200);assert.equal(await response.text(),'streamed Git pack');
 response=await f.request('git/git-upload-pack',{method:'POST',headers:{'content-type':'application/x-git-upload-pack-request','git-protocol':'version=2',cookie:'must-not-forward'},body:'0000'}, {fetchImpl});assert.equal(response.status,200);
 for(const [path,options] of [['git/info/refs?service=git-receive-pack',{}],['git/git-receive-pack',{method:'POST',body:'0000'}],['git/HEAD',{}],['git/info/refs?service=git-upload-pack&service=git-receive-pack',{}],['git/git-upload-pack',{method:'GET'}]])assert.equal((await f.request(path,options,{fetchImpl})).status,403);
 assert.equal(calls,2);
 assert.equal((await f.request('git/info/refs?service=git-upload-pack',{}, {fetchImpl:async()=>new Response('redirect',{status:302,headers:{location:'https://evil.example'}})})).status,502);
});
test('broker store fences execution writes and scopes durable blob reads to an enrolled binding',async t=>{
 const f=fixture(t);const fetchImpl=(url,options)=>{assert.equal(options.redirect,'manual');return repositoryStore(new Request(url,options),{DB:f.env.DB,REPOSITORY_STORE_TOKEN:f.config.store.token});};
 f.env.REPOSITORY_STORE={fetch:fetchImpl};
 const config=await prepareRepositoryExecution(f.env,'example',claims);const store=new HttpRepositoryStore({...config.store,fetchImpl:(url,options)=>repositoryServiceFetch(new Request(url,options),f.env,{fetchImpl})});
 const content=await store.put(Buffer.from([0,255,1]));assert.deepEqual(await store.get(content),Buffer.from([0,255,1]));assert.equal(f.sql.prepare('SELECT count(*) AS n FROM repository_object_grants').get().n,1);
 await store.lock('execution:'+claims.executionId,async()=>{await store.save('progress:'+claims.executionId,{commandCount:1});await assert.rejects(store.save('progress:'+'9'.repeat(36),{bad:true}));await store.save('execution:'+claims.executionId,{state:'completed'});});assert.equal((await store.read('execution:'+claims.executionId)).state,'completed');
 await assert.rejects(store.lock(claims.logicalTaskId,()=>{}));await assert.rejects(store.save('change:'+claims.logicalTaskId,{bad:true}));await assert.rejects(store.read('execution:'+'9'.repeat(36)));
 f.sql.prepare('DELETE FROM repository_object_grants').run();await assert.rejects(store.get(content));
});
test('checkpoint evidence is scoped to the capability slice and projected before storage',async t=>{
 const f=fixture(t),config=await prepareRepositoryExecution(f.env,'example',{
   taskId:claims.taskId,logicalTaskId:claims.logicalTaskId,executionSlice:0,
 });
 f.env.REPOSITORY_STORE={fetch:(url,options)=>repositoryStore(new Request(url,options),{DB:f.env.DB,REPOSITORY_STORE_TOKEN:f.config.store.token})};
 const store=new HttpRepositoryStore({...config.store,fetchImpl:(url,options)=>repositoryServiceFetch(new Request(url,options),f.env)});
 const marker={executionSlice:0,status:'started',startedAtMs:100};
 const key='checkpoint:'+claims.taskId+':0';
 await store.lock('execution:'+claims.taskId,async()=>{
   await store.save(key,{...marker,private:'secret'});
   await assert.rejects(store.save('checkpoint:'+claims.taskId+':1',{...marker,executionSlice:1}));
   await assert.rejects(store.save(key,{...marker,status:'saved'}));
 });
 assert.deepEqual(JSON.parse(f.sql.prepare('SELECT value FROM repository_records WHERE key=?').get(key).value),marker);
});
test('only change package operations reach the publisher and source credentials stay outside request payloads',async t=>{
 const f=fixture(t);let count=0;
 const publish=async command=>{count++;assert.equal(command.claims.logicalTaskId,claims.logicalTaskId);assert.equal(command.operation,'publish');assert.equal(command.token,undefined);return {ok:true,value:{review:{id:'1'}}};};
 const response=await f.request('commands',{method:'POST',body:JSON.stringify({operation:'publish',intent:{sample:true},claims:{binding:'other'}})},{publish});assert.equal(response.status,200);assert.equal((await response.json()).value.review.id,'1');assert.equal(count,1);
 assert.equal((await f.request('commands',{method:'POST',body:JSON.stringify({operation:'publish',intent:{changeSet:{changes:[{after:{contentRef:'sha256:'+'a'.repeat(64)}}]}}})},{publish})).status,403);assert.equal(count,1);
 for(const operation of ['merge','approve','deploy','push'])assert.equal((await f.request('commands',{method:'POST',body:JSON.stringify({operation})},{publish})).status,403);assert.equal(count,1);
});
test('provider read authentication never falls back to an enrolled write credential',async t=>{const f=fixture(t);await assert.rejects(providerAuthorization(f.env,{...f.config,readToken:undefined},false));const artifacts={source:{adapter:'artifacts'},authorization:'write-only'};await assert.rejects(providerAuthorization(f.env,artifacts,false));await assert.rejects(providerAuthorization(f.env,{...artifacts,readAuthorization:'read-only'},false));await assert.rejects(providerAuthorization(f.env,artifacts,true));});
test('review reconciliation requires an operator-issued capability scoped to one GitHub review',async t=>{
 const f=fixture(t),body=JSON.stringify({operation:'reconcile',reviewNumber:999,intent:{}});
 let forwarded;
 const publish=async command=>{forwarded=command;return {ok:true,value:{review:{id:'148'}}};};
 assert.equal((await f.request('commands',{method:'POST',body},{publish})).status,403);
 assert.equal(forwarded,undefined);
 const config=await prepareRepositoryExecution(f.env,'example',{...claims,repositoryOperation:'reconcile',reviewNumber:148});
 const request=new Request(config.broker.origin,{method:'POST',headers:{authorization:'Bearer '+config.broker.token},body});
 assert.equal((await repositoryServiceFetch(request,f.env,{publish})).status,200);
 assert.equal(forwarded.claims.reviewNumber,148);
 assert.equal(forwarded.claims.executionId,claims.executionId);
});

test('GitHub App tokens are minted for one repository with separate read and publishing permissions',async t=>{
 const {generateKeyPairSync}=await import('node:crypto'),f=fixture(t),{privateKey}=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{format:'pem',type:'pkcs8'},publicKeyEncoding:{format:'pem',type:'spki'}});Object.assign(f.env,{GITHUB_APP_ID:'123',GITHUB_APP_INSTALLATION_ID:'456',GITHUB_APP_PRIVATE_KEY:privateKey});const seen=[];
 const fetchImpl=async(url,options)=>{assert.equal(url,'https://api.github.com/app/installations/456/access_tokens');assert.match(options.headers.authorization,/^Bearer ey/);assert.equal(options.redirect,'manual');seen.push(JSON.parse(options.body));return Response.json({token:'fresh-scoped-installation-token'});};
 const read=await providerAuthorization(f.env,f.config,false,fetchImpl),write=await providerAuthorization(f.env,f.config,true,fetchImpl);
 const observe=await providerObservationAuthorization(f.env,{...f.config,requiredDeploymentWorkflows:['Deploy'],requiredChecks:['Verify']},fetchImpl);
 assert.equal(read.token,write.token);assert.equal(observe.token,read.token);
 await assert.rejects(providerAuthorization(f.env,f.config,false,async(url,options)=>{assert.equal(options.redirect,'manual');return new Response(null,{status:307,headers:{location:'https://evil.example'}});}));
 assert.deepEqual(seen,[{repositories:['project'],permissions:{contents:'read'}},
   {repositories:['project'],permissions:{contents:'write',pull_requests:'write',issues:'write'}},
   {repositories:['project'],permissions:{pull_requests:'read',contents:'read',actions:'read',checks:'read',statuses:'read'}}]);
});

test('GitHub review tokens use only read permissions granted to the repository installation',async t=>{
 const {env,config}=fixture(t);
 const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
 Object.assign(env,{GITHUB_APP_ID:'123',GITHUB_APP_PRIVATE_KEY:privateKey.export({type:'pkcs8',format:'pem'})});
 const installation={id:456,account:{login:'example'},permissions:{contents:'write',pull_requests:'write',checks:'read'}};
 const fetchImpl=async(url,options)=>{
   if(url.endsWith('/installation'))return Response.json(installation);
   assert.equal(url,'https://api.github.com/app/installations/456/access_tokens');
   assert.deepEqual(JSON.parse(options.body),{repositories:['project'],permissions:{pull_requests:'read',contents:'read',checks:'read'}});
   return Response.json({token:'scoped-observer'});
 };
 const settings={...config,discoverInstallation:true,requiredChecks:['verify'],requiredDeploymentWorkflows:['CI']};
 assert.equal((await providerObservationAuthorization(env,settings,fetchImpl)).token,'scoped-observer');
 delete installation.permissions.pull_requests;
 await assert.rejects(providerObservationAuthorization(env,settings,fetchImpl),/github_review_read_access_missing/);
});

test('broker store rejects redirect responses without forwarding its bridge secret',async t=>{
 const f=fixture(t);let calls=0;f.env.REPOSITORY_STORE={fetch:async(url,options)=>{calls++;assert.equal(url,f.config.store.origin);assert.equal(options.redirect,'manual');return new Response(null,{status:307,headers:{location:'https://evil.example'}});}};const response=await f.request('store',{method:'POST',body:JSON.stringify({action:'put',data:'YQ=='})},{fetchImpl:async()=>assert.fail('Store bridge must not use public fetch')});assert.equal(response.status,403);assert.equal(calls,1);
});

test('store bridge fails closed without its private service binding',async t=>{const f=fixture(t);const response=await f.request('store',{method:'POST',body:JSON.stringify({action:'read',key:'execution:'+claims.executionId})},{fetchImpl:async()=>assert.fail('Missing binding must not fall back to public fetch')});assert.equal(response.status,403);});


test('read-only diagnostic enrollment extends scoped lifetimes but cannot enter queued admission or publishing',async t=>{
 const f=fixture(t);
 assert.equal(repositoryCapabilities(f.env,'example').configured,true);
 f.env.REPOSITORY_PROVIDERS_JSON=JSON.stringify({example:{...f.config,readOnlyDiagnostic:true,executionTimeoutMs:2100000}});
 assert.equal(repositoryCapabilities(f.env,'example').configured,false);
 await assert.rejects(prepareRepositoryExecution(f.env,'example',claims));
 const config=await prepareRepositoryExecution(f.env,'example',{...claims,readOnlyDiagnostic:true});
 assert.equal(config.readOnlyDiagnostic,true);assert.equal(config.executionTimeoutMs,2100000);
 const token=await issueRepositoryCapability(f.env,claims,1000);
 assert.equal((await verifyRepositoryCapability(f.env,token,1000+31*60)).expires,4000);
 await assert.rejects(verifyRepositoryCapability(f.env,token,4000));
 for(const operation of ['publish','update'])assert.equal((await f.request('commands',{method:'POST',body:JSON.stringify({operation,intent:{}})},{publish:()=>assert.fail('Diagnostic cannot publish')})).status,403);
 await assert.rejects(providerAuthorization(f.env,{...f.config,readOnlyDiagnostic:true},true,()=>assert.fail('No publishing credential minting')));
 f.env.REPOSITORY_STORE={fetch:(url,options)=>repositoryStore(new Request(url,options),{DB:f.env.DB,REPOSITORY_STORE_TOKEN:f.config.store.token})};
 const store=new HttpRepositoryStore({...config.store,fetchImpl:(url,options)=>repositoryServiceFetch(new Request(url,options),f.env)});
 await store.lock('execution:'+claims.executionId,async()=>{
  const row=f.sql.prepare('SELECT expires_at-unixepoch() AS seconds FROM repository_locks').get();assert.ok(row.seconds>=2699&&row.seconds<=2700);
  // Simulate 31 minutes passing: the former 20-minute fence would reject this.
  f.sql.prepare('UPDATE repository_locks SET expires_at=expires_at-?').run(31*60);
  await store.save('execution:'+claims.executionId,{state:'completed'});
 });
 // Changing the trusted mode invalidates existing diagnostic capabilities.
 f.env.REPOSITORY_PROVIDERS_JSON=JSON.stringify({example:f.config});
 await assert.rejects(verifyRepositoryCapability(f.env,token,1001));
 const ordinary=await issueRepositoryCapability(f.env,{...claims,readOnlyDiagnostic:true},1000);
 assert.equal((await verifyRepositoryCapability(f.env,ordinary,1001)).readOnlyDiagnostic,false);
 await assert.rejects(verifyRepositoryCapability(f.env,ordinary,2800));
});

test('normal broker locks ignore caller attempts to request a diagnostic lifetime',async t=>{
 const f=fixture(t);let forwarded;
 f.env.REPOSITORY_STORE={fetch:async(url,options)=>{forwarded=JSON.parse(options.body);return Response.json({ok:true});}};
 assert.equal((await f.request('store',{method:'POST',body:JSON.stringify({action:'lock',changeId:'execution:'+claims.executionId,owner:'owner',leaseSeconds:2700})})).status,200);
 assert.equal(forwarded.leaseSeconds,1200);
});


test('Artifacts authority comes from the enrolled remote and the legacy Git proxy is closed',async t=>{
 const f=fixture(t),source={adapter:'artifacts',repository:'example/project',ref:'main'};
 const remote='https://'+'f'.repeat(32)+'.artifacts.cloudflare.net/git/example/project.git';
 const config={...f.config,source,remote};
 f.env.REPOSITORY_PROVIDERS_JSON=JSON.stringify({example:config});
 const repositoryAuthority={source,remote};
 const admitted={...claims,repositoryAuthority};
 const result=await prepareRepositoryExecution(f.env,'example',admitted);
 assert.equal(result.remote,remote);
 assert.equal(result.artifactsCredential,true);
 assert.equal(result.authorization,undefined);
 assert.deepEqual(repositoryCapabilities(f.env,'example').repositoryAuthority,repositoryAuthority);
 await assert.rejects(prepareRepositoryExecution(f.env,'example',claims),/artifacts_task_authority_missing/);
 assert.equal(JSON.stringify(result).includes('provider-write-auth'),false);
 const token=await issueRepositoryCapability(f.env,{...admitted,source});
 const headers={authorization:'Bearer '+token};
 const route='https://broker.example/v1/repositories/example/git/info/refs?service=git-upload-pack';
 assert.equal((await repositoryServiceFetch(new Request(route,{headers}),f.env,{fetchImpl:()=>assert.fail('Artifacts must not use the proxy')})).status,403);
 for(const invalid of [remote.replace('f'.repeat(32),'a'.repeat(32)),'https://github.com/example/project.git',remote.replace('/project.git','/other.git'),remote.replace('.net/','.net:444/')]){
  f.env.REPOSITORY_PROVIDERS_JSON=JSON.stringify({example:{...config,remote:invalid}});
  await assert.rejects(prepareRepositoryExecution(f.env,'example',admitted));
  await assert.rejects(verifyRepositoryCapability(f.env,token));
 }
});

test('Cabinitron enrollment admits machine publication and only the isolated publisher can submit its review branch',async t=>{
 const {reviewBranchFor}=await import('../src/repository-adapters/branch.mjs');
 const {cabinitronReviewPurpose,cabinitronReviewTransport}=await import('../runtime/repositories/cabinitron-review.mjs');
 const f=fixture(t),source={adapter:'artifacts',repository:'from-trees/cabinitron',ref:'main'};
 const remote='https://'+'f'.repeat(32)+'.artifacts.cloudflare.net/git/from-trees/cabinitron.git';
 const branch=await reviewBranchFor(claims.logicalTaskId),reviewId='a'.repeat(32);
 const calls=[],revision={id:reviewId,branch,head:'b'.repeat(40),base:'c'.repeat(40),description:'Fixture native review'};
 f.env.CABINITRON_ARTIFACTS_REMOTE=remote;
 f.env.CABINITRON_REVIEWS={async fetch(request){
  const url=new URL(request.url);
  const body=request.method==='POST'?await request.json():null;
  calls.push([request.method,url.pathname]);
  assert.equal(request.headers.get('X-Review-Actor'),'service:metis');
  if(request.method==='POST'){
   assert.equal(url.pathname,'/reviews');
   assert.equal(body.branch,branch);
   assert.equal(body.approvedBy,undefined);
   assert.equal(body.parentId,undefined);
   return Response.json(revision,{status:201});
  }
  if(url.pathname==='/reviews/list'){
   assert.equal(url.searchParams.get('q'),branch);
   return Response.json({total:1,items:[revision]});
  }
  return Response.json({revision:url.pathname.endsWith(reviewId)?revision:{...revision,branch:'codex/another-task'}});
 }};
 assert.equal(repositoryCapabilities(f.env,'cabinitron').configured,true);
 const cabinitronAuthority=repositoryCapabilities(f.env,'cabinitron').repositoryAuthority;
 const admitted={...claims,repositoryAuthority:cabinitronAuthority};
 assert.equal((await prepareRepositoryExecution(f.env,'cabinitron',admitted)).packageRegistry,'npm');
 f.env.REPOSITORY_PROVIDERS_JSON=JSON.stringify({...JSON.parse(f.env.REPOSITORY_PROVIDERS_JSON),cabinitron_alias:{
   source,remote,origin:'https://reviews.example',store:f.config.store,session:'fixture',
 }});
 const alias=await prepareRepositoryExecution(f.env,'cabinitron_alias',admitted);
 assert.equal(alias.packageRegistry,'npm');
 assert.equal(alias.localBaseline,undefined);
 const authority={source,remote},assignment={...claims,binding:'cabinitron',source,repositoryAuthority:authority};
 const execution=await prepareRepositoryExecution(f.env,'cabinitron',assignment);
 assert.equal(execution.reviewOrigin,'https://cabinitron.com');
 assert.equal(execution.reviewTransport,undefined);
 const origin='https://broker.example/v1/repositories/cabinitron/native-review';
 const call=(token,path,method='GET',body)=>cabinitronReviewTransport({origin,token},(url,options)=>
  repositoryServiceFetch(new Request(url,options),f.env))('https://cabinitron.com'+path,{method,body:body&&JSON.stringify(body)});
 const root='/api/operator/reviews',token=await issueRepositoryCapability(f.env,{...assignment,purpose:cabinitronReviewPurpose,reviewBranch:branch});
 assert.equal((await call(execution.broker.token,root)).status,403);
 assert.equal((await call(token,root+'/deploy-now','POST',{})).status,403);
 assert.equal((await call(token,root+'/'+reviewId+'/approve','POST',{})).status,403);
 assert.equal((await call(token,root,'POST',{...revision,branch:'main'})).status,403);
 assert.equal((await call(token,root+'/'+'d'.repeat(32))).status,403);
 const approvals=repositoryServiceFetch(new Request(origin.replace('native-review','commands'),{method:'POST',headers:{authorization:'Bearer '+token},body:'{}'}),f.env);
 assert.equal((await approvals).status,403);
 assert.deepEqual(await (await call(token,root)).json(),[revision]);
 assert.equal((await call(token,root,'POST',{...revision,title:'Fixture',approvedBy:'forged',parentId:'untrusted'})).status,201);
 assert.deepEqual(calls.filter(([method])=>method==='POST'),[['POST','/reviews']]);
 const parentReview={id:'1'.repeat(32),head:revision.base};
 let current={...parentReview,status:'open'},submitted;
 f.env.CABINITRON_REVIEWS={async fetch(req){
   if(req.method==='POST'){submitted=await req.json();return Response.json({...revision,parentId:submitted.parentId},{status:201});}
   assert.equal(new URL(req.url).pathname,'/reviews/'+parentReview.id);
   return Response.json({revision:current});
 }};
 const childAssignment={...assignment,repositoryAuthority:{...authority,parentReview}};
 const childConfig=await prepareRepositoryExecution(f.env,'cabinitron',childAssignment);
 assert.deepEqual(childConfig.parentReview,parentReview);
 const childToken=await issueRepositoryCapability(f.env,{...childAssignment,purpose:cabinitronReviewPurpose,reviewBranch:branch});
 assert.equal((await call(childToken,root,'POST',{...revision,parentId:reviewId})).status,403);
 assert.equal((await call(childToken,root,'POST',{...revision,parentId:parentReview.id,base:revision.head})).status,403);
 assert.equal(submitted,undefined);
 assert.equal((await call(childToken,root,'POST',{...revision,parentId:parentReview.id})).status,201);
 assert.equal(submitted.parentId,parentReview.id);
 current={...current,status:'closed'};
 await assert.rejects(prepareRepositoryExecution(f.env,'cabinitron',childAssignment),/cabinitron_parent_changed/);
 assert.equal((await call(childToken,root,'POST',{...revision,parentId:parentReview.id})).status,403);
});

test('registration enforces administrators, provider enrollment, concurrent edits, and a pinned task authority',async t=>{
 const {env,sql}=fixture(t),operator='operator@from-trees.com',admin='admin@from-trees.com';
 env.REPOSITORY_ADMIN_EMAILS=admin;
 env.CODEX_RUNTIME={repositoryCatalog:()=>repositoryCatalog(env),
   validateRepositoryRegistration:settings=>validateRepositoryRegistration(env,settings,async (url,options)=>{
     assert.equal(options.headers.authorization,'Bearer reader-secret');
     assert.match(url,/^https:\/\/api\.github\.com\/repos\/example\/project(?:\/git\/ref\/heads\/release)?$/);
     return Response.json({full_name:'example/project'});
   })};
 const settings={binding:'example',repository:'example/project',credentialBinding:'protected:example',
   ref:'main',executionTimeoutMs:90000,version:0};
 const call=(email,method,body,taskChoices)=>repositoryAdministration(email,method,body,env,taskChoices);
 assert.equal((await call('external@example.org','GET')).status,403);
 assert.equal((await call(operator,'POST',settings)).status,403);
 assert.equal((await call(admin,'POST',{...settings,token:'must-never-store'})).status,400);
 assert.equal((await call(admin,'POST',{...settings,codexEnvironment:'https://evil.example/codex/test'})).status,400);
 assert.equal((await call(admin,'POST',{...settings,repository:'another/project'})).status,422);
 const baseline=await call(operator,'GET');
 assert.equal(baseline.headers.get('cache-control'),'no-store');
 const catalog=await baseline.json();
 assert.equal(catalog.canManage,false);
 assert.equal(catalog.repositories[0].version,0);
 for(const secret of ['publisher-secret','reader-secret','operator-cookie','private-store-secret'])assert.ok(!JSON.stringify(catalog).includes(secret));
 const writes=await Promise.all([call(admin,'POST',settings),call(admin,'POST',settings)]);
 assert.deepEqual(writes.map(result=>result.status).sort(),[201,409]);
 const effective=await repositoryRegistrationEnv(env,'example');
 const authority=repositoryCapabilities(effective,'example').repositoryAuthority;
 // Metadata-only edits preserve legacy attempts that predate authority pins.
 assert.equal((await prepareRepositoryExecution(effective,'example',claims)).source.ref,'main');
 const execution=await prepareRepositoryExecution(effective,'example',{...claims,repositoryAuthority:authority});
 assert.equal(execution.executionTimeoutMs,90000);
 const signed=await verifyRepositoryCapability(effective,execution.broker.token);
 assert.equal(execution.capabilityExpiresAtMs,signed.expires*1000);
 assert.equal((await call(admin,'POST',{...settings,version:1,credentialBinding:'github-app'})).status,409);
 assert.equal((await call(admin,'POST',{...settings,version:1,ref:'release'})).status,200);
 const updated=await repositoryRegistrationEnv(env,'example');
 await assert.rejects(prepareRepositoryExecution(updated,'example',claims),/repository_task_authority_changed/);
 await assert.rejects(verifyRepositoryCapability(updated,execution.broker.token),/repository_task_authority_changed/);
 assert.deepEqual((await (await call(operator,'GET',null,true)).json()).repositories,
   [{binding:'example',repository:'example/project',ref:'release'}]);
 assert.deepEqual(sql.prepare('SELECT actor_email,version FROM repository_registration_audit ORDER BY version').all().map(row=>({...row})),
   [{actor_email:admin,version:1},{actor_email:admin,version:2}]);
});

test('new GitHub alias uses the repository owner’s installation and revokes validation credentials',async t=>{
 const {env}=fixture(t),calls=[];
 const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
 const key=privateKey.export({type:'pkcs8',format:'pem'});
 Object.assign(env,{GITHUB_APP_ID:'123',GITHUB_APP_INSTALLATION_ID:'456',GITHUB_APP_PRIVATE_KEY:key,
   GITHUB_APPS_BY_OWNER_JSON:JSON.stringify({example:{appId:'789',privateKey:key}})});
 const permissions={contents:'write',pull_requests:'write',issues:'write'};
 const settings={binding:'new-project',repository:'example/new-project',credentialBinding:'github-app',
   ref:'releases/stable',executionTimeoutMs:80000,version:0};
 const fetchImpl=async(url,options)=>{
   calls.push([url,options.method??'GET']);
   assert.equal(options.redirect,'manual');
   if(url.endsWith('/installation')||options.method==='POST'){
     const jwt=options.headers.authorization.slice(7);
     assert.equal(JSON.parse(Buffer.from(jwt.split('.')[1],'base64url')).iss,url.includes('/other/')?'123':'789');
   }
   if(url.endsWith('/installation'))return Response.json({id:555,account:{login:'example'},permissions});
   if(options.method==='POST'){
     assert.deepEqual(JSON.parse(options.body),{repositories:['new-project'],permissions});
     return Response.json({token:'temporary-scoped-validation'});
   }
   assert.equal(options.headers.authorization,'Bearer temporary-scoped-validation');
   if(options.method==='DELETE')return new Response(null,{status:204});
   return Response.json({full_name:'example/new-project'});
 };
 assert.deepEqual(await validateRepositoryRegistration(env,settings,fetchImpl),{ok:true});
 assert.deepEqual(calls,[
   ['https://api.github.com/repos/example/new-project/installation','GET'],
   ['https://api.github.com/app/installations/555/access_tokens','POST'],
   ['https://api.github.com/repos/example/new-project','GET'],
   ['https://api.github.com/repos/example/new-project/git/ref/heads/releases/stable','GET'],
   ['https://api.github.com/installation/token','DELETE'],
 ]);
 calls.length=0;
 assert.equal((await validateRepositoryRegistration(env,{...settings,repository:'other/new-project'},fetchImpl)).ok,false);
 assert.equal(calls.length,1);
 assert.equal((await validateRepositoryRegistration(env,{...settings,binding:'cabinitron'},fetchImpl)).ok,false);
});

test('GitHub metadata lists recent check names and active workflows with only read access',async t=>{
 const {env}=fixture(t);
 const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
 env.GITHUB_APP_ID='123';
 env.GITHUB_APP_PRIVATE_KEY=privateKey.export({type:'pkcs8',format:'pem'});
 const target={repository:'example/project',ref:'main',credentialBinding:'github-app'};
 const request=async(url,options)=>{
   if(url.endsWith('/installation'))return Response.json({id:555,account:{login:'example'},app_slug:'publisher',
     permissions:{contents:'write',pull_requests:'write',checks:'read',actions:'read'}});
   if(options.method==='POST'){
     assert.deepEqual(JSON.parse(options.body),{repositories:['project'],
       permissions:{contents:'read',pull_requests:'read',checks:'read',actions:'read'}});
     return Response.json({token:'metadata-only'});
   }
   assert.equal(options.headers.authorization,'Bearer metadata-only');
   if(options.method==='DELETE')return new Response(null,{status:204});
   if(url.includes('/git/ref/heads/'))return Response.json({object:{sha:'a'.repeat(40)}});
   if(url.includes('/pulls?'))return Response.json([{head:{sha:'b'.repeat(40)}}]);
   if(url.includes('/check-runs'))return Response.json({check_runs:[{name:url.includes('b'.repeat(40))?'pr-only':'verify'}]});
   if(url.includes('/actions/workflows'))return Response.json({total_count:2,workflows:[{name:'Publish catalog',state:'active'},{name:'Old workflow',state:'disabled_manually'}]});
   return new Response(null,{status:403});
 };
 assert.deepEqual(await discoverRepositoryTrackingOptions(env,target,request),
   {ok:true,checks:['pr-only','verify'],workflows:['Publish catalog'],checksAvailable:true,workflowsAvailable:true,
     setupUrl:'https://github.com/apps/publisher/installations/new'});
 const publicOptions=await discoverRepositoryTrackingOptions(env,target,async(url,options)=>{
   if(url.endsWith('/app'))return Response.json({slug:'publisher',public:false,owner:{login:'somebody'}});
   if(url.endsWith('/installation'))return new Response(null,{status:404});
   assert.equal(options.headers.authorization,undefined);
   if(url.endsWith('/repos/example/project'))return Response.json({full_name:target.repository,private:false});
   if(url.includes('/actions/workflows'))return Response.json({total_count:1,workflows:[{name:'Publish catalog',state:'active'}]});
   return new Response(null,{status:404});
 });
 assert.equal(publicOptions.ok,true);
 assert.deepEqual(publicOptions.workflows,['Publish catalog']);
 assert.match(publicOptions.setupMessage,/private to somebody/);
 const access=await discoverRepositoryTrackingOptions(env,target,async(url)=>{
   if(url.endsWith('/orgs/example/installation'))return Response.json({id:555,account:{login:'example'},html_url:'https://github.com/organizations/example/settings/installations/555'});
   return new Response(null,{status:404});
 });
 assert.match(access.message,/installed on example but does not have access/);
 assert.equal(access.setupUrl,'https://github.com/organizations/example/settings/installations/555');
});

test('Artifacts registrations keep the protected source and require broker enrollment',async t=>{
 const {env,config}=fixture(t),repository='example/project';
 const remote='https://'+'f'.repeat(32)+'.artifacts.cloudflare.net/git/'+repository+'.git';
 env.REPOSITORY_PROVIDERS_JSON=JSON.stringify({protected_source:{
   source:{adapter:'artifacts',repository,ref:'main'},remote,store:config.store,
   origin:'https://review.example',session:'secret-native-review-session',
 }});
 const settings={binding:'artifacts-alias',repository,credentialBinding:'protected:protected_source',
   ref:'main',executionTimeoutMs:90000,version:0};
 assert.equal((await validateRepositoryRegistration(env,settings)).ok,false);
 env.ARTIFACTS_BROKER={allows:async requested=>requested===repository};
 assert.deepEqual(await validateRepositoryRegistration(env,settings),{ok:true});
 assert.equal((await validateRepositoryRegistration(env,{...settings,repository:'example/other'})).ok,false);
 assert.equal((await validateRepositoryRegistration(env,{...settings,ref:'develop'})).ok,false);
 const managed={...env,repositoryRegistration:settings};
 const authority=repositoryCapabilities(managed,settings.binding).repositoryAuthority;
 const execution=await prepareRepositoryExecution(managed,settings.binding,{...claims,repositoryAuthority:authority});
 assert.equal(execution.remote,remote);
 assert.equal(execution.reviewOrigin,'https://review.example');
 assert.equal(execution.artifactsCredential,true);
 assert.ok(!JSON.stringify(execution).includes('secret-native-review-session'));
});


test('only the FTOPS implementation binding receives its local migration baseline',async t=>{
 const f=fixture(t),source={adapter:'github',repository:'noahpeters/ftops',ref:'main'};
 const config={...f.config,source,remote:'https://github.com/noahpeters/ftops.git'};
 const task={...claims,localBaseline:true};
 f.env.REPOSITORY_PROVIDERS_JSON=JSON.stringify({ftops:config,alias:config});
 assert.equal((await prepareRepositoryExecution(f.env,'ftops',task)).localBaseline,true);
 assert.equal((await prepareRepositoryExecution(f.env,'alias',task)).localBaseline,undefined);
 f.env.REPOSITORY_PROVIDERS_JSON=JSON.stringify({ftops:f.config});
 assert.equal((await prepareRepositoryExecution(f.env,'ftops',task)).localBaseline,undefined);
 f.env.REPOSITORY_PROVIDERS_JSON=JSON.stringify({ftops:{...config,readOnlyDiagnostic:true}});
 assert.equal((await prepareRepositoryExecution(f.env,'ftops',{...task,readOnlyDiagnostic:true})).localBaseline,undefined);
});

test('new implementation repositories inherit npm access and diagnostics retain their execution profile',async t=>{
 const f=fixture(t);
 // An arbitrary new binding exercises the default without a repository-specific enrollment.
 f.env.REPOSITORY_PROVIDERS_JSON=JSON.stringify({new_project:f.config,diagnostic:{...f.config,readOnlyDiagnostic:true}});
 const implementation=await prepareRepositoryExecution(f.env,'new_project',claims);
 assert.equal(implementation.packageRegistry,'npm');
 const diagnostic=await prepareRepositoryExecution(f.env,'diagnostic',{...claims,readOnlyDiagnostic:true,packageRegistry:'npm'});
 assert.equal(diagnostic.packageRegistry,undefined);
 await assert.rejects(prepareRepositoryExecution(f.env,'not_registered',claims));
});

test('read-only worker confirms the recorded PR, target, checks, and exact deployment without a runner',async t=>{
  const {observeRecordedGithubReview}=await import('../src/repository-service.mjs');
  const f=fixture(t),sha='a'.repeat(40),merged='b'.repeat(40);
  const config={...f.config,requiredChecks:['verify'],requiredDeploymentWorkflows:['CI']};
  const env={...f.env,REPOSITORY_PROVIDERS_JSON:JSON.stringify({example:config})};
  const receipt={taskId:'task',changeId:'task',adapter:'github',repository:'example/project',targetRef:'main',
    review:{id:'173',url:'https://github.com/example/project/pull/173',revision:sha}};
  const input={taskId:'task',publication:receipt};
  let row={number:173,state:'closed',merged:true,merge_commit_sha:merged,html_url:receipt.review.url,
    head:{sha,repo:{full_name:'example/project'}},base:{ref:'main',repo:{full_name:'example/project'}}};
  let deploymentSha=merged;
  const read=async(url,init)=>{
    assert.equal(init.method??'GET','GET');
    assert.equal(new URL(url).hostname,'api.github.com');
    if(url.endsWith('/pulls/173'))return Response.json(row);
    if(url.endsWith('/status'))return Response.json({sha,statuses:[],state:'pending'});
    if(url.includes('/check-runs?'))return Response.json({total_count:1,check_runs:[{name:'verify',head_sha:sha,status:'completed',conclusion:'success'}]});
    assert.ok(url.includes('/actions/runs?head_sha='+merged));
    return Response.json({total_count:1,workflow_runs:[{id:1,name:'CI',head_sha:deploymentSha,event:'push',status:'completed',conclusion:'success'}]});
  };
  const result=await observeRecordedGithubReview(env,'example',input,read);
  assert.equal(result.review.state,'integrated');assert.equal(result.checks.state,'passed');
  assert.deepEqual(result.deployment,{state:'succeeded',revision:merged});
  deploymentSha=sha;assert.equal((await observeRecordedGithubReview(env,'example',input,read)).deployment.state,'unknown');
  row={...row,base:{...row.base,ref:'other'}};
  await assert.rejects(observeRecordedGithubReview(env,'example',input,read),/provider_review_mismatch/);
  await assert.rejects(observeRecordedGithubReview(env,'example',{...input,taskId:'other'},read));
});

test('read-only observation tracks conflict resolution on the original open PR branch only with ancestry proof',async t=>{
  const {observeRecordedGithubReview}=await import('../src/repository-service.mjs');
  const f=fixture(t),base='a'.repeat(40),head='b'.repeat(40),branch='codex/metis-task';
  const pub={taskId:'task',changeId:'task',adapter:'github',repository:'example/project',targetRef:'main',
    review:{id:'173',url:'https://github.com/example/project/pull/173',revision:base,branch}};
  const row={number:173,html_url:pub.review.url,state:'open',merged:false,head:{ref:branch,sha:head,repo:{full_name:pub.repository}},
    base:{ref:'main',repo:{full_name:pub.repository}}};
  let ancestor=base;
  const read=async url=>url.endsWith('/pulls/173')?Response.json(row):
    url.includes('/compare/'+base+'...'+head+'?')?Response.json({status:'ahead',merge_base_commit:{sha:ancestor}}):new Response(null,{status:404});
  const observe=()=>observeRecordedGithubReview(f.env,'example',{taskId:'task',publication:pub},read);
  assert.equal((await observe()).review.state,'open');
  ancestor=head;await assert.rejects(observe(),/review_head_moved/);
  ancestor=base;row.head.ref='unrelated';await assert.rejects(observe(),/review_head_moved/);
});

test('rework dispatch probe reads the pinned review and rejects terminal reviews and moved heads without writes',async t=>{
  const {repositoryReworkStatus}=await import('../src/repository-service.mjs');
  const f=fixture(t),publication={taskId:'logical-task',adapter:'github',repository:'example/project',targetRef:'main',review:{id:'158',revision:'a'.repeat(40)}};
  let row={number:158,html_url:'https://github.com/example/project/pull/158',state:'open',merged:false,head:{sha:'a'.repeat(40),ref:'metis/task',repo:{full_name:'example/project'}},base:{ref:'main',repo:{full_name:'example/project'}}};
  const calls=[],fetchImpl=async(url,options)=>{calls.push({url,method:options?.method??'GET'});return Response.json(row);};
  const input={taskId:'logical-task',publication};
  assert.deepEqual(await repositoryReworkStatus(f.env,'example',input,fetchImpl),{ok:true});
  row={...row,state:'closed'};assert.match((await repositoryReworkStatus(f.env,'example',input,fetchImpl)).blocker,/closed/);
  row={...row,merged:true};assert.match((await repositoryReworkStatus(f.env,'example',input,fetchImpl)).blocker,/merged/);
  row={...row,state:'open',merged:false,head:{...row.head,sha:'b'.repeat(40)}};assert.match((await repositoryReworkStatus(f.env,'example',input,fetchImpl)).blocker,/head or target changed/);
  assert.ok(calls.every(call=>call.method==='GET'&&call.url==='https://api.github.com/repos/example/project/pulls/158'));
  assert.deepEqual(await repositoryReworkStatus(f.env,'example',input,async()=>{throw Error('offline');}),{ok:false});
});

test('a clean conflict resolution pins the original PR, both ancestors, exact checks and final branch tips',async()=>{
  const {verifiedConflictResolution}=await import('../runtime/repositories/conflict-resolution.mjs');
  const {reviewBranchFor}=await import('../src/repository-adapters/branch.mjs');
  const original='a'.repeat(40),head='b'.repeat(40),base='c'.repeat(40),task=crypto.randomUUID();
  const repository='example/project',url='https://github.com/'+repository+'/pull/43',branch=await reviewBranchFor(task);
  const pub={changeId:task,review:{id:'43',url,revision:original}},config={source:{repository,ref:'main'},requiredChecks:['verify']};
  const row={number:43,html_url:url,state:'open',merged:false,draft:false,mergeable:true,
    base:{sha:base,ref:'main',repo:{full_name:repository}},head:{sha:head,ref:branch,repo:{full_name:repository}}};
  let missingAncestor=null,conclusion='success',target=base,finalRow=row;
  const api={async request(path){
    if(path.includes('/compare/')){
      const ancestor=path.split('/compare/')[1].split('...')[0];
      assert.ok([base,original].includes(ancestor));return {status:ancestor===missingAncestor?'diverged':'ahead',merge_base_commit:{sha:ancestor}};
    }
    if(path.includes('/check-runs'))return {total_count:1,check_runs:[{head_sha:head,name:'verify',status:'completed',conclusion}]};
    if(path.includes('/status?'))return {sha:head,total_count:0,statuses:[]};
    if(path.endsWith('/pulls/43'))return finalRow;
    assert.ok(path.endsWith('/git/ref/heads/main'));return {ref:'refs/heads/main',object:{type:'commit',sha:target}};
  }};
  const check=(r=row)=>verifiedConflictResolution(api,config,pub,r);
  assert.equal((await check()).resolution.head,head);
  for(missingAncestor of [original,base])assert.equal(await check(),null);
  missingAncestor=null;
  for(conclusion of ['failure','skipped','neutral'])assert.equal(await check(),null);
  conclusion='success';target=head;assert.deepEqual(await check(),{wait:'review_checks'});
  target=base;finalRow={...row,head:{...row.head,sha:original}};assert.deepEqual(await check(),{wait:'review_checks'});
  for(const other of [{draft:true},{mergeable:false},{number:44},{head:{...row.head,ref:'other'}},{base:{...row.base,ref:'staging'}}])assert.equal(await check({...row,...other}),null);
});

test('planning recovery requires the enrolled PR, exact head, task and current brief on the same read',async t=>{
  const {inspectPlanningGithubReview}=await import('../src/repository-service.mjs');
  const f=fixture(t),head='a'.repeat(40),merge='b'.repeat(40),number='43',taskId=crypto.randomUUID();
  const settings={binding:'example',repository:'example/project',credentialBinding:'protected:example',ref:'main',
    requiredChecks:['verify'],requiredDeploymentWorkflows:['CI']};
  const env={...f.env,repositoryRegistration:settings},url='https://github.com/example/project/pull/43';
  const proof={...settings,taskId,briefSha256:'c'.repeat(64),number,head,url,targetRef:'main'};
  const body='Métis task: https://metis.from-trees.com/tasks/'+taskId+'\nMétis brief SHA-256: '+proof.briefSha256;
  const row={body,draft:false,number:43,state:'open',merged:false,html_url:url,base:{ref:'main',repo:{full_name:settings.repository}},
    head:{sha:head,repo:{full_name:settings.repository}}};
  let overrides={},deploymentHead=merge;
  const read=async(url,init)=>{
    assert.equal(init.method??'GET','GET');
    if(url.endsWith('/pulls/43'))return Response.json({...row,...overrides});
    if(url.endsWith('/status'))return Response.json({sha:head,statuses:[],state:'pending'});
    if(url.includes('/check-runs?'))return Response.json({total_count:1,check_runs:[{name:'verify',head_sha:head,status:'completed',conclusion:'success'}]});
    assert.ok(url.includes('/actions/runs?head_sha='+merge));
    return Response.json({total_count:1,workflow_runs:[{id:2,name:'CI',head_sha:deploymentHead,event:'push',status:'completed',conclusion:'success'}]});
  };
  const inspect=()=>inspectPlanningGithubReview(env,'example',proof,read);
  assert.deepEqual(await inspect(),{state:'in_review',checks:'passed'});
  for(overrides of [{draft:true},{body:''},{body:body.replace(taskId,taskId+'1')},{body:body.replace(proof.briefSha256,'d'.repeat(64))},
    {head:{...row.head,sha:merge}},{base:{...row.base,ref:'staging'}},{head:{...row.head,repo:{full_name:'fork/project'}}}]){
    assert.deepEqual(await inspect(),{state:'mismatch'});
  }
  overrides={merged:true,state:'closed',merge_commit_sha:merge};
  assert.deepEqual(await inspect(),{state:'deployed',deployedRevision:merge});
  deploymentHead=head;assert.equal((await inspect()).state,'awaiting_deployment');
});
