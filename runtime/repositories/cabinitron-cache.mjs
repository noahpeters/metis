import {mkdir,open,writeFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import {execFile} from 'node:child_process';
import {join,posix} from 'node:path';
import {promisify} from 'node:util';
import {manifestByteLimit} from './cabinitron-cache-contract.mjs';

export {isCabinitron} from './cabinitron-cache-contract.mjs';
const maxAgeMs=30*24*60*60*1000;
const integer=value=>Number.isSafeInteger(value)&&value>=0;
const validPath=file=>typeof file==='string'&&file.length<=4096&&!/[\\\\\u0000-\u001f]/.test(file)&&
  !file.startsWith('/')&&!file.split('/').includes('..')&&posix.normalize(file)===file;

function countManifest(text){
  if(typeof text!=='string'||!text.endsWith('\n')||Buffer.byteLength(text)>manifestByteLimit)return null;
  try{
    const rows=new Set();
    for(const line of text.slice(0,-1).split('\n')){
      const row=JSON.parse(line);
      if(!Array.isArray(row)||row.length!==3)return null;
      const [file,key,inputs]=row;
      if(!validPath(file)||!/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)||rows.has(file)||
        typeof key!=='string'||!/^[a-f0-9]{64}$/.test(key)||!Array.isArray(inputs)||inputs.length>4096||
        !inputs.every(input=>Array.isArray(input)&&input.length===2&&['f','p','d','r'].includes(input[0])&&validPath(input[1])))return null;
      rows.add(file);
    }
    return rows.size;
  }catch{return null;}
}

// The image identity belongs to the runner image build. The remote manifest
// cannot supply it. The regular Debian runner leaves it unset.
async function incompatibleRuntime(cache){
  const failures=[];
  if(!process.env.METIS_CABINITRON_CI_IMAGE||process.env.METIS_CABINITRON_CI_IMAGE!==cache.runtime)
    failures.push('image');
  if(process.platform!=='linux'||process.arch!=='x64')failures.push('platform');
  if(process.versions.node!==cache.node)failures.push('node');
  if(process.getuid?.()!==0)failures.push('user');
  if(cache.workspace!=='/workspace/source')failures.push('workspace');
  if(!failures.length){
    try{
      const {stdout}=await promisify(execFile)('pnpm',['--version'],{timeout:2000});
      if(stdout.trim()!==cache.pnpm)failures.push('pnpm');
    }catch{failures.push('pnpm');}
  }
  return failures;
}

export async function initializeCabinitronCache(enabled,cache,root){
  if(!enabled)return;
  const timing=join(root,'cabinitron-test-timing.ndjson');
  const result={timing,env:{CABINITRON_TIMING_FILE:timing},retrieval:{
    status:['restored','missing','expired','invalid','unavailable'].includes(cache?.status)?cache.status:'unavailable',
    durationMs:integer(cache?.durationMs)?cache.durationMs:null,
    ageMs:integer(cache?.uploadedAt)?Math.max(0,Date.now()-cache.uploadedAt):null,
    entries:null,
  },runtimeCompatibilityFailures:[]};
  if(result.retrieval.status!=='restored')return result;
  if(result.retrieval.ageMs===null||cache.uploadedAt>Date.now())result.retrieval.status='invalid';
  else if(result.retrieval.ageMs>maxAgeMs)result.retrieval.status='expired';
  else {
    result.retrieval.entries=countManifest(cache.manifest);
    if(result.retrieval.entries!==cache.entries||!result.retrieval.entries)result.retrieval.status='invalid';
  }
  if(result.retrieval.status!=='restored')return result;
  result.runtimeCompatibilityFailures=await incompatibleRuntime(cache);
  if(result.runtimeCompatibilityFailures.length)return result;
  const manifest=join(root,'cabinitron-test-file-cache');
  try{
    await writeFile(manifest,cache.manifest,{flag:'wx',mode:0o400});
    // The v3 fingerprint includes absolute PATH elements based on this
    // checkout path. Each container is fenced to a single attempt/slice.
    await mkdir(cache.workspace,{mode:0o700});
    Object.assign(result.env,{CABINITRON_TEST_CACHE_MODE:'reuse',
      CABINITRON_TEST_CACHE_MANIFEST:manifest,CABINITRON_TEST_CACHE_RUNTIME:process.env.METIS_CABINITRON_CI_IMAGE,
      CABINITRON_TEST_CACHE_SCOPE:'affected'});
    result.workspace=cache.workspace;
  }catch{
    result.runtimeCompatibilityFailures.push('workspace_setup');
  }
  return result;
}

export async function readCabinitronTelemetry(cache){
  const runs=[];
  let file;
  try{
    file=await open(cache.timing,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    if(!(await file.stat()).isFile())throw Error('cache_timing_not_file');
    const data=Buffer.alloc(256*1024);
    const {bytesRead}=await file.read(data,0,data.length,0);
    for(const line of data.subarray(0,bytesRead).toString('utf8').split('\n')){
      if(runs.length>=200)break;
      let event;
      try{event=JSON.parse(line);}catch{continue;}
      if(event?.type!=='pipeline-timing'||!integer(event.durationMs))continue;
      if(event.stage==='test-cache-lookup'){
        const {candidates,hits,mode,manifestStatus}=event.testCache??{};
        if(!integer(candidates)||!integer(hits)||hits>candidates||!['reuse','observe','bypass'].includes(mode))continue;
        runs.push({kind:'lookup',mode,candidates,hits,misses:candidates-hits,
          hitPercent:candidates?100*hits/candidates:null,durationMs:event.durationMs,
          shared:['loaded','missing','unreadable'].includes(manifestStatus)});
      }else if(event.stage==='test-suite-execution'&&integer(event.files)){
        runs.push({kind:'execution',files:event.files,durationMs:event.durationMs});
      }
    }
  }catch{}finally{await file?.close().catch(()=>{});}
  return {retrieval:cache.retrieval,runtimeCompatibilityFailures:cache.runtimeCompatibilityFailures,runs};
}
