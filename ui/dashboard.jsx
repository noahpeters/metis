import {useEffect,useState} from 'react';
import * as stylex from '@stylexjs/stylex';
import {Panel,Select,WorkspaceHeader,layout,gap} from '@from-trees/ui';
import {Workspace,styles as shared} from './workspace.jsx';
const styles=stylex.create({chart:{width:'100%',height:'14rem'},scroll:{overflowX:'auto'},table:{width:'100%',textAlign:'left',borderSpacing:'0.7rem'},controls:{display:'flex',flexWrap:'wrap',gap:'1rem'}});
const number=v=>v==null?'Unknown':Number(v.toFixed(1)).toString();
const percent=r=>r.value==null?'Unknown (n=0)':`${(r.value*100).toFixed(1)}% (${r.success}/${r.n})`;
function Chart({title,buckets,series,target}){
  const width=800,height=200,pad=30;
  const max=Math.max(1,target??0,...buckets.flatMap(b=>series.map(s=>s.value(b)??0)));
  const x=i=>pad+i*(width-pad*2)/Math.max(1,buckets.length-1),y=v=>height-pad-v/max*(height-pad*2);
  return <Panel title={title}>
    <p {...stylex.props(shared.text)}>{series.map(s=>`${s.label} (${s.color})`).join(' · ')}{target!=null?` · Dashed target: ≥${target}/day`:''}. Gaps indicate unknown values.</p>
    <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${title}. Daily values and sample counts follow in the table.`} {...stylex.props(styles.chart)}>
      <text x="0" y={pad} fill="currentColor" fontSize="12">{number(max)}</text><text x="5" y={height-pad} fill="currentColor" fontSize="12">0</text>
      <line x1={pad} x2={width-pad} y1={height-pad} y2={height-pad} stroke="currentColor" />
      {target!=null&&<><line x1={pad} x2={width-pad} y1={y(target)} y2={y(target)} stroke="#facc15" strokeDasharray="6 4"/><text x={width-120} y={y(target)-5} fill="#facc15" fontSize="12">Target {target}/day</text></>}
      {series.map(s=><g key={s.label}>{buckets.map((b,i)=>{
        const v=s.value(b),prior=i>0?s.value(buckets[i-1]):null;
        return v==null?null:<g key={b.day}>{prior!=null&&<line x1={x(i-1)} x2={x(i)} y1={y(prior)} y2={y(v)} stroke={s.color} strokeWidth="2"/>}<circle cx={x(i)} cy={y(v)} r="3" fill={s.color}><title>{b.day}{b.incomplete?' (incomplete)':''}: {s.label} {number(v)}</title></circle></g>;
      })}</g>)}
      <text x={pad} y={height-4} fill="currentColor" fontSize="12">{buckets[0]?.day}</text><text x={width-110} y={height-4} fill="currentColor" fontSize="12">{buckets.at(-1)?.day}*</text>
    </svg>
  </Panel>;
}
const blue='#60a5fa',orange='#fb923c',green='#4ade80';
export function Dashboard(){
  const [days,setDays]=useState('30'),[repository,setRepository]=useState(''),[data,setData]=useState(null),[error,setError]=useState(null);
  useEffect(()=>{const controller=new AbortController();setData(null);setError(null);
    const query=new URLSearchParams({days});if(repository)query.set('repository',repository);
    fetch('/api/dashboard?'+query,{signal:controller.signal}).then(async r=>{const body=await r.json();if(!r.ok)throw Error(body.error?.message??'Dashboard unavailable');return body;}).then(setData).catch(e=>{if(e.name!=='AbortError')setError(e.message);});return ()=>controller.abort();
  },[days,repository]);
  const [repositories,setRepositories]=useState([]);
  useEffect(()=>{if(data)setRepositories(data.repositories);},[data]);
  return <Workspace page="dashboard"><WorkspaceHeader title="Execution dashboard" description="Daily execution history · America/Los_Angeles"/>
    <div {...stylex.props(styles.controls)}><Select label="Range" value={days} onChange={e=>setDays(e.target.value)}>{[7,30,90].map(n=><option key={n} value={n}>{n} days</option>)}</Select>
      <Select label="Repository" value={repository} onChange={e=>setRepository(e.target.value)}><option value="">All repositories</option>{repositories.map(r=><option key={r} value={r}>{r}</option>)}</Select></div>
    {error&&<p role="alert">{error}</p>}{!data&&!error&&<p role="status">Loading history…</p>}
    {data&&<div {...stylex.props(layout.stack,gap.lg)}>
      <Panel title="Current blocked backlog"><p>{data.backlog} unarchived tasks currently blocked. Snapshot at {new Date(data.generatedAt*1000).toLocaleString()}. Retry waits and failed tasks are separate states.</p>
        <p>Execution completion is separate from PR publication and deployment. Current lifecycle snapshot: {data.lifecycle?.published??'Unknown'} published; {data.lifecycle?.deployed??'Unknown'} deployed at the exact integration revision. Historical publication/deployment timestamps are unknown.</p></Panel>
      <p>Today (*) is incomplete. Counts are based on retained execution events; absent credential or rate samples are unknown. All repositories includes tasks without a repository.</p>
      <Chart title="Unique completed tasks" buckets={data.buckets} target={20} series={[{label:'Tasks',color:blue,value:b=>b.completed}]}/>
      <Chart title="First-attempt success rate (%)" buckets={data.buckets} series={[{label:'Success %',color:green,value:b=>b.firstAttempt.value==null?null:b.firstAttempt.value*100}]}/>
      <Chart title="Credential wait duration (seconds)" buckets={data.buckets} series={[{label:'Median',color:blue,value:b=>b.credential.median},{label:'p95',color:orange,value:b=>b.credential.p95}]}/>
      <Chart title="Recovery success rate (%)" buckets={data.buckets} series={[{label:'Recovery %',color:green,value:b=>b.recovery.value==null?null:b.recovery.value*100}]}/>
      <Chart title="Blocked and failed attempts" buckets={data.buckets} series={[{label:'Blocked',color:orange,value:b=>b.blocked},{label:'Failed',color:blue,value:b=>b.failed}]}/>
      <Chart title="Retry volume (additional execution attempts)" buckets={data.buckets} series={[{label:'Retries',color:blue,value:b=>b.retries}]}/>
      <Panel title="Daily samples"><div {...stylex.props(styles.scroll)}><table {...stylex.props(styles.table)}><caption>Daily values; success rates show successful / resolved samples.</caption><thead><tr>{['Day','Unique completed','First attempt','Wait median / p95 (s), n','Recovery','Blocked attempts','Failed attempts','Retries'].map(h=><th scope="col" key={h}>{h}</th>)}</tr></thead><tbody>{data.buckets.map(b=><tr key={b.day}><th scope="row">{b.day}{b.incomplete?' * incomplete':''}</th><td>{b.completed}</td><td>{percent(b.firstAttempt)}</td><td>{number(b.credential.median)} / {number(b.credential.p95)}, n={b.credential.n}</td><td>{percent(b.recovery)}</td><td>{b.blocked}</td><td>{b.failed}</td><td>{b.retries}</td></tr>)}</tbody></table></div></Panel>
      <Panel title="Metric definitions"><p>Unique completed: first recorded completed execution per task, across all time. Publication retries and later rework do not add completions. First-attempt success: completed first attempts / first attempts with a completed, blocked or failed outcome, bucketed by outcome date. Open attempts are excluded.</p><p>Credential wait: broker request to reply or exhausted transport retries, including denied requests; median and nearest-rank p95 of observed waits ending that day, one sample per attempt/slice. Legacy waits are unknown. Recovery success: completed recovery attempts / resolved recovery attempts. A recovery attempt follows a blocked or failed attempt, or has a recorded receipt recovery retry. Publication recovery and ordinary continuing execution slices are excluded. Retry volume counts additional execution attempts by creation day, including rework; receipt delivery and publication retries are excluded.</p><p>Blocked and failed charts count unique attempts by their first terminal execution outcome, independently of the current blocked backlog. Repository filters use the task’s configured binding. No outcome timestamp is inferred from mutable task update times.</p></Panel>
    </div>}
  </Workspace>;
}
