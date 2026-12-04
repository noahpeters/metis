import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {startArtifactsDelivery,artifactsDeliveryHeader} from '../runtime/cloud/artifacts-delivery.mjs';
import {createArtifactsInbox} from '../runtime/repositories/artifacts-auth.mjs';
import {runRepositoryTask} from '../runtime/repositories/run.mjs';
import {sha256} from '../runtime/repositories/store.mjs';

import {executionCredentialRequests} from '../runtime/cloud/credential-checkout.mjs';

test('closing the first repository grant permits a new grant only for a distinct continuation',async()=>{
  const base={taskId:crypto.randomUUID()},config={artifactsCredential:true,source:{repository:'default/synthetic'}};
  const closed=new Set();
  const issue=request=>closed.has(request.taskId)?'closed':'granted';
  const first=await executionCredentialRequests({...base,executionSlice:0},config);
  assert.equal(first.artifactsRequest.taskId,base.taskId);
  assert.equal(issue(first.artifactsRequest),'granted');
  closed.add(first.artifactsRequest.taskId);
  assert.equal(issue((await executionCredentialRequests(base,config)).artifactsRequest),'closed');
  const next=await executionCredentialRequests({...base,executionSlice:1},config);
  assert.notEqual(next.artifactsRequest.taskId,first.artifactsRequest.taskId);
  assert.equal(next.artifactsRequest.taskId,next.requestId);
  assert.equal(next.artifactsRequest.repository,config.source.repository);
  assert.equal(issue(next.artifactsRequest),'granted');
  closed.add(next.artifactsRequest.taskId);
  assert.equal(issue((await executionCredentialRequests({...base,executionSlice:1},config)).artifactsRequest),'closed');
  assert.equal((await executionCredentialRequests({...base,repositoryOperation:'observe'},config)).artifactsRequest,undefined);
});

const remote='https://'+'f'.repeat(32)+'.artifacts.cloudflare.net/git/default/synthetic.git';
const request=()=>({taskId:crypto.randomUUID(),repository:'default/synthetic',deadline:Date.now()+120_000});
const grant=(index,ttl=60_000)=>({kind:'granted',remote,scope:'read',token:'opaque.synthetic'+index+'.version_2~proof',expiresAt:Date.now()+ttl});
function connect() {
  const calls=[],binding=request();
  let inbox;
  const container={async containerFetch(req){
    assert.equal(req.url,'http://container/artifacts-credential');
    const message=inbox?.message(req.method,req.headers.get(artifactsDeliveryHeader),req.method==='POST'?await req.json():undefined);
    return message?Response.json(message):new Response(null,{status:204});
  }};
  const broker={
    async issue(identity){assert.deepEqual(identity,binding);calls.push('issue');return grant(calls.length);},
    async close(id){assert.equal(id,binding.taskId);calls.push('close');return {kind:'closed'};},
  };
  const delivery=startArtifactsDelivery(container,{broker,request:binding});
  inbox=createArtifactsInbox(delivery.headers[artifactsDeliveryHeader],{remote,scope:'read'});
  return {inbox,delivery,broker,calls};
}

test('private delivery rejects other callers and wrong scope, and replaces a grant near expiry',async t=>{
  const {inbox,delivery,broker,calls}=connect();
  t.after(()=>delivery.finish());
  const issue=broker.issue;
  broker.issue=async identity=>({...await issue(identity),scope:'write'});
  const wrongScope=inbox.authorization();
  assert.equal(inbox.message('GET','different-delivery-key'),null);
  await assert.rejects(wrongScope,{code:'artifacts_credential_invalid'});
  broker.issue=async identity=>({...await issue(identity),token:'synthetic-token\r\nInjected: value'});
  await assert.rejects(inbox.authorization(),{code:'artifacts_credential_invalid'});
  broker.issue=async identity=>({...await issue(identity),expiresAt:Date.now()+8000});
  const soon=await inbox.authorization();
  broker.issue=issue;
  assert.notEqual(await inbox.authorization(),soon);
  assert.equal(await inbox.authorization(),'Bearer '+grant(4).token);
  await inbox.close();
  await assert.rejects(inbox.authorization(),{code:'artifacts_credential_session_closed'});
  assert.deepEqual(calls,['issue','issue','issue','issue','close']);
});

test('Artifacts runner stages direct Git privately, retries rejected auth and captures with the grant revoked',async t=>{
  const {inbox,delivery,calls}=connect();
  t.after(()=>delivery.finish());
  const sandbox=await mkdtemp(join(tmpdir(),'metis-artifacts-test-'));
  t.after(()=>rm(sandbox,{recursive:true,force:true}));
  const source=join(sandbox,'source'),bin=join(sandbox,'bin'),log=join(sandbox,'git-calls');
  await mkdir(source);
  await mkdir(bin);
  const git=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  const run=args=>execFileSync(git,args,{cwd:source,stdio:'ignore'});
  run(['init','-b','main']);
  await writeFile(join(source,'README.md'),'fixture source\n');
  run(['add','README.md']);
  run(['-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','fixture']);

  // Map only the fixture's upstream to a local Git repo. The real Git client
  // still does ls-remote, fetch, tree export, and offline capture.
  await writeFile(join(bin,'git'),`#!${process.execPath}
const {appendFileSync}=require('node:fs');
const {spawnSync}=require('node:child_process');
const remote=${JSON.stringify(remote)}, args=process.argv.slice(2), access=args.includes(remote);
const key='http.'+remote+'.extraHeader';
const hasToken=Object.values(process.env).some(value=>value.startsWith('Authorization: Bearer opaque.synthetic'));
if(access){
  if(process.env.GIT_CONFIG_KEY_3!==key||!hasToken||process.env.GIT_CONFIG_VALUE_2!=='false')process.exit(93);
  appendFileSync(${JSON.stringify(log)},'remote\\n');
  if(process.env.GIT_CONFIG_VALUE_3.includes('synthetic1.')){
    process.stderr.write('The requested URL returned error: 401');
    process.exit(128);
  }
}else if(hasToken)process.exit(94);
const result=spawnSync(${JSON.stringify(git)},args.map(value=>value===remote?${JSON.stringify(pathToFileURL(source).href)}:value),
  {env:{...process.env,GIT_ALLOW_PROTOCOL:'file'},stdio:'inherit'});
process.exit(result.status??1);
`,{mode:0o700});
  const originalPath=process.env.PATH,originalGitConfig=process.env.GIT_CONFIG_VALUE_3;
  process.env.PATH=bin+':'+originalPath;
  t.after(()=>{process.env.PATH=originalPath;});

  const records=new Map(),files=new Map();
  const store={
    async lock(_key,callback){return callback();},
    async read(key){return records.get(key);},
    async save(key,value){records.set(key,value);},
    async put(bytes){const digest=sha256(bytes),ref='sha256:'+digest;files.set(ref,bytes);return {ref,sha256:digest};},
    async get(content){return files.get(content.ref);},
  };
  const task={taskId:crypto.randomUUID(),logicalTaskId:crypto.randomUUID(),repositoryBinding:'synthetic',
    instructions:'Verify the fixture',review:{title:'Fixture verification',description:'Exercise Artifacts source staging.'}};
  const config={source:{adapter:'artifacts',repository:'default/synthetic',ref:'main'},remote,artifactsCredential:true,
    broker:{origin:'https://review.example.invalid/commands',token:'fixture-review-capability'},
    reviewOrigin:'https://review.example.invalid'};
  const receipt=await runRepositoryTask(task,'',config,{store,artifactsInbox:inbox,fetchImpl:async (url,{body})=>{
    assert.equal(url,'https://review.example.invalid/commands');
    assert.equal(JSON.parse(body).operation,'publish');
    return Response.json({ok:false,reason:'artifacts_publisher_authentication_unavailable'});
  },async execute(_task,_auth,{workspacePath}){
    assert.deepEqual(calls,['issue','issue','close']);
    assert.equal(await readFile(join(workspacePath,'README.md'),'utf8'),'fixture source\n');
    assert.equal(process.env.GIT_CONFIG_VALUE_3,originalGitConfig);
    await assert.rejects(inbox.authorization(),{code:'artifacts_credential_session_closed'});
    await writeFile(join(workspacePath,'README.md'),'captured without network\n');
    return {state:'completed',result:{}};
  }});
  assert.equal(receipt.state,'completed',receipt.reason);
  assert.equal((await readFile(log,'utf8')).trim().split('\n').length,3);
  const saved=records.get('execution:'+task.taskId);
  assert.equal(saved.intent.changeSet.changes[0].path,'README.md');
  assert.equal(receipt.result.repository.publication.state,'blocked');
  assert.equal(JSON.stringify([...records.values()]).includes('opaque.synthetic'),false);
});

test('supervisor revokes pending Artifacts credentials when the container stops before checkout finishes',async()=>{
  const {inbox,delivery,calls}=connect();
  await inbox.authorization();
  assert.deepEqual(await delivery.finish(),{kind:'closed'});
  assert.deepEqual(calls,['issue','close']);
});
