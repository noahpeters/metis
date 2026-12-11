import {isCabinitron,manifestByteLimit} from '../repositories/cabinitron-cache-contract.mjs';

export async function retrieveCabinitronCache(service,config,task) {
  if(!isCabinitron(config?.source)||task.repositoryOperation||task.executionId)return;
  const start=Date.now();
  let timer;
  try {
    const result=await Promise.race([
      service?.readManifest(),
      new Promise(resolve=>{timer=setTimeout(resolve,3000);}),
    ]);
    const status=result?.status;
    const retrieved={status:['missing','expired','invalid','restored'].includes(status)?status:'unavailable',
      durationMs:Date.now()-start};
    if(Number.isSafeInteger(result?.uploadedAt))retrieved.uploadedAt=result.uploadedAt;
    if(status!=='restored')return retrieved;
    if(typeof result.manifest!=='string'||new TextEncoder().encode(result.manifest).length>manifestByteLimit||
      new TextEncoder().encode(JSON.stringify(result.manifest)).length>700*1024)
      return {...retrieved,status:'invalid'};
    return {...retrieved,manifest:result.manifest,entries:result.entries,runtime:result.runtime,
      node:result.node,pnpm:result.pnpm,workspace:result.workspace};
  }catch {
    return {status:'unavailable',durationMs:Date.now()-start};
  }finally{clearTimeout(timer);}
}
