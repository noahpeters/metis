// The trusted supervisor chooses the repository and deadline. Container
// messages can ask to replace or release the current grant, without supplying
// repository names, task identities, broker addresses or scopes.
const path='http://container/artifacts-credential';
export const artifactsDeliveryHeader='x-metis-artifacts-delivery';

export function startArtifactsDelivery(container,{broker,request},resumeKey) {
  const key=resumeKey??crypto.randomUUID(),headers={[artifactsDeliveryHeader]:key};
  let stopped=false,closed=false,pending,lastClose;
  async function release() {
    closed=true;
    if(lastClose?.kind==='closed')return lastClose;
    try{lastClose=await broker.close(request.taskId);}catch{lastClose={kind:'pending'};}
    return lastClose;
  }
  async function exchange() {
    const response=await container.containerFetch(new Request(path,{headers,signal:AbortSignal.timeout(3000)}));
    if(response.status!==200)return;
    const {id,operation}=await response.json();
    if(typeof id!=='string'||!['issue','close'].includes(operation))return;
    let result;
    if(operation==='close')result=await release();
    else if(stopped||closed)result={kind:'closed'};
    else if(resumeKey)result={kind:'unavailable'}; // Recovery can acknowledge a close, but cannot mint a grant.
    else {
      try{result=await broker.issue(request);}catch{result={kind:'unavailable'};}
    }
    const acknowledgement=await container.containerFetch(new Request(path,{method:'POST',signal:AbortSignal.timeout(3000),
      headers:{...headers,'content-type':'application/json'},body:JSON.stringify({id,result})}));
    if(operation==='close'&&result.kind==='closed'&&acknowledgement.ok)clearInterval(timer);
  }
  const timer=setInterval(()=>{
    if(!pending&&!stopped)pending=exchange().catch(()=>{}).finally(()=>{pending=null;});
  },350);
  async function pause(){
    stopped=true;
    clearInterval(timer);
    await pending;
  }
  return {headers,pause,async finish(){await pause();return release();}};
}
