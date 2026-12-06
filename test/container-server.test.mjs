import test from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
test('real container HTTP server exits on SIGTERM and releases its listener',async()=>{
  const child=fork(fileURLToPath(new URL('../runtime/container/server.mjs',import.meta.url)),[],{env:{PATH:process.env.PATH,PORT:'0'},stdio:['ignore','ignore','ignore','ipc']});
  const timeout=setTimeout(()=>child.kill('SIGKILL'),5000);
  try{
    const exited=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
    const {port}=await new Promise((resolve,reject)=>{child.once('message',resolve);child.once('error',reject);child.once('exit',()=>reject(Error('Server exited before listening')));});
    const response=await fetch(`http://127.0.0.1:${port}/health`);assert.equal(response.status,200);assert.deepEqual(await response.json(),{ok:true});
    child.kill('SIGTERM');assert.deepEqual(await exited,{code:0,signal:null});
    await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));
  }finally{clearTimeout(timeout);child.kill('SIGKILL');}
});
test('publisher server exposes no execution route and accepts no second command',async()=>{
  const child=fork(fileURLToPath(new URL('../runtime/container/server.mjs',import.meta.url)),[],{env:{PATH:process.env.PATH,PORT:'0',METIS_PUBLISHER_CONFIG:JSON.stringify({binding:'test'})},stdio:['ignore','ignore','ignore','ipc']});
  const timeout=setTimeout(()=>child.kill('SIGKILL'),5000);
  try{const {port}=await new Promise((resolve,reject)=>{child.once('message',resolve);child.once('error',reject);child.once('exit',()=>reject(Error('Server exited before listening')));});
    assert.equal((await fetch(`http://127.0.0.1:${port}/execute`,{method:'POST',body:'{}'})).status,404);
    const result=await fetch(`http://127.0.0.1:${port}/publish`,{method:'POST',body:'{}'});assert.equal((await result.json()).ok,false);
    assert.equal((await fetch(`http://127.0.0.1:${port}/publish`,{method:'POST',body:'{}'})).status,409);
  }finally{clearTimeout(timeout);const exited=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGTERM');await exited;}
});

test('the real runner starts once and returns the same receipt on repeated matching polls',async()=>{
  const key=crypto.randomUUID();
  const child=fork(fileURLToPath(new URL('../runtime/container/server.mjs',import.meta.url)),[],{env:{PATH:process.env.PATH,PORT:'0',METIS_RUNNER_KEY:key},stdio:['ignore','ignore','ignore','ipc']});
  const timeout=setTimeout(()=>child.kill('SIGKILL'),5000);
  try{
    const {port}=await new Promise((resolve,reject)=>{child.once('message',resolve);child.once('error',reject);child.once('exit',()=>reject(Error('Server exited before listening')));});
    const host=`http://127.0.0.1:${port}`;
    const status=attempt=>fetch(host+'/execution-result',{headers:{'x-metis-attempt':attempt,'x-metis-runner-key':key}});
    assert.equal((await status('fixture')).status,404);
    const request={method:'POST',headers:{'content-type':'application/json','x-metis-execution-mode':'poll','x-metis-runner-key':key},
      body:JSON.stringify({taskId:'fixture',instructions:'Verify',repositoryBinding:'test'})};
    const replies=await Promise.all([fetch(host+'/execute',request),fetch(host+'/execute',request)]);
    assert.deepEqual(replies.map(response=>response.status).sort(),[202,409]);
    assert.equal((await status('other')).status,404);
    const result=await status('fixture');
    assert.equal(result.status,200);
    const value=await result.json();
    assert.equal(value.receipt.reason,'repository_binding_not_configured');
    assert.deepEqual(await (await status('fixture')).json(),value);
  }finally{
    clearTimeout(timeout);
    const exited=new Promise(resolve=>child.once('exit',resolve));
    child.kill('SIGTERM');
    await exited;
  }
});

test('the private credential return atomically fences an unaccepted launch',async()=>{
  const key=crypto.randomUUID();
  const child=fork(fileURLToPath(new URL('../runtime/container/server.mjs',import.meta.url)),[],{
    env:{PATH:process.env.PATH,PORT:'0',METIS_CREDENTIAL_JSON:'synthetic-credential',METIS_RUNNER_KEY:key},
    stdio:['ignore','ignore','ignore','ipc'],
  });
  const timeout=setTimeout(()=>child.kill('SIGKILL'),5000);
  const exited=new Promise(resolve=>child.once('exit',resolve));
  try{
    const {port}=await new Promise((resolve,reject)=>{child.once('message',resolve);child.once('error',reject);child.once('exit',()=>reject(Error('Server exited before listening')));});
    const host=`http://127.0.0.1:${port}`;
    const headers={'x-metis-attempt':'fixture','x-metis-runner-key':key};
    const endpoint=host+'/credential-return';
    assert.equal((await fetch(endpoint,{method:'POST',headers:{'x-metis-attempt':'fixture'}})).status,404);
    assert.equal((await fetch(host+'/credential-update')).status,404);
    const result=await fetch(endpoint,{method:'POST',headers});
    assert.deepEqual(await result.json(),{sequence:0,auth:'synthetic-credential',launchFenced:true});
    assert.equal((await fetch(endpoint,{method:'POST',headers:{...headers,'x-metis-attempt':'other'}})).status,404);
    const lateLaunch=await fetch(host+'/execute',{method:'POST',headers,body:JSON.stringify({taskId:'fixture',instructions:'run'})});
    assert.equal(lateLaunch.status,409);
    assert.deepEqual(await (await fetch(endpoint,{method:'POST',headers})).json(),{sequence:0,auth:'synthetic-credential',launchFenced:true});
  }finally{
    clearTimeout(timeout);
    child.kill('SIGTERM');
    await exited;
  }
});

test('a rollout signal preserves the accepted task credential and receipt until collection',async()=>{
  const key=crypto.randomUUID(),auth='synthetic-credential';
  const child=fork(fileURLToPath(new URL('../runtime/container/server.mjs',import.meta.url)),[],{
    env:{PATH:process.env.PATH,PORT:'0',METIS_CREDENTIAL_JSON:auth,METIS_RUNNER_KEY:key},stdio:['ignore','ignore','ignore','ipc'],
  });
  const exited=new Promise(resolve=>child.once('exit',resolve));
  const timeout=setTimeout(()=>child.kill('SIGKILL'),10000);
  try{
    const {port}=await new Promise((resolve,reject)=>{child.once('message',resolve);child.once('error',reject);});
    const host='http://127.0.0.1:'+port,headers={'x-metis-runner-key':key,'x-metis-attempt':'fixture'};
    const launch={method:'POST',headers:{...headers,'x-metis-execution-mode':'poll'},
      body:JSON.stringify({taskId:'fixture',instructions:'Verify',repositoryBinding:'fixture'})};
    assert.equal((await fetch(host+'/execute',launch)).status,202);
    child.kill('SIGTERM');
    assert.equal((await fetch(host+'/execute',launch)).status,409);
    assert.deepEqual(await (await fetch(host+'/credential-return',{method:'POST',headers})).json(),{sequence:0,auth});
    const value=await (await fetch(host+'/execution-result',{headers})).json();
    assert.equal(value.receipt.reason,'repository_binding_not_configured');
    assert.deepEqual(value.credential,{sequence:0,auth});
    child.kill('SIGTERM');await exited;
  }finally{clearTimeout(timeout);child.kill('SIGKILL');}
});
