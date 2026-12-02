import {recordNativeRecovery} from './native-recovery.mjs';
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
      await recordNativeRecovery(env,id,{reason:'runtime_receipt_unavailable',evidence:'Workflow transport retries exhausted; reconcile original execution identity',mode:'receipt',recoverable:true});
    });
    throw error;
  }
}
