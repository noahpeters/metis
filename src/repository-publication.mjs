import {recoveryDelay,recoveryPolicy} from './native-recovery.mjs';
export async function executeRepositoryPublication(env,id,attempts=1){
  const job=await env.DB.prepare("SELECT t.archived_at,j.state,j.mode,j.attempt_id,j.retry_at,j.failure_since,j.failures,a.task_id,a.rework_reason,a.repository_authority_json,t.title,t.data_json,s.instructions,s.result_json FROM repository_publication_jobs j JOIN native_task_attempts a ON a.id=j.attempt_id JOIN native_tasks t ON t.id=a.task_id JOIN standalone_tasks s ON s.id=a.id WHERE j.id=?").bind(id).first();
  if(!job||(job.archived_at!==null&&job.mode==='publish')||['completed','blocked'].includes(job.state)||job.retry_at>Math.floor(Date.now()/1000))return;
  const claim=await env.DB.prepare("UPDATE repository_publication_jobs SET state='running' WHERE id=? AND state IN ('queued','running') AND (mode='observe' OR NOT EXISTS (SELECT 1 FROM native_task_attempts a JOIN native_tasks t ON t.id=a.task_id WHERE a.id=repository_publication_jobs.attempt_id AND t.archived_at IS NOT NULL))").bind(id).run();
  if(!claim.meta.changes)return;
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
  }catch{
    // Recover a lost response with the same deduplicated operation identity.
    // Never use queue delivery count as evidence that intervention is needed.
    await planPublicationRecovery(env,id,job);
  }
}
async function planPublicationRecovery(env,id,job){
  const exhausted=job.failure_since!=null&&Math.floor(Date.now()/1000)-job.failure_since>=recoveryPolicy(env).budget;
  await env.DB.batch([
    env.DB.prepare("UPDATE repository_publication_jobs SET state=CASE WHEN ? THEN 'blocked' ELSE state END,retry_at=unixepoch()+?,failure_since=COALESCE(failure_since,unixepoch()),failures=failures+1 WHERE id=? AND state IN ('queued','running')")
      .bind(Number(exhausted),recoveryDelay(env,job.failures),id),
    env.DB.prepare(`INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json)
      SELECT ?,?,?, 'scheduler',json_object('publication_id',?,'reason','Repository operation delivery or receipt unavailable','required_intervention',?,'budget_seconds',?) WHERE changes()=1`)
      .bind(job.task_id,job.attempt_id,exhausted?'publication_recovery_exhausted':'publication_retry_scheduled',id,exhausted?'Restore repository/queue service, then retry publication or refresh review status.':null,recoveryPolicy(env).budget)
  ]);
}
export async function flushRepositoryPublications(env){
  const rows=await env.DB.prepare("SELECT j.*,a.task_id FROM repository_publication_jobs j JOIN native_task_attempts a ON a.id=j.attempt_id JOIN native_tasks t ON t.id=a.task_id WHERE (t.archived_at IS NULL OR j.mode='observe') AND j.state IN ('queued','running') AND (j.retry_at IS NULL OR j.retry_at<=unixepoch()) AND (j.sent_at IS NULL OR j.sent_at<unixepoch()-60) ORDER BY COALESCE(j.sent_at,0),j.created_at,j.rowid LIMIT 10").all();
  for(const row of rows.results){
    try{
      await env.DISPATCH_QUEUE.send({type:'native_repository_publish',taskId:row.id});
      await env.DB.prepare('UPDATE repository_publication_jobs SET sent_at=unixepoch() WHERE id=?').bind(row.id).run();
    }catch{await planPublicationRecovery(env,row.id,row);}
  }
}
