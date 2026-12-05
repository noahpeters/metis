import {latestAttemptSQL,pendingReworkSQL} from './native-task-board.mjs';
import {validatePublication,validateObservation} from './repository-adapters/contract.mjs';

const eligible=`t.phase='ready' AND t.archived_at IS NULL AND t.planning_run_id IS NULL
  AND t.scheduling_blocker_json IS NULL AND NOT ${pendingReworkSQL}
  AND t.manual_unblocked_attempt_id IS NOT s.id AND a.retry_at IS NULL
  AND s.state='blocked' AND s.error='Cloud runtime: execution_acceptance_ambiguous'
  AND json_extract(s.result_json,'$.runnerRetired')=1
  AND (t.recovered_review_json IS NULL OR (json_extract(t.recovered_review_json,'$.provider')='github'
       AND json_extract(t.recovered_review_json,'$.state')!='deployed'))
  AND json_extract(e.value,'$.state')='completed' AND json_extract(e.value,'$.intent.snapshot.source.adapter')='github'
  AND json_extract(e.value,'$.intent.attemptId')=s.id AND json_extract(e.value,'$.intent.taskId')=t.id
  AND json_type(p.value,'$.receipt')='object'`;
const sources=`FROM native_tasks t JOIN native_task_attempts a ON a.id=${latestAttemptSQL}
  JOIN standalone_tasks s ON s.id=a.id JOIN repository_records e ON e.key='execution:'||a.id
  JOIN repository_records p ON p.key='publication:'||json_extract(e.value,'$.intent.idempotencyKey')`;

// A retired runner's lost response can coexist with a completed, published
// change. Observe the provider without launching a runner or altering its receipt.
export async function observeRetiredGithubReviews(env){
  const {results}=await env.DB.prepare(`SELECT t.id,t.version,t.recovered_review_json,a.id AS attempt,
    a.repository_authority_json,json_extract(t.data_json,'$.repositoryBinding') AS binding,
    json_extract(e.value,'$.intent') AS intent,json_extract(p.value,'$.receipt') AS receipt
    ${sources} WHERE ${eligible} AND COALESCE(t.review_checked_at,0)<=unixepoch()-60
    ORDER BY COALESCE(t.review_checked_at,0),t.id LIMIT 5`).all();
  for(const row of results){
    const claim=await env.DB.prepare('UPDATE native_tasks SET review_checked_at=unixepoch() WHERE id=? AND version=? AND COALESCE(review_checked_at,0)<=unixepoch()-60').bind(row.id,row.version).run();
    if(!claim.meta.changes)continue;
    let review;
    try{
      const intent=JSON.parse(row.intent),pub=JSON.parse(row.receipt);
      validatePublication(pub,intent,['https://github.com']);
      if(pub.changeId!==row.id||pub.review.url!=='https://github.com/'+pub.repository+'/pull/'+pub.review.id||
        !/^\d+$/.test(pub.review.id)||!/^[0-9a-f]{40}$/.test(pub.review.revision))continue;
      const observation=await env.CODEX_RUNTIME.observeRecordedGithubReview(row.binding,{
        taskId:row.id,publication:pub,repositoryAuthority:JSON.parse(row.repository_authority_json??'null'),
      });
      validateObservation(observation,pub);
      if(observation.review.state==='unknown')continue;
      if(observation.review.state==='closed')review=null;
      else{
        const deployed=observation.deployment.state==='succeeded'&&/^[a-f0-9]{40}$/.test(observation.integration.revision);
        review={id:pub.review.url,provider:'github',actor:'Métis publisher',attemptId:row.attempt,
          head:pub.review.revision,base:pub.baseRevision,url:pub.review.url,
          state:deployed?'deployed':observation.integration.state==='integrated'?'awaiting_deployment':'in_review',
          ...(deployed&&{deployedRevision:observation.integration.revision})};
      }
    }catch{continue;}
    const encoded=review?JSON.stringify(review):null;
    if(encoded===row.recovered_review_json)continue;
    await env.DB.batch([
      env.DB.prepare(`UPDATE OR IGNORE native_tasks SET recovered_review_json=?,version=version+1,updated_at=unixepoch()
        WHERE id IN (SELECT t.id ${sources} WHERE t.id=? AND t.version=? AND a.id=? AND ${eligible})`)
        .bind(encoded,row.id,row.version,row.attempt),
      env.DB.prepare(`INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json)
        SELECT ?,?,'recovered_review_observed','scheduler',? WHERE changes()=1`).bind(row.id,row.attempt,encoded??'{"state":"closed"}'),
    ]);
  }
}
