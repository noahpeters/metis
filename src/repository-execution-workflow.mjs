import {planNativeRpcRecovery} from './native-recovery.mjs';
import {executeNativeAttempt} from './native-tasks.mjs';

export async function runRepositoryExecution(env,id,step){
  let slice=0;
  try {
    for(;;slice++){
      // Retry transport with the same slice identity. The Container's durable
      // receipt prevents relaunch if the previous request reached the runner.
      const continuing=await step.do('execute repository slice '+slice,{
        timeout:'30 minutes',retries:{limit:3,delay:'30 seconds',backoff:'exponential'}
      },async()=>await executeNativeAttempt(env,id,1,slice)===true);
      if(!continuing)return;
    }
  } catch(error) {
    // Workflow infrastructure can fail independently of the runner. Recover
    // through the outbox using the same slice identity and bounded RPC policy.
    const claimed=await env.DB.prepare('UPDATE native_task_attempts SET rpc_execution_slice=COALESCE(rpc_execution_slice,?) WHERE id=? AND (rpc_execution_slice IS NULL OR rpc_execution_slice<=?)').bind(slice,id,slice).run();
    if(claimed.meta.changes) {
      const native=await env.DB.prepare('SELECT * FROM native_task_attempts WHERE id=?').bind(id).first();
      await planNativeRpcRecovery(env,native,slice);
    }
    throw error;
  }
}
