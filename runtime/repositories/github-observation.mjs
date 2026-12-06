import {unknownObservation} from './http.mjs';
import {check} from './errors.mjs';

export async function observeGithubReview(api,publication,{repository,requiredChecks=[],requiredDeploymentWorkflows=[],verifyTarget=false,taskProof}){
  const observation=unknownObservation(publication);
  check(/^[1-9]\d*$/.test(String(publication.review.id)),'invalid_review_id');
  const base='/repos/'+repository;
  const row=await api.request(base+'/pulls/'+publication.review.id);
  if(verifyTarget)check(String(row.number)===publication.review.id&&row.html_url===publication.review.url&&
    row.base?.ref===publication.targetRef&&row.base?.repo?.full_name===repository&&row.head?.repo?.full_name===repository&&
    ['open','closed'].includes(row.state)&&typeof row.merged==='boolean','provider_review_mismatch');
  const submitted=publication.review.revision;
  if(taskProof){
    const lines=typeof row.body==='string'?row.body.split(/\r?\n/):[];
    check(row.draft===false&&row.head?.sha===submitted&&
      lines.includes('Métis task: https://metis.from-trees.com/tasks/'+taskProof.taskId)&&
      lines.includes('Métis brief SHA-256: '+taskProof.briefSha256),'provider_review_mismatch');
  }
  if(row.head.sha!==submitted){
    // Human conflict resolution can advance the same PR before it merges.
    // Require proof that the PR on the enrolled target retained our commit.
    const openDescendant=row.html_url===publication.review.url&&row.state==='open'&&row.merged===false&&
      typeof publication.review.branch==='string'&&row.head?.ref===publication.review.branch;
    check((row.merged||openDescendant) && String(row.number)===publication.review.id &&
      row.base?.ref===publication.targetRef && row.base?.repo?.full_name===repository &&
      row.head?.repo?.full_name===repository && /^[0-9a-f]{40}$/.test(submitted) &&
      /^[0-9a-f]{40}$/.test(row.head.sha),'review_head_moved');
    const comparison=await api.request(base+'/compare/'+submitted+'...'+row.head.sha+'?per_page=1');
    check(comparison.status==='ahead' && comparison.merge_base_commit?.sha===submitted,'review_head_moved');
  }
  observation.review.state=row.merged?'integrated':row.state==='open'?'open':'closed';
  // Approval/ruleset semantics are not inferred from a list of reviews.
  const status=await api.request(base+'/commits/'+submitted+'/status').catch(()=>null);
  // /check-runs is an object, so query it separately; missing permissions stay unknown.
  const runs=await api.request(base+'/commits/'+submitted+'/check-runs?per_page=100').catch(()=>null);
  if(runs&&Array.isArray(runs.check_runs)&&runs.total_count<=100&&Array.isArray(status?.statuses)&&status.sha===submitted&&runs.check_runs.every(c=>c.head_sha===submitted)){
    const all=runs.check_runs,failed=all.some(c=>c.status==='completed'&&!['success','neutral','skipped'].includes(c.conclusion))||status.state==='failure'||status.state==='error';
    const names=new Set([...all.map(c=>c.name),...status.statuses.map(s=>s.context)]);
    const passed=requiredChecks.length>0&&requiredChecks.every(name=>names.has(name))&&all.every(c=>c.status==='completed'&&['success','neutral','skipped'].includes(c.conclusion))&&(!status.statuses.length||status.state==='success');
    observation.checks={state:failed?'failed':passed?'passed':requiredChecks.length?'pending':'unknown',revision:submitted};
  }
  if(row.merged&&row.merge_commit_sha)observation.integration={state:'integrated',revision:row.merge_commit_sha};else observation.integration={state:'not_integrated',revision:null};
  if(row.merged&&row.merge_commit_sha&&requiredDeploymentWorkflows.length){
    const data=await api.request(base+'/actions/runs?head_sha='+row.merge_commit_sha+'&event=push&per_page=100').catch(()=>null);
    if(data&&data.total_count<=100&&Array.isArray(data.workflow_runs)){
      const runs=requiredDeploymentWorkflows.map(name=>data.workflow_runs.filter(r=>r.head_sha===row.merge_commit_sha&&r.event==='push'&&(r.name===name||r.path===name)).sort((a,b)=>b.id-a.id)[0]);
      if(runs.every(Boolean)){const failed=runs.some(r=>r.status==='completed'&&r.conclusion!=='success');observation.deployment={state:failed?'failed':runs.every(r=>r.status==='completed'&&r.conclusion==='success')?'succeeded':'pending',revision:row.merge_commit_sha};}
    }
  }
  return observation;
}
