import {checkpointSelectionSQL} from './execution-recovery.mjs';
import {cabinitronRepository} from './repository-adapters/ui-evidence.mjs';

const revision=/^[a-f0-9]{40}$/;
const reviewId=/^[a-f0-9]{32}$/;
const origin='https://cabinitron.com';
const fail=(message,status)=>Response.json({error:{message}},{status});
const boundedPaths=paths=>Array.isArray(paths)&&paths.length>0&&paths.length<=5000&&paths.every(p=>typeof p==='string'&&p.length>0&&p.length<=4096);

const pathDigest=paths=>textDigest(JSON.stringify([...paths].sort()));
export async function textDigest(text){
  const bytes=new TextEncoder().encode(text);
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
}

// Cabinitron expands first-parent mainOrder with reviewed second parents from
// observedHeads. An entry outside that set is unambiguously on the main line.
// Require both entries to be unambiguous when comparing two historical bases.
function verifiedMainBase(state,base,checkpointBase){
  if(state.main===base)return true;
  if(state.mainOrder[0]!==state.main||!Array.isArray(state.observedHeads)||
    state.observedHeads.includes(base)||state.observedHeads.includes(checkpointBase))return false;
  const index=state.mainOrder.indexOf(base);
  return index>=0&&state.mainOrder.indexOf(checkpointBase)>index;
}

// This RPC can only read a native diff and Cabinitron's own production observation.
export async function inspectRecoveredReview(service,{id,head,base,taskId,pathsHash,checkpointBase,briefSha256}){
  if(!reviewId.test(id)||!revision.test(head)||!revision.test(base)||!/^[a-f0-9]{64}$/.test(pathsHash))throw Error('Invalid review identity');
  async function read(path){
    const response=await service.fetch(new Request('https://review.internal/reviews/'+path,{headers:{'X-Review-Actor':'service:metis'},signal:AbortSignal.timeout(12000)}));
    if(!response.ok)throw Error('Native review lookup unavailable');
    return response.json();
  }
  const {revision:row,check,passed,release}=await read(id);
  const files=row?.files?.map(file=>typeof file==='string'?file:file.path);
  if(row?.id!==id||row.head!==head||row.base!==base||!boundedPaths(files)||
    await pathDigest(files)!==pathsHash||
    !row.description?.includes('https://metis.from-trees.com/tasks/'+taskId))return {state:'mismatch'};

  if(briefSha256!==undefined&&(!/^[a-f0-9]{64}$/.test(briefSha256)||
    !row.description.split(/\r?\n/).includes('Métis brief SHA-256: '+briefSha256)))return {state:'mismatch'};

  // At attachment time require a verified path from the reviewed base to current main and membership of the
  // checkpoint in its observed history. mainOrder also contains known second
  // parents of main commits, which are ancestors of that same main.
  if(checkpointBase!==undefined){
    if(!revision.test(checkpointBase)||checkpointBase===base)return {state:'mismatch'};
    const state=await read('state'),age=Date.now()-Date.parse(state?.checkedAt);
    if(!revision.test(state?.main)||state.repositoryError||!(age>=0&&age<120000)||
      !Array.isArray(state.mainOrder)||!state.mainOrder.includes(checkpointBase))return {state:'mismatch'};
    let child=row;
    const visited=new Set([row.id]);
    while(child.base!==checkpointBase&&!verifiedMainBase(state,child.base,checkpointBase)){
      if(!reviewId.test(child.parentId)||visited.has(child.parentId)||visited.size>=16)return {state:'mismatch'};
      const {revision:parent}=await read(child.parentId);
      if(parent?.id!==child.parentId||parent.head!==child.base||!revision.test(parent.base))return {state:'mismatch'};
      // Every edge must refer to the exact active ref or its landed revision.
      const current=['open','approved','landing'].includes(parent.status)&&state.refs?.[parent.branch]===parent.head;
      const landed=parent.status==='landed'&&parent.approvedBy&&state.observedHeads?.includes(parent.head)&&state.included?.[state.main]?.includes(parent.head);
      if(!current&&!landed)return {state:'mismatch'};
      visited.add(parent.id);
      child=parent;
    }
  }

  const exact=check?.output?.commit===head&&check.output.base===base&&check.output.ref==='refs/heads/'+row.branch;
  if(['closed','superseded'].includes(row.status))return {state:'closed'};
  if(exact&&check.output.status==='failed')return {state:'checks_failed'};
  if(row.status!=='landed'||!row.approvedBy||!passed||!exact||check.status!=='complete'||check.output.status!=='passed')return {state:'in_review'};
  if(release?.status==='deployed'&&typeof release.version==='string'&&release.version)return {state:'deployed',deployedRevision:head};
  // Batches deploy their integration commit. Verify that the same commit is on
  // main, contains the reviewed head, and was successfully released by Cabinitron.
  const snapshot=await read('state');
  const main=snapshot?.main,age=Date.now()-Date.parse(snapshot?.checkedAt);
  if(revision.test(main)&&age>=0&&age<120000&&!snapshot.repositoryError&&!snapshot.productionError&&!snapshot.releaseError&&
    snapshot.observedHeads?.includes(head)&&snapshot.included?.[main]?.includes(head)&&
    snapshot.release?.status==='deployed'&&typeof snapshot.release.version==='string'&&snapshot.release.version&&
    snapshot.workers?.length&&snapshot.workers.every(worker=>Array.isArray(worker.versions)&&worker.versions.length&&
      worker.versions.every(version=>version.head===main&&typeof version.id==='string'&&version.id.length>0&&Number.isFinite(version.percentage)&&version.percentage>0)&&
      worker.versions.reduce((total,version)=>total+version.percentage,0)===100)){
    return {state:'deployed',deployedRevision:main};
  }
  return {state:'awaiting_deployment'};
}

const latest="(SELECT a.id FROM native_task_attempts a WHERE a.task_id=t.id ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1)";
// An ordinary unblock requests another pass over the same brief. A revised brief
// or a newer implementation still needs its own evidence.
const sameBriefRetry=`(t.manual_unblocked_attempt_id=s.id AND EXISTS (
  SELECT 1 FROM native_task_history h WHERE h.task_id=t.id AND h.attempt_id=s.id AND h.kind='unblocked'
  AND json_extract(h.evidence_json,'$.instructions_revised')=0)
  AND NOT EXISTS (SELECT 1 FROM native_task_history h WHERE h.task_id=t.id AND h.attempt_id=s.id
  AND h.kind='unblocked' AND json_extract(h.evidence_json,'$.instructions_revised') IS NOT 0))`;
const eligible=`t.archived_at IS NULL AND t.phase='ready'
  AND (t.scheduling_blocker_json IS NULL OR (${sameBriefRetry} AND json_extract(t.scheduling_blocker_json,'$.tag')='blocked: planning'))
  AND json_extract(t.data_json,'$.repositoryBinding')='cabinitron' AND s.state IN ('blocked','failed')
  AND (json_extract(s.result_json,'$.containerStopped')=1 OR json_extract(s.result_json,'$.runnerRetired')=1)
  AND (t.manual_unblocked_attempt_id IS NOT s.id OR ${sameBriefRetry})
  AND NOT EXISTS(SELECT 1 FROM native_task_attempts a WHERE a.id=s.id AND a.retry_at IS NOT NULL)
  AND NOT EXISTS(SELECT 1 FROM native_rework_requests q WHERE q.task_id=t.id AND q.state='queued')`;
// Conflict attempts can stop before writing a new manifest. Reuse the exact
// selector the runner used at admission, bounded at that attempt.
const conflictEligible=`t.archived_at IS NULL AND t.phase='ready' AND t.planning_run_id IS NULL
  AND (t.scheduling_blocker_json IS NULL OR json_extract(t.scheduling_blocker_json,'$.tag')='blocked: planning')
  AND json_extract(t.data_json,'$.repositoryBinding')='cabinitron' AND s.state='blocked'
  AND s.error IN ('Cloud runtime: repository_checkpoint_conflict','Cloud runtime: repository_checkpoint_merge_conflict')
  AND json_extract(s.result_json,'$.containerStopped')=1
  AND NOT EXISTS (SELECT 1 FROM native_task_attempts a WHERE a.id=s.id AND (a.retry_at IS NOT NULL OR a.rework_reason IS NOT NULL))
  AND NOT EXISTS (SELECT 1 FROM native_rework_requests q WHERE q.task_id=t.id AND q.state='queued')
  AND NOT EXISTS (SELECT 1 FROM repository_records latest_source WHERE latest_source.key='execution:'||s.id
    AND (json_type(latest_source.value,'$.changeSet')='object' OR json_type(latest_source.value,'$.previousCheckpoint')='object'))`;
const ambiguousError='Cloud runtime: execution_acceptance_ambiguous';
// A late checkpoint can survive a lost receipt. Only the same retired attempt
// with a saved slice marker can supply its own manifest for a rebased review.
const retiredEligible=`(${eligible}) AND t.planning_run_id IS NULL AND s.error='${ambiguousError}'
  AND json_extract(s.result_json,'$.runnerRetired')=1
  AND s.id=(SELECT (${checkpointSelectionSQL({inclusive:true})}) FROM native_task_attempts current WHERE current.id=s.id)`;
const rebasedEligible=`((${conflictEligible}) OR (${retiredEligible}))`;
// A held task can be restored atomically with an exact review of its *current*
// instructions. The latest stopped attempt must own the checkpoint and both
// credential handoffs must have completed.
const heldEligible=`t.archived_at IS NOT NULL AND t.phase='ready' AND t.recovered_review_json IS NULL
  AND t.planning_run_id IS NULL AND t.manual_unblocked_attempt_id=s.id
  AND json_extract(t.data_json,'$.repositoryBinding')='cabinitron'
  AND s.state='failed' AND s.error='Cloud runtime: execution_timeout'
  AND json_extract(s.result_json,'$.containerStopped')=1 AND json_extract(s.result_json,'$.credentialCheckin')='confirmed'
  AND json_extract(s.result_json,'$.artifactsCredentialRevocation')='confirmed'
  AND NOT EXISTS(SELECT 1 FROM native_task_attempts a WHERE a.id=s.id AND (a.retry_at IS NOT NULL OR a.rework_reason IS NOT NULL))
  AND NOT EXISTS(SELECT 1 FROM native_rework_requests q WHERE q.task_id=t.id AND q.state='queued')
  AND NOT EXISTS(SELECT 1 FROM runtime_active_slices x WHERE x.attempt_id=s.id)
  AND NOT EXISTS(SELECT 1 FROM repository_publication_jobs j WHERE j.attempt_id=s.id AND j.state IN ('queued','running'))`;
async function checkpoint(db,taskId,attemptId,rebased,held,allowed){
  const candidate=rebased&&!held?`(CASE WHEN s.error='${ambiguousError}' THEN s.id ELSE
    (SELECT (${checkpointSelectionSQL()}) FROM native_task_attempts current WHERE current.id=s.id) END)`:'s.id';
  const row=await db.prepare(`SELECT json_extract(r.value,'$.snapshot.revision') AS base,
    json_extract(r.value,'$.snapshot.source.repository') AS repository,json_extract(r.value,'$.snapshot.source.adapter') AS adapter,
    json_extract(r.value,'$.snapshot.source.ref') AS ref,
    COALESCE(json_extract(r.value,'$.changeSet'),json_extract(r.value,'$.previousCheckpoint')) AS changes,substr(r.key,11) AS sourceAttempt
    FROM native_tasks t JOIN standalone_tasks s ON s.id=${latest} JOIN repository_records r ON r.key='execution:'||${candidate}
    WHERE t.id=? AND s.id=? AND ${allowed}`).bind(taskId,attemptId).first();
  if(row?.repository!==cabinitronRepository||row.adapter!=='artifacts'||row.ref!=='main'||!revision.test(row.base))return null;
  const manifest=JSON.parse(row.changes);
  if(manifest?.baseRevision!==row.base||manifest.source?.repository!==row.repository||manifest.source.adapter!=='artifacts'||manifest.source.ref!=='main')return null;
  const paths=manifest.changes?.map(change=>change.path);
  return boundedPaths(paths)?{base:row.base,paths,sourceAttempt:row.sourceAttempt}:null;
}

export async function attachRecoveredReview(env,task,input,actor){
  const {review_id:id,review_head:head,attempt_id:attemptId}=input;
  if(typeof id!=='string'||!reviewId.test(id)||typeof head!=='string'||!revision.test(head)||typeof attemptId!=='string')return fail('Enter the native review ID and its full revision.',400);
  const rebased=input.review_base!==undefined;
  const held=input.restore_with_review===true;
  if(held&&!rebased)return fail('Restoring a held task requires its reviewed base.',400);
  const allowed=held?heldEligible:rebased?rebasedEligible:eligible;
  if(rebased&&!revision.test(input.review_base))return fail('Enter the full reviewed base revision.',400);
  const extra=input.confirmed_extra_paths===undefined?[]:input.confirmed_extra_paths;
  if(!Array.isArray(extra)||extra.length>0&&!boundedPaths(extra))return fail('Enter a list of additional file paths.',400);
  const invalidPath=path=>path.split('/').some(part=>part===''||part==='.'||part==='..')||/[\\\x00-\x1f]/.test(path);
  if(extra.some(invalidPath)||new Set(extra).size!==extra.length)return fail('Enter each additional repository-relative file path exactly once.',400);
  const confirmedExtraPaths=[...extra].sort();
  const existing=JSON.parse(task.recovered_review_json??'null');
  if(existing?.id===id&&existing.head===head&&existing.attemptId===attemptId){
    return (!rebased||existing.base===input.review_base)&&JSON.stringify(existing.confirmedExtraPaths??[])===JSON.stringify(confirmedExtraPaths)
      ? Response.json({id:task.id}):fail('This revision is already attached with a different confirmed file list.',409);
  }
  if(existing?.state==='deployed'||task.version!==input.version)return fail('Refresh this task before attaching a review.',409);
  const source=await checkpoint(env.DB,task.id,attemptId,rebased,held,allowed);
  if(!source)return fail('Recovery requires the latest stopped Cabinitron attempt and its saved change manifest.',409);
  const paths=[...source.paths,...confirmedExtraPaths];
  if(!boundedPaths(paths)||new Set(paths).size!==paths.length)return fail('Additional paths must be distinct from the saved checkpoint paths.',400);
  const expected={base:rebased?input.review_base:source.base,pathsHash:await pathDigest(paths)};
  const provenance=rebased?{checkpointBase:source.base,checkpointAttemptId:source.sourceAttempt,...(held&&{briefSha256:await textDigest(task.instructions),restoredFromArchive:true})}:{};
  let observation;
  try{observation=await env.CODEX_RUNTIME.inspectRecoveredReview({taskId:task.id,id,head,...expected,...provenance});}
  catch{return fail('Cabinitron could not verify this review. Try again when the review service is available.',503);}
  if(!['in_review','awaiting_deployment','deployed'].includes(observation.state))return fail('The native review must match the task link, base, changed paths and submitted revision, with no failed or closed review.',409);
  const receipt={id,head,...expected,...provenance,...(confirmedExtraPaths.length&&{confirmedExtraPaths}),attemptId,actor,url:origin+'/reviews?diff='+id,...observation};
  // D1 checks the eligibility predicate once at the top level. Nesting it in
  // an UPDATE also expands task triggers and exceeds D1's expression-depth limit.
  // Both statements share one transaction, including the durable operator history.
  const evidence=JSON.stringify(receipt);
  const result=await env.DB.batch([
    env.DB.prepare(`INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json)
      SELECT t.id,s.id,'recovered_review_attached',?,? FROM native_tasks t JOIN standalone_tasks s ON s.id=${latest}
      WHERE t.id=? AND t.version=? AND s.id=? AND ${allowed}
      AND NOT EXISTS(SELECT 1 FROM native_tasks other WHERE other.id<>t.id AND json_extract(other.recovered_review_json,'$.id')=?)`)
      .bind(actor,evidence,task.id,input.version,attemptId,id),
    env.DB.prepare(`UPDATE native_tasks SET archived_at=NULL,archived_by=NULL,recovered_review_json=?,review_checked_at=unixepoch(),
      planning_run_id=NULL,planning_retry_at=NULL,scheduling_blocker_json=NULL,scheduling_wait=NULL,version=version+1,updated_at=unixepoch()
      WHERE id=? AND changes()=1`).bind(evidence,task.id)
  ]);
  return result[1].meta.changes?Response.json({id:task.id}):fail('The task changed or this review is already attached elsewhere.',409);
}

export async function refreshRecoveredReviews(env){
  const {results}=await env.DB.prepare(`SELECT id,recovered_review_json FROM native_tasks WHERE recovered_review_json IS NOT NULL AND json_extract(recovered_review_json,'$.provider') IS NOT 'github'
    AND json_extract(recovered_review_json,'$.state')!='deployed' AND review_checked_at<=unixepoch()-60 ORDER BY review_checked_at,id LIMIT 5`).all();
  for(const row of results){
    const old=row.recovered_review_json,receipt=JSON.parse(old);
    // Reserve a polling turn even on outages so one unreachable review cannot starve the rest.
    const claimed=await env.DB.prepare('UPDATE native_tasks SET review_checked_at=unixepoch() WHERE id=? AND recovered_review_json=? AND review_checked_at<=unixepoch()-60').bind(row.id,old).run();
    if(!claimed.meta.changes)continue;
    let observation;
    try{observation=await env.CODEX_RUNTIME.inspectRecoveredReview({taskId:row.id,id:receipt.id,head:receipt.head,base:receipt.base,pathsHash:receipt.pathsHash});}
    catch{continue;}
    if(observation.state===receipt.state)continue;
    const updated={...receipt,...observation};
    await env.DB.batch([
      env.DB.prepare('UPDATE native_tasks SET recovered_review_json=?,version=version+1,updated_at=unixepoch() WHERE id=? AND recovered_review_json=?').bind(JSON.stringify(updated),row.id,old),
      env.DB.prepare("INSERT INTO native_task_history(task_id,attempt_id,kind,actor,evidence_json) SELECT ?,?,'recovered_review_observed','scheduler',? WHERE changes()=1")
        .bind(row.id,receipt.attemptId,JSON.stringify(updated))
    ]);
  }
}
