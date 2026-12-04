import {execFileSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

export function mergeCheckRun(runs, repository, revision) {
  // Exclude PRs, forks, and other workflows even when a commit is shared.
  const matching=runs.filter(run=>run.path==='.github/workflows/checks.yml'&&run.event==='push'&&
    run.head_branch==='main'&&run.head_sha===revision&&run.repository?.full_name===repository);
  const latest=matching.sort((a,b)=>b.id-a.id)[0];
  if(!latest||latest.status!=='completed')return null;
  if(latest.conclusion!=='success')throw Error('Merge checks ended with '+latest.conclusion+' in '+latest.html_url);
  return latest;
}

export function requireSuccessfulJobs(jobs) {
  for(const name of ['verify','terraform-plan']){
    // A job-only rerun can inherit a successful job from an earlier attempt.
    const latest=jobs.filter(job=>job.name===name).sort((a,b)=>b.id-a.id)[0];
    if(latest?.status!=='completed'||latest.conclusion!=='success')
      throw Error('Missing successful '+name+' for this merge');
  }
}

async function readPages(path, collection) {
  for(let attempt=1; ; attempt++){
    try{
      const pages=execFileSync('gh',['api','--paginate','--slurp',path],{encoding:'utf8',timeout:45000,maxBuffer:8*1024*1024});
      return JSON.parse(pages).flatMap(page=>page[collection]);
    }catch(error){
      if(attempt===3)throw error;
      await sleep(5000*attempt);
    }
  }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const {GITHUB_REPOSITORY:repository,GITHUB_SHA:revision,GITHUB_EVENT_NAME:event,GITHUB_REF:ref}=process.env;
  if(event!=='push'||ref!=='refs/heads/main'||!/^[-.\w]+\/[-.\w]+$/.test(repository??'')||!/^[a-f0-9]{40}$/.test(revision??''))
    throw Error('Expected a main push with an exact repository and merge revision');
  const root='repos/'+repository+'/actions/';
  const path=root+'runs?branch=main&event=push&head_sha='+revision+'&per_page=100';
  console.log('Waiting for the independent checks for '+revision);
  for(;;){
    const run=mergeCheckRun(await readPages(path,'workflow_runs'),repository,revision);
    if(run){
      requireSuccessfulJobs(await readPages(root+'runs/'+run.id+'/jobs?filter=all&per_page=100','jobs'));
      console.log('Verified both merge checks at '+run.html_url);
      break;
    }
    await sleep(15000);
  }
}
