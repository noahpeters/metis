import {recoveryDelay,recoveryPolicy} from './native-recovery.mjs';
import {latestAttemptSQL} from './native-task-board.mjs';
import {uiEvidenceRequired} from './repository-adapters/ui-evidence.mjs';
import {validateObservation,validatePublication} from './repository-adapters/contract.mjs';

async function recoveryRunId(id, generation) {
  if(!generation)return id;
  const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(id+':'+generation)));
  bytes[6]=(bytes[6]&15)|128;
  bytes[8]=(bytes[8]&63)|128;
  return Array.from(bytes.subarray(0,16),byte=>byte.toString(16).padStart(2,'0')).join('').replace(/^(........)(....)(....)(....)/,'$1-$2-$3-$4-');
}

export async function executeRepositoryPublication(env,id){
  const job=await env.DB.prepare(`SELECT j.state,j.mode,j.attempt_id,j.retry_at,j.failure_since,j.failures,a.task_id,a.rework_reason,a.repository_authority_json,t.title,t.data_json,s.instructions,s.result_json,
    (SELECT json_extract(h.evidence_json,'$.review_number') FROM native_task_history h
      WHERE h.attempt_id=a.id AND h.kind='review_reconciliation_requested' AND json_extract(h.evidence_json,'$.publication_id')=j.id) AS review_number
    FROM repository_publication_jobs j JOIN native_task_attempts a ON a.id=j.attempt_id JOIN native_tasks t ON t.id=a.task_id
    JOIN standalone_tasks s ON s.id=a.id WHERE j.id=? AND a.id=${latestAttemptSQL} AND (t.archived_at IS NULL OR j.mode='observe')`).bind(id).first();
  if(!job||['completed','blocked'].includes(job.state)||job.retry_at>Math.floor(Date.now()/1000))return;
  if(job.state==='queued'){
    const claimed=await env.DB.prepare(`UPDATE repository_publication_jobs SET state='running'
      WHERE id=? AND state='queued' AND failures=? AND EXISTS (
        SELECT 1 FROM native_task_attempts a JOIN native_tasks t ON t.id=a.task_id
        WHERE a.id=repository_publication_jobs.attempt_id AND a.id=${latestAttemptSQL}
          AND (t.archived_at IS NULL OR repository_publication_jobs.mode='observe'))`).bind(id,job.failures).run();
    if(!claimed.meta.changes)return;
  }
  const result=JSON.parse(job.result_json),data=JSON.parse(job.data_json);
  const prior=result.repository.publication;
  const recovering=prior.state==='recovering'||job.mode==='publish'&&prior.reason===uiEvidenceRequired;
  let returned,diagnostic=null;
  try{
    // The publisher can commit the receipt before its execution container
    // disappears. A replay of that container may retain only its lost reply.
    let recorded;
    if(job.mode==='publish'&&job.failures>0){
      const row=await env.DB.prepare(`SELECT json_extract(e.value,'$.intent') AS intent,
        json_extract(p.value,'$.receipt') AS receipt FROM repository_records e
        JOIN repository_records p ON p.key='publication:'||json_extract(e.value,'$.intent.idempotencyKey')
        WHERE e.key=? AND json_extract(e.value,'$.state')='completed'
        AND json_extract(e.value,'$.intent.snapshot.source.adapter')='github'
        AND json_extract(e.value,'$.intent.attemptId')=? AND json_extract(e.value,'$.intent.taskId')=?
        AND json_type(p.value,'$.receipt')='object'`).bind('execution:'+job.attempt_id,job.attempt_id,job.task_id).first();
      if(row){
        diagnostic='recorded_receipt_validation';
        recorded=JSON.parse(row.receipt);
        validatePublication(recorded,JSON.parse(row.intent),['https://github.com']);
      }
    }
    if(recorded){
      diagnostic='recorded_review_provider_read';
      const observation=await env.CODEX_RUNTIME.observeRecordedGithubReview(result.repository.binding,{
        taskId:job.task_id,publication:recorded,repositoryAuthority:JSON.parse(job.repository_authority_json??'null'),
      });
      diagnostic='recorded_review_identity_validation';
      validateObservation(observation,recorded);
      if(observation.review.state==='unknown')throw Error('Recorded review could not be verified');
      returned={...result.repository,canRework:observation.review.state==='open',publication:{state:'published',receipt:recorded,observation}};
    }else{
      const observing=job.mode==='observe';
      const runId=recovering||observing?await recoveryRunId(id,job.failures):id;
      const receipt=await env.CODEX_RUNTIME.execute({
        taskId:runId,repositoryOperation:observing?'observe':job.mode,
        ...(job.mode==='reconcile'?{reviewNumber:job.review_number}:{}),
        executionId:job.attempt_id,repositoryBinding:result.repository.binding,
        repositoryAuthority:JSON.parse(job.repository_authority_json??'null'),logicalTaskId:job.task_id,
        instructions:job.instructions,reworkReason:job.rework_reason??null,review:{title:job.title,description:data.reviewDescription??job.title},
      });
      const intervention={
        publication_execution_not_found:'Restore the original completed change package from repository storage.',
        execution_outcome_unknown:'Restore the original completed change package and verified execution record.',
        repository_binding_not_configured:'Restore the enrolled repository binding and its access, then retry publication.',
        artifacts_credential_broker_unconfigured:'Configure the Artifacts read credential broker for the enrolled repository.',
        artifacts_task_authority_missing:'Use an attempt with verified original Artifacts repository authority.',
        artifacts_task_authority_changed:'Restore the original enrolled Artifacts repository authority.',
        repository_task_authority_changed:'Restore the original enrolled repository and target ref.',
      }[receipt.reason];
      if(receipt.state==='blocked'&&intervention&&!observing) {
        returned={...result.repository,publication:{state:'blocked',reason:receipt.reason,retryable:true,detail:{
          message:'The recovery runner could not open the saved change.',
          evidence:{attemptId:job.attempt_id,code:receipt.reason,previous:prior.detail?.evidence},
          whyAutomationStopped:'The recovery runner has no verified access to the original completed change package.',
          requiredAction:intervention,
        }}};
      }else{
        if(receipt.state!=='completed'||receipt.result?.taskId!==job.attempt_id||receipt.result.containerStopped!==true)throw Error('Repository publication receipt unavailable');
        returned=receipt.result.repository;
        const current=returned?.publication;
        if(!current)throw Error('Publication status unavailable');
        if(observing){
          const expected=prior.receipt;
          if(current.state!=='published'||current.receipt?.review?.id!==expected?.review?.id||
            current.receipt?.review?.revision!==expected?.review?.revision||
            !current.observation||current.observation.review.state==='unknown')throw Error('Review status unavailable');
          // A later lookup cannot erase an already proven deployment of this revision.
          const priorDeployment=prior.observation?.deployment;
          if(priorDeployment?.state==='succeeded'&&priorDeployment.revision===current.observation.integration.revision)
            current.observation.deployment=priorDeployment;
        }
      }
    }
  }catch{
    await planPublicationRecovery(env,id,job,{recovering,diagnostic});
    return;
  }
  result.repository=returned;
  if(returned.publication.state==='recovering'){
    await planPublicationRecovery(env,id,job,{recovering:true,result});
    return;
  }
  await env.DB.batch([
    env.DB.prepare("UPDATE repository_publication_jobs SET state='completed' WHERE id=? AND failures=? AND state='running'").bind(id,job.failures),
    env.DB.prepare('UPDATE standalone_tasks SET result_json=?,updated_at=unixepoch() WHERE id=? AND changes()=1').bind(JSON.stringify(result),job.attempt_id),
  ]);
}

async function planPublicationRecovery(env,id,job,{recovering=false,result,diagnostic=null}={}){
  // Evidence capture is repeatable from the pinned manifest. Back off and keep
  // retrying transient faults. Only a specific external prerequisite stops it.
  const exhausted=!recovering&&job.failure_since!=null&&Math.floor(Date.now()/1000)-job.failure_since>=recoveryPolicy(env).budget;
  await env.DB.batch([
    env.DB.prepare("UPDATE repository_publication_jobs SET state=CASE WHEN ? THEN 'blocked' ELSE state END,retry_at=unixepoch()+?,failure_since=COALESCE(failure_since,unixepoch()),failures=failures+1 WHERE id=? AND failures=? AND state IN ('queued','running')")
      .bind(Number(exhausted),recoveryDelay(env,job.failures),id,job.failures),
    result?env.DB.prepare('UPDATE standalone_tasks SET result_json=?,updated_at=unixepoch() WHERE id=? AND changes()=1').bind(JSON.stringify(result),job.attempt_id)
      :env.DB.prepare(`INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json)
        SELECT ?,?,?, 'scheduler',json_object('publication_id',?,'reason','Repository operation delivery or receipt unavailable','diagnostic',?,'required_intervention',?,'budget_seconds',?) WHERE changes()=1`)
        .bind(job.task_id,job.attempt_id,exhausted?'publication_recovery_exhausted':'publication_retry_scheduled',id,diagnostic,exhausted?'Restore repository/queue service, then retry publication or refresh review status.':null,recoveryPolicy(env).budget),
  ]);
}

export async function scheduleEvidenceRecovery(env){
  // Reconcile after the execution receipt commits, including after restarts.
  // Legacy GitHub false positives need an operator to choose publication or
  // reconciliation with a review already opened outside the publisher.
  const storeOutage=`json_extract(s.result_json,'$.repository.publication.state')='blocked'
    AND json_extract(s.result_json,'$.repository.publication.reason')='repository_store_unavailable'`;
  await env.DB.prepare(`INSERT OR IGNORE INTO repository_publication_jobs(id,attempt_id,mode,retry_at)
    SELECT lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-8'||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6))),s.id,'publish',
      CASE WHEN ${storeOutage} THEN unixepoch()+? END
    FROM native_tasks t JOIN standalone_tasks s ON s.id=${latestAttemptSQL}
    LEFT JOIN repository_records r ON r.key='execution:'||s.id
    WHERE t.archived_at IS NULL AND s.state='completed' AND json_extract(s.result_json,'$.containerStopped')=1
      AND (json_extract(s.result_json,'$.repository.publication.state')='recovering'
        OR (${storeOutage}
          AND json_extract(r.value,'$.state')='completed'
          AND json_extract(r.value,'$.intent.operation')='create'
          AND json_extract(r.value,'$.intent.snapshot.source.adapter')='github'
          AND json_extract(r.value,'$.intent.attemptId')=s.id AND json_extract(r.value,'$.intent.taskId')=t.id
          AND json_extract(r.value,'$.intent.snapshot.revision')=json_extract(s.result_json,'$.repository.publication.detail.evidence.baseRevision')
          AND json_extract(r.value,'$.intent.changeSetDigest')=json_extract(s.result_json,'$.repository.publication.detail.evidence.changeSetDigest')
          AND NOT EXISTS (SELECT 1 FROM repository_publication_jobs past WHERE past.attempt_id=s.id AND past.mode='publish'))
        OR (json_extract(s.result_json,'$.repository.publication.state')='blocked'
          AND json_extract(s.result_json,'$.repository.publication.reason')=?
          AND json_extract(s.result_json,'$.repository.publication.detail') IS NULL
          AND json_extract(r.value,'$.intent.snapshot.source.adapter')='artifacts'))
      AND NOT EXISTS (SELECT 1 FROM repository_publication_jobs j WHERE j.attempt_id=s.id AND j.state IN ('queued','running'))
    ORDER BY s.updated_at,t.rowid LIMIT 10`).bind(recoveryDelay(env,0),uiEvidenceRequired).run();
}

export async function flushRepositoryPublications(env){
  await scheduleEvidenceRecovery(env);
  const rows=await env.DB.prepare(`SELECT j.*,a.task_id, s.result_json FROM repository_publication_jobs j
    JOIN native_task_attempts a ON a.id=j.attempt_id JOIN native_tasks t ON t.id=a.task_id JOIN standalone_tasks s ON s.id=a.id
    WHERE j.attempt_id=${latestAttemptSQL} AND (t.archived_at IS NULL OR j.mode='observe') AND j.state IN ('queued','running')
    AND (j.retry_at IS NULL OR j.retry_at<=unixepoch()) AND (j.sent_at IS NULL OR j.sent_at<unixepoch()-60) ORDER BY COALESCE(j.sent_at,0),j.created_at,j.rowid LIMIT 10`).all();
  for(const row of rows.results){
    try{
      await env.DISPATCH_QUEUE.send({type:'native_repository_publish',taskId:row.id});
      await env.DB.prepare('UPDATE repository_publication_jobs SET sent_at=unixepoch() WHERE id=?').bind(row.id).run();
    }catch{
      const publication=JSON.parse(row.result_json)?.repository?.publication;
      await planPublicationRecovery(env,row.id,row,{recovering:publication?.state==='recovering'||row.mode==='publish'&&publication?.reason===uiEvidenceRequired});
    }
  }
}
