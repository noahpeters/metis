// A repeated delivery uses the original Cloudflare Workflow and runner identity.
export async function startExecutionWorkflow(env,id,params={id},recover=false){
  try{await env.REPOSITORY_EXECUTION.create({id,params});}
  catch(error){
    const instance=await env.REPOSITORY_EXECUTION.get(id).catch(()=>null);
    const state=(await instance?.status().catch(()=>null))?.status;
    if(!state||state==='unknown')throw error;
    if(['errored','terminated','complete'].includes(state)){
      if(recover)await instance.restart();
      else if(state!=='complete')throw error;
    }
  }
}
