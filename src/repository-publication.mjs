import {recordNativeRecovery,recordNativeReceipt} from './native-recovery.mjs';
export async function executeRepositoryPublication(env,id,attempts=1){
  const job=await env.DB.prepare("SELECT t.scheduling_state,j.state,j.mode,j.attempt_id,a.task_id,a.rework_reason,a.repository_authority_json,t.title,t.data_json,s.instructions,s.result_json FROM repository_publication_jobs j JOIN native_task_attempts a ON a.id=j.attempt_id JOIN native_tasks t ON t.id=a.task_id JOIN standalone_tasks s ON s.id=a.id WHERE j.id=?").bind(id).first();
  if(!job||job.scheduling_state!=='eligible'||['completed','blocked'].includes(job.state))return;
  await env.DB.prepare("UPDATE repository_publication_jobs SET state='running' WHERE id=? AND state='queued'").bind(id).run();
  try{
    const result=JSON.parse(job.result_json),data=JSON.parse(job.data_json);
    const receipt=await env.CODEX_RUNTIME.execute({taskId:id,repositoryOperation:job.mode,executionId:job.attempt_id,repositoryBinding:result.repository.binding,repositoryAuthority:JSON.parse(job.repository_authority_json??'null'),logicalTaskId:job.task_id,instructions:job.instructions,reworkReason:job.rework_reason??null,review:{title:job.title,description:data.reviewDescription??job.title}});
    if(receipt.state!=='completed'||receipt.result?.taskId!==job.attempt_id||receipt.result.containerStopped!==true)throw Error('Repository publication receipt unavailable');
    if(job.mode==='observe'){
      const previous=result.repository.publication;
      const current=receipt.result.repository?.publication;
      if(current?.state!=='published'||current.receipt?.review?.id!==previous.receipt?.review?.id||
        current.receipt?.review?.revision!==previous.receipt?.review?.revision||
        !current.observation||current.observation.review.state==='unknown')throw Error('Review status unavailable');
      // A later lookup cannot erase an already proven deployment of this revision.
      const priorDeployment=previous.observation?.deployment;
      if(priorDeployment?.state==='succeeded'&&priorDeployment.revision===current.observation.integration.revision)
        current.observation.deployment=priorDeployment;
    }
    result.repository=receipt.result.repository;
    await env.DB.batch([env.DB.prepare('UPDATE standalone_tasks SET result_json=?,updated_at=unixepoch() WHERE id=?').bind(JSON.stringify(result),job.attempt_id),env.DB.prepare("UPDATE repository_publication_jobs SET state='completed' WHERE id=?").bind(id)]);
    await recordNativeReceipt(env,job.attempt_id,receipt);
  }catch{await recordNativeRecovery(env,job.attempt_id,{reason:'publication_receipt_unavailable',evidence:'Review publication or observation receipt unavailable; reconcile the same idempotent job',mode:'publication',recoverable:true});}
}
export async function flushRepositoryPublications(env){
  const rows=await env.DB.prepare("SELECT j.id FROM repository_publication_jobs j JOIN native_task_attempts a ON a.id=j.attempt_id JOIN native_tasks t ON t.id=a.task_id WHERE j.state IN ('queued','running') AND t.scheduling_state='eligible' AND (j.sent_at IS NULL OR j.sent_at<unixepoch()-60) LIMIT 10").all();
  for(const row of rows.results){
    await env.DISPATCH_QUEUE.send({type:'native_repository_publish',taskId:row.id});
    await env.DB.prepare('UPDATE repository_publication_jobs SET sent_at=unixepoch() WHERE id=?').bind(row.id).run();
  }
}
