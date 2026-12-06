import {reviewBranchFor} from '../../src/repository-adapters/branch.mjs';

const revision=/^[0-9a-f]{40}$/;
// Read only. Verify the resolved head and current target again after comparing
// ancestry and checking CI, since either ref can move between GitHub requests.
export async function verifiedConflictResolution(api,config,publication,row){
  const {repository,ref}=config.source;
  const {id,url,revision:original}=publication.review;
  const prefix='/repos/'+repository,head=row.head?.sha,base=row.base?.sha;
  const branch=await reviewBranchFor(publication.changeId);
  const sameReview=p=>String(p.number)===id&&url==='https://github.com/'+repository+'/pull/'+id&&
    p.html_url===url&&p.state==='open'&&p.merged===false&&p.draft===false&&
    p.base?.repo?.full_name===repository&&p.base.ref===ref&&p.base.sha===base&&
    p.head?.repo?.full_name===repository&&p.head.ref===branch&&p.head.sha===head;
  if(!revision.test(original)||!revision.test(base)||!revision.test(head)||!sameReview(row)||
    !config.requiredChecks?.length)return null;
  if(row.mergeable===null)return {wait:'review_checks'};
  if(row.mergeable!==true)return null;
  for(const ancestor of new Set([original,base])){
    if(ancestor===head)continue;
    const comparison=await api.request(prefix+'/compare/'+ancestor+'...'+head+'?per_page=1');
    if(comparison.status!=='ahead'||comparison.merge_base_commit?.sha!==ancestor)return null;
  }
  const [checks,status]=await Promise.all([
    api.request(prefix+'/commits/'+head+'/check-runs?per_page=100'),
    api.request(prefix+'/commits/'+head+'/status?per_page=100'),
  ]);
  if(!Array.isArray(checks.check_runs)||checks.total_count!==checks.check_runs.length||checks.total_count>100||
    !Array.isArray(status.statuses)||status.total_count!==status.statuses.length||status.total_count>100||status.sha!==head||
    checks.check_runs.some(r=>r.head_sha!==head))return {wait:'review_checks'};
  const verdicts=new Map();
  for(const run of checks.check_runs){
    if(config.requiredChecks.includes(run.name)&&run.status==='completed'&&run.conclusion!=='success')return null;
    const passed=run.status==='completed'&&run.conclusion==='success';
    verdicts.set(run.name,passed&&verdicts.get(run.name)!==false);
  }
  for(const check of status.statuses){
    if(config.requiredChecks.includes(check.context)&&['error','failure'].includes(check.state))return null;
    verdicts.set(check.context,check.state==='success'&&verdicts.get(check.context)!==false);
  }
  if(!config.requiredChecks.every(name=>verdicts.get(name)===true))return {wait:'review_checks'};
  const latest=await api.request(prefix+'/pulls/'+id);
  const target=await api.request(prefix+'/git/ref/heads/'+ref.split('/').map(encodeURIComponent).join('/'));
  if(!sameReview(latest)||latest.mergeable!==true||target.ref!=='refs/heads/'+ref||
    target.object?.type!=='commit'||target.object.sha!==base)return {wait:'review_checks'};
  return {resolution:{repository,targetRef:ref,url,number:id,originalHead:original,head,base,
    requiredChecks:config.requiredChecks,observedAt:new Date().toISOString()}};
}
