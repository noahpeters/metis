import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

// The production job times out at 60 minutes. Its lease outlives even a
// canceled job that cannot reach the cleanup step.
const leaseSeconds=65*60;
const ownerPattern=/^\d+-\d+$/;
export async function runtimeReleaseGuard(mode,owner,query,{
  now=Date.now,wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)),previousJobFinished=()=>false,
}={}){
  if(!ownerPattern.test(owner))throw Error('Invalid release owner');
  const current="singleton=1 AND owner='"+owner+"'";
  if(mode==='release'){
    await query('DELETE FROM runtime_release_hold WHERE '+current);
    return;
  }
  if(mode!=='drain')throw Error('Invalid release operation');
  await query(`INSERT INTO runtime_release_hold(singleton,owner,expires_at) VALUES(1,'${owner}',unixepoch()+${leaseSeconds})
    ON CONFLICT(singleton) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at,cleanup_failure=NULL
    WHERE runtime_release_hold.expires_at<=unixepoch()`);
  // A canceled GitHub job may lose its cleanup step. Reclaim early only
  // when GitHub verifies that exact older workflow attempt is finished.
  const [holder]=await query('SELECT owner FROM runtime_release_hold WHERE singleton=1');
  if(holder?.owner!==owner){
    if(!ownerPattern.test(holder?.owner)||!await previousJobFinished(holder.owner))
      throw Error('Release does not own the deployment hold');
    await query(`UPDATE runtime_release_hold SET owner='${owner}',expires_at=unixepoch()+${leaseSeconds},cleanup_failure=NULL
      WHERE singleton=1 AND owner='${holder.owner}'`);
  }
  const deadline=now()+46*60_000;
  let previous;
  for(;;){
    const [state]=await query(`SELECT cleanup_failure,(SELECT COUNT(*) FROM runtime_release_pending) AS active
      FROM runtime_release_hold WHERE ${current} AND expires_at>unixepoch()`);
    if(!state)throw Error('Release does not own the deployment hold');
    if(state.cleanup_failure)throw Error('Runner retired without confirmed credential cleanup during the drain: '+state.cleanup_failure);
    if(state.active===0)return;
    if(!Number.isSafeInteger(state.active)||state.active<1)throw Error('Invalid active-slice evidence');
    if(now()>=deadline)throw Error('Timed out waiting for active execution slices');
    if(previous!==state.active)console.log('Waiting for active execution slices:',state.active);
    previous=state.active;
    await wait(15_000);
  }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const queryOnce=sql=>{
    const output=execFileSync('./node_modules/.bin/wrangler',['d1','execute','DB','--remote','--json','--command',sql],
      {encoding:'utf8',timeout:45_000});
    const [result]=JSON.parse(output);
    if(result?.success!==true||!Array.isArray(result.results))throw Error('Could not verify release guard in production');
    return result.results;
  };
  const query=async sql=>{
    for(let attempt=0;;attempt++){
      try{return queryOnce(sql);}
      catch(error){
        const transient=/timed? ?out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|\b(429|502|503|504)\b/i.test(
          [error.code,error.message,error.stdout,error.stderr].join(' '));
        if(!transient||attempt>=2)throw error;
        await new Promise(resolve=>setTimeout(resolve,1000*2**attempt));
      }
    }
  };
  const previousJobFinished=owner=>{
    const [id,attempt]=owner.split('-');
    const response=execFileSync('gh',['api','repos/{owner}/{repo}/actions/runs/'+id+'/attempts/'+attempt],
      {encoding:'utf8',timeout:30_000});
    const prior=JSON.parse(response);
    return prior.status==='completed'&&prior.event==='push'&&prior.head_branch==='main'&&
      prior.path==='.github/workflows/ci.yml'&&String(prior.id)===id&&String(prior.run_attempt)===attempt;
  };
  await runtimeReleaseGuard(process.argv[2],process.env.GITHUB_RUN_ID+'-'+process.env.GITHUB_RUN_ATTEMPT,query,{previousJobFinished});
}
