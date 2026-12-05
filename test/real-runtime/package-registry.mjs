import assert from 'node:assert/strict';
import { installRepositoryDependencies } from '../../runtime/repositories/dependencies.mjs';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { npmRegistrySandboxOverrides } from '../../runtime/container/execute.mjs';

const playwrightPath=createRequire(import.meta.url).resolve('playwright');
const root=mkdtempSync(join(tmpdir(),'metis-registry-'));
const [initial,restored,pnpmInitial,pnpmRestored]=['initial','restored','pnpm-initial','pnpm-restored'].map(name=>join(root,name));
const npmOptions='--no-audit --no-fund --fetch-retries=0 --fetch-timeout=15000';

function run(cwd,commands,pnpmStore){
  const home=mkdtempSync(join(root,'home-'));
  const overrides=[...npmRegistrySandboxOverrides,'projects.'+JSON.stringify(cwd)+'.trust_level="untrusted"'];
  const args=['sandbox','--permission-profile','metis-npm',...overrides.flatMap(value=>['-c',value]),
    '-C',cwd,'--','/bin/sh','-ceu',commands.join('\n')];
  const result=spawnSync('codex',args,{cwd,env:{
    PATH:process.env.PATH,HOME:home,CODEX_HOME:home,npm_config_cache:join(home,'..','cache-'+cwd.split('/').at(-1)),
    PLAYWRIGHT_BROWSERS_PATH:process.env.PLAYWRIGHT_BROWSERS_PATH,
    ...(pnpmStore?{pnpm_config_store_dir:pnpmStore}:{}),
  },stdio:'inherit',timeout:90000});
  if(result.error)throw result.error;
  if(result.status!==0)throw Error('Pinned CLI registry smoke test failed in '+cwd.split('/').at(-1));
}

const assertVersion=version=>'node -e \'require("node:assert/strict").equal(require("is-number/package.json").version,"'+version+'")\'';

try{
  mkdirSync(initial);mkdirSync(restored);
  assert.equal(await installRepositoryDependencies(initial),null);
  writeFileSync(join(initial,'package.json'),'{invalid');
  assert.equal((await installRepositoryDependencies(initial)).ok,false);
  writeFileSync(join(initial,'package.json'),JSON.stringify({name:'metis-registry-test',version:'1.0.0',private:true}));
  writeFileSync(join(initial,'assert-proxy.cjs'),`
    const assert=require('node:assert/strict');
    const http=require('node:http');
    const proxy=new URL(process.env.HTTPS_PROXY);
    for(const target of ['example.com:443','127.0.0.1:8080']){
      const request=http.request({
        hostname:proxy.hostname,port:proxy.port,method:'CONNECT',path:target,agent:false
      });
      request.once('connect',(response,socket)=>{
        socket.destroy();
        assert.equal(response.statusCode,403,target);
      });
      request.setTimeout(5000,()=>request.destroy(new Error('Timed out testing the proxy')));
      request.end();
    }
  `);
  assert.equal((await installRepositoryDependencies(initial)).ok,true);
  assert.equal(existsSync(join(initial,'package-lock.json')),false);
  run(initial,[
    'npm install --save-exact '+npmOptions+' is-number@6.0.0',
    assertVersion('6.0.0'),
    'npm pkg set dependencies.is-number=7.0.0',
    'npm update '+npmOptions+' is-number',
    assertVersion('7.0.0'),
    'node assert-proxy.cjs',
  ]);

  // A resumed run gets the same manifests in a fresh workspace, without its
  // original node_modules or npm cache.
  for(const file of ['package.json','package-lock.json'])copyFileSync(join(initial,file),join(restored,file));
  writeFileSync(join(restored,'check-browser.cjs'),`
    const assert=require('node:assert/strict');
    const {once}=require('node:events');
    const {createServer}=require('node:http');
    const {chromium}=require(${JSON.stringify(playwrightPath)});
    const isNumber=require('is-number');
    async function check(){
      const server=createServer((_req,res)=>res.end(String(isNumber(7))));
      server.listen(0,'127.0.0.1');
      await once(server,'listening');
      try{
        const browser=await chromium.launch({headless:true});
        try{
          const page=await browser.newPage();
          await page.goto('http://127.0.0.1:'+server.address().port+'/');
          assert.equal(await page.locator('body').innerText(),'true');
        }finally{await browser.close();}
      }finally{server.close();}
    }
    check().catch(error=>{ console.error(error); process.exitCode=1; });
  `);
  assert.equal((await installRepositoryDependencies(restored)).ok,true);
  run(restored,[assertVersion('7.0.0'),'node check-browser.cjs']);
  mkdirSync(pnpmInitial);mkdirSync(pnpmRestored);
  writeFileSync(join(pnpmInitial,'package.json'),JSON.stringify({
    name:'metis-pnpm-test',version:'1.0.0',private:true,
    dependencies:{'is-number':'7.0.0'},
    scripts:{check:'node -e \'require("node:assert/strict").equal(require("is-number")(7), true)\''},
  }));
  run(pnpmInitial,['pnpm install --lockfile-only']);
  for(const file of ['package.json','pnpm-lock.yaml'])copyFileSync(join(pnpmInitial,file),join(pnpmRestored,file));
  const pnpmStore=join(root,'pnpm-store');
  assert.equal((await installRepositoryDependencies(pnpmRestored,{pnpmStore})).ok,true);
  run(pnpmRestored,['pnpm run check'],pnpmStore);
  console.log('Pinned CLI installed npm and pnpm packages, denied other hosts, and rebuilt dependencies for checks.');
}finally{rmSync(root,{recursive:true,force:true});}
