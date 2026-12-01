import {executeNativeAttempt} from './native-tasks.mjs';

export async function runRepositoryExecution(env,id,step){
  try {
    for(let slice=0;;slice++){
      // Retry transport with the same slice identity. The Container's durable
      // receipt prevents relaunch if the previous request reached the runner.
      const continuing=await step.do('execute repository slice '+slice,{
        timeout:'30 minutes',retries:{limit:3,delay:'30 seconds',backoff:'exponential'}
      },async()=>await executeNativeAttempt(env,id,1,slice)===true);
      if(!continuing)return;
    }
  } catch(error) {
    await step.do('record ambiguous repository execution',async()=>{
      await env.DB.prepare("UPDATE standalone_tasks SET state='blocked',error='Cloud runtime receipt unavailable; inspect before retrying',updated_at=unixepoch() WHERE id=? AND state IN ('queued','running')").bind(id).run();
    });
    throw error;
  }
}
