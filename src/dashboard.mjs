import {emailAllowed} from './ui/auth.mjs';
import {latestAttemptSQL,repositoryBindingSQL,taskStateSQL,deployedSQL} from './native-task-board.mjs';
export const dashboardZone='America/Los_Angeles';
const formatter=new Intl.DateTimeFormat('en-CA',{timeZone:dashboardZone,year:'numeric',month:'2-digit',day:'2-digit'});
export const dayFor=seconds=>formatter.format(new Date(seconds*1000));
const terminal=new Set(['completed','blocked','failed']);
const percentile=(values,p)=>values.length?values[Math.max(0,Math.ceil(values.length*p)-1)]:null;
const rate=(success,n)=>({value:n?success/n:null,success,n});

// Read the entire event history before slicing days: earlier attempts and earlier
// completions determine identity and denominators even outside the chosen range.
export function dashboardSeries({attempts,events,history=[],backlog=0,days=30,repository=null,now=Date.now()/1000}) {
  const today=dayFor(now),anchor=new Date(today+'T12:00:00Z');
  const buckets=new Map();
  for(let i=days-1;i>=0;i--){const date=new Date(anchor);date.setUTCDate(date.getUTCDate()-i);const day=date.toISOString().slice(0,10);buckets.set(day,{day,incomplete:day===today,completed:0,blocked:0,failed:0,retries:0,firstAttempt:rate(0,0),recovery:rate(0,0),credential:{median:null,p95:null,n:0},waits:[]});}
  const all=new Map(attempts.map(a=>[a.id,a]));
  const selected=attempts.filter(a=>repository===null||a.repository===repository);
  const byTask=new Map();
  for(const a of selected){if(!byTask.has(a.task_id))byTask.set(a.task_id,[]);byTask.get(a.task_id).push(a);}
  const outcomes=new Map();
  for(const e of [...events].sort((a,b)=>a.created_at-b.created_at||a.sequence-b.sequence)){
    if(e.created_at>now||!all.has(e.task_id)||!terminal.has(e.state)||outcomes.has(e.task_id))continue;
    outcomes.set(e.task_id,e);
  }
  const rpcRecovery=new Set(history.filter(h=>['receipt_retry_scheduled','recovery_outcome'].includes(h.kind)&&h.created_at<=now).map(h=>h.attempt_id));
  for(const list of byTask.values()){
    list.sort((a,b)=>a.created_at-b.created_at||a.ordinal-b.ordinal);
    let completed=false;
    for(let i=0;i<list.length;i++){
      const a=list[i],outcome=outcomes.get(a.id),created=buckets.get(dayFor(a.created_at));
      if(i>0&&created)created.retries++;
      if(!outcome)continue;
      const b=buckets.get(dayFor(outcome.created_at));
      if(outcome.state==='completed'&&!completed){if(b)b.completed++;completed=true;}
      if(!b)continue;
      if(outcome.state==='blocked')b.blocked++;
      if(outcome.state==='failed')b.failed++;
      if(i===0){b.firstAttempt.n++;if(outcome.state==='completed')b.firstAttempt.success++;}
      const prior=i>0?outcomes.get(list[i-1].id):null;
      if((prior&&['blocked','failed'].includes(prior.state))||rpcRecovery.has(a.id)){
        b.recovery.n++;if(outcome.state==='completed')b.recovery.success++;
      }
    }
  }
  // Each receipt contains only safe timing fields. Deduplicate by attempt/slice.
  const waits=new Set(),timedAttempts=new Set();
  for(const h of [...history].sort((a,b)=>a.sequence-b.sequence)){
    if(h.kind!=='credential_wait'||h.created_at>now)continue;
    const a=all.get(h.attempt_id);if(!a||(repository!==null&&a.repository!==repository))continue;
    let e;try{e=JSON.parse(h.evidence_json);}catch{continue;}
    const key=h.attempt_id+':'+e.slice;
    if(waits.has(key)||!Number.isFinite(e.startedAtMs)||!Number.isFinite(e.endedAtMs)||e.endedAtMs<e.startedAtMs||e.endedAtMs>now*1000)continue;
    waits.add(key);timedAttempts.add(a.id);
    const b=buckets.get(dayFor(e.endedAtMs/1000));if(b)b.waits.push((e.endedAtMs-e.startedAtMs)/1000);
  }
  // Earlier releases measured duration without recording the exact checkout time.
  // Assign that sample only when the whole execution lies within one Pacific day.
  for(const a of selected){
    const end=outcomes.get(a.id)?.created_at, start=a.started_at??a.created_at;
    if(!Number.isFinite(a.wait_ms)||a.wait_ms<0||!Number.isFinite(end)||start>end||dayFor(start)!==dayFor(end))continue;
    if(a.wait_slice==null?timedAttempts.has(a.id):waits.has(a.id+':'+a.wait_slice))continue;
    const b=buckets.get(dayFor(end));
    if(b)b.waits.push(a.wait_ms/1000);
  }
  return {timezone:dashboardZone,days,repository,generatedAt:now,target:20,backlog,repositories:[...new Set(attempts.map(a=>a.repository).filter(Boolean))].sort(),buckets:[...buckets.values()].map(b=>{
    b.waits.sort((a,b)=>a-b);b.credential={median:b.waits.length%2?percentile(b.waits,.5):b.waits.length?(b.waits[b.waits.length/2-1]+b.waits[b.waits.length/2])/2:null,p95:percentile(b.waits,.95),n:b.waits.length};delete b.waits;
    b.firstAttempt=rate(b.firstAttempt.success,b.firstAttempt.n);b.recovery=rate(b.recovery.success,b.recovery.n);return b;
  })};
}
export async function dashboardForIdentity(email,options,env){
  const respond=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json','cache-control':'no-store'}});
  if(!emailAllowed(email))return respond({error:{message:'Verified identity required'}},403);
  const days=Number(options.days??30),repository=options.repository??null;
  if(![7,30,90].includes(days)||(repository!==null&&!/^[a-z][a-z0-9_-]{0,63}$/.test(repository)))return respond({error:{message:'Invalid dashboard filters'}},400);
  const [attempts,events,history,backlog,lifecycle]=await env.DB.batch([
    env.DB.prepare(`SELECT a.id,a.task_id,a.created_at,a.rowid AS ordinal,${repositoryBindingSQL} AS repository,
      s.execution_started_at AS started_at,json_extract(s.result_json,'$.credentialWait.waitMs') AS wait_ms,
      json_extract(s.result_json,'$.containerPoll.executionSlice') AS wait_slice
      FROM native_task_attempts a JOIN native_tasks t ON t.id=a.task_id JOIN standalone_tasks s ON s.id=a.id`),
    env.DB.prepare('SELECT e.* FROM standalone_task_events e JOIN native_task_attempts a ON a.id=e.task_id'),
    env.DB.prepare("SELECT * FROM native_task_history WHERE kind IN ('credential_wait','receipt_retry_scheduled','recovery_outcome')"),
    env.DB.prepare(`SELECT count(*) AS n FROM native_tasks t LEFT JOIN standalone_tasks s ON s.id=${latestAttemptSQL} WHERE t.archived_at IS NULL AND (${taskStateSQL})='blocked' AND (? IS NULL OR ${repositoryBindingSQL}=?)`).bind(repository,repository),
    env.DB.prepare(`SELECT sum(CASE WHEN json_extract(s.result_json,'$.repository.publication.state')='published' THEN 1 ELSE 0 END) AS published,
      sum(CASE WHEN ${deployedSQL} THEN 1 ELSE 0 END) AS deployed FROM native_tasks t JOIN standalone_tasks s ON s.id=${latestAttemptSQL}
      WHERE (? IS NULL OR ${repositoryBindingSQL}=?)`).bind(repository,repository),
  ]);
  return respond({...dashboardSeries({attempts:attempts.results,events:events.results,history:history.results,backlog:backlog.results[0].n,days,repository}),lifecycle:{published:lifecycle.results[0].published??0,deployed:lifecycle.results[0].deployed??0}});
}
