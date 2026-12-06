import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

// GitHub queues by arrival. An old run or a retry of just the deployment job
// can reach the front after a later commit has already changed production.
export function checkReleaseOrder(candidate, runs, readJobs, contains) {
  const ordered = [...runs].sort((a,b)=>Date.parse(b.updated_at)-Date.parse(a.updated_at));
  const writes = [];
  let deployed;
  for (const run of ordered) {
    if (deployed && Date.parse(run.updated_at) < deployed.at && run.status === 'completed') continue;
    for (const job of readJobs(run.id)) {
      if (job.name !== 'deploy-production' && job.name !== 'terraform-apply') continue;
      if (job.name === 'deploy-production' && job.conclusion === 'success') {
        const at = Date.parse(job.completed_at);
        if (!Number.isFinite(at)) throw Error('Successful deployment is missing its completion time');
        if (!deployed || at > deployed.at) deployed = {sha:run.head_sha,at};
      }
      for (const step of job.steps ?? []) {
        if (!/^(Apply reviewed infrastructure|Apply D1 migrations|Deploy )/.test(step.name) ||
            step.conclusion === 'skipped' || !['in_progress','completed'].includes(step.status)) continue;
        const at = Date.parse(step.completed_at ?? step.started_at);
        if (!Number.isFinite(at)) throw Error('Production step is missing its timestamp in run '+run.id);
        writes.push({sha:run.head_sha,at,run:run.id});
      }
    }
  }
  if (!deployed) throw Error('Cannot verify the previous successful production deployment');
  const revisions = new Set([deployed.sha,...writes.filter(write=>write.at>=deployed.at).map(write=>write.sha)]);
  for (const sha of revisions) {
    if (sha !== candidate && !contains(sha,candidate))
      throw Error('Refusing release '+candidate+' because it does not contain production revision '+sha);
  }
  return deployed.sha;
}

// Only complete, successful GitHub reads can contribute deployment evidence.
export function readReleaseEvidence(read, pause=seconds=>execFileSync('sleep',[String(seconds)])) {
  for (let attempt=0;;attempt++) {
    try { return read(); }
    catch (error) {
      const status=String(error.stderr??'').match(/\bHTTP (\d{3})\b/)?.[1];
      if (!['502','503','504'].includes(status) || attempt===3) {
        throw Error('Could not read GitHub release evidence'+(status?' (HTTP '+status+')':''));
      }
      pause(2**attempt);
    }
  }
}

function pages(path, collection, filter) {
  // Filter each page before buffering. The unfiltered workflow listing also
  // includes historical reruns whose original creation time predates a release.
  const output=readReleaseEvidence(()=>execFileSync('gh',['api','--paginate',path,'--jq',`.${collection}[] | ${filter} | @json`],{encoding:'utf8',maxBuffer:16*1024*1024,stdio:['ignore','pipe','pipe']})).trim();
  return output ? output.split('\n').map(line=>JSON.parse(line)) : [];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {GITHUB_REPOSITORY:repo,GITHUB_SHA:candidate}=process.env;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo??'') || !/^[a-f\d]{40}$/.test(candidate??'')) throw Error('Invalid release identity');
  const ancestry=(left,right)=>{
    if (![left,right].every(sha=>/^[a-f\d]{40}$/.test(sha))) throw Error('Invalid revision in deployment evidence');
    try { execFileSync('git',['merge-base','--is-ancestor',left,right],{stdio:'ignore'});return true; }
    catch (error) { if(error.status===1)return false; throw Error('Cannot verify production commit ancestry'); }
  };
  const tip=execFileSync('git',['rev-parse','refs/remotes/origin/main'],{encoding:'utf8'}).trim();
  if(!ancestry(candidate,tip))throw Error('The release revision is no longer on main');
  const root='repos/'+repo+'/actions/';
  const runs=pages(root+'workflows/ci.yml/runs?per_page=100','workflow_runs',
    'select(.event=="push" and .head_branch=="main") | {id,head_sha,status,updated_at}');
  const previous=checkReleaseOrder(candidate,runs,id=>pages(root+'runs/'+id+'/jobs?filter=all&per_page=100','jobs',
    'select(.name=="deploy-production" or .name=="terraform-apply") | {name,conclusion,completed_at,steps}'),ancestry);
  console.log('Release order verified for '+candidate+' against deployed revision '+previous);
}
