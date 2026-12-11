import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {retrieveCabinitronCache} from '../runtime/cloud/cabinitron-cache.mjs';
import {initializeCabinitronCache,readCabinitronTelemetry} from '../runtime/repositories/cabinitron-cache.mjs';

const config={source:{adapter:'artifacts',repository:'from-trees/cabinitron'}};
const result=()=>({status:'restored',manifest:JSON.stringify(['src/panel.test.ts','b'.repeat(64),[['f','src/panel.ts']]])+'\n',
  entries:1,uploadedAt:Date.now(),runtime:'test-image',node:process.versions.node,pnpm:'11.19.0',workspace:'/workspace/source'});

test('retrieves only for the authoritative Cabinitron repository and skips observation',async()=>{
  let calls=0;
  const service={readManifest:async()=>{calls++;return result();}};
  assert.equal(await retrieveCabinitronCache(service,{source:{...config.source,adapter:'github'}},{}),undefined);
  assert.equal(await retrieveCabinitronCache(service,config,{repositoryOperation:'observe'}),undefined);
  const caches=await Promise.all(Array.from({length:3},()=>retrieveCabinitronCache(service,config,{})));
  assert.equal(calls,3);
  for(const cache of caches)assert.equal(cache.entries,1);
  assert.equal((await retrieveCabinitronCache({readManifest:()=>{throw Error('private');}},config,{})).status,'unavailable');
});

test('validates manifest age and schema, and keeps incompatible runners on the normal cache path',async t=>{
  const root=await mkdtemp(join(tmpdir(),'metis-test-cache-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for(const [change,status] of [[{manifest:'garbage'},'invalid'],[{uploadedAt:Date.now()-31*86400000},'expired'],[{status:'missing'},'missing']]){
    const cache=await initializeCabinitronCache(true,{...result(),...change},root);
    assert.equal(cache.retrieval.status,status);
    assert.equal(cache.env.CABINITRON_TEST_CACHE_MODE,undefined);
  }
  const cache=await initializeCabinitronCache(true,result(),root);
  assert.equal(cache.retrieval.status,'restored');
  assert.equal(cache.retrieval.entries,1);
  assert(cache.runtimeCompatibilityFailures.includes('image'));
  assert.equal(cache.env.CABINITRON_TEST_CACHE_MODE,undefined);
  assert.equal(await initializeCabinitronCache(false,result(),root),undefined);
});

test('retains bounded numeric execution telemetry and discards unrecognized fields',async t=>{
  const root=await mkdtemp(join(tmpdir(),'metis-test-cache-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const cache=await initializeCabinitronCache(true,result(),root);
  await writeFile(cache.timing,[
    {type:'pipeline-timing',stage:'test-cache-lookup',durationMs:10,testCache:{mode:'reuse',candidates:4,hits:3,manifestStatus:'loaded',secret:'discard'}},
    {type:'pipeline-timing',stage:'test-suite-execution',durationMs:89,files:1},
  ].map(value=>JSON.stringify(value)).join('\n')+'\n');
  assert.deepEqual((await readCabinitronTelemetry(cache)).runs,[
    {kind:'lookup',mode:'reuse',candidates:4,hits:3,misses:1,hitPercent:75,durationMs:10,shared:true},
    {kind:'execution',files:1,durationMs:89},
  ]);
});
