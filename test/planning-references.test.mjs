import test from 'node:test';
import assert from 'node:assert/strict';
import {githubSourceLinks} from '../src/planning-source-links.mjs';
import {readPlanningReferences} from '../src/planning-references.mjs';

const url='https://github.com/from-trees/ctron-parametric-object/tree/main/proposals/parametric-folds';
const repository='from-trees/ctron-parametric-object';
const revision='a'.repeat(40);
const content='{"version":2}\n';
const bytes=Buffer.from(content);
const file={path:'schema.json',type:'blob',mode:'100644',size:bytes.length,sha:'blob123'};

test('read-only retrieval pins the source and resolves a private folder without exposing its token',async()=>{
  const paths=[];
  let grants=0,revocations=0;
  const fetchImpl=async(address,options)=>{
    assert.equal(options.redirect,'manual');
    const request=new URL(address);
    assert.equal(request.origin,'https://api.github.com');
    if(options.method==='DELETE'){
      assert.equal(request.pathname,'/installation/token');revocations++;
      return new Response(null,{status:204});
    }
    assert.equal(options.method,undefined);
    if(!options.headers.authorization)return new Response(null,{status:404});
    assert.equal(options.headers.authorization,'Bearer private-test-grant');
    const path=request.pathname.slice(('/repos/'+repository).length);
    paths.push(path);
    const responses={
      '/commits':[{sha:revision,commit:{tree:{sha:'root'}}}],
      '/git/trees/root':{tree:[{path:'proposals',type:'tree',sha:'proposals'}]},
      '/git/trees/proposals':{tree:[{path:'parametric-folds',type:'tree',sha:'folds'}]},
      '/git/trees/folds':{tree:[file]},
      '/git/blobs/blob123':{size:bytes.length,sha:file.sha,encoding:'base64',content:bytes.toString('base64')},
    };
    return Response.json(responses[path]);
  };
  const result=await readPlanningReferences([url],{fetchImpl,authorize:async repo=>{
    assert.equal(repo,repository);grants++;return 'private-test-grant';
  }});
  assert.deepEqual(result,{references:[{url,repository,commit:revision,files:[{path:'proposals/parametric-folds/schema.json',content}]}]});
  assert.equal(grants,1);assert.equal(revocations,1);assert.equal(paths.length,5);
});

test('only linked GitHub sources become snapshots, and an unavailable source cannot produce a partial handoff',async()=>{
  assert.deepEqual(githubSourceLinks(['Use [the proposal]('+url+'), '+url+'#example and https://github.com/o/r/pull/5.']),[url]);
  const result=await readPlanningReferences([url],{authorize:async()=>null,fetchImpl:async()=>new Response(null,{status:404})});
  assert.match(result.error,/resolve the revision/);assert.equal(result.references,undefined);
});
