import {useEffect,useRef,useState} from 'react';
import * as stylex from '@stylexjs/stylex';
import {Button,MenuButton,Select,Status,TextInput,gap,layout} from '@from-trees/ui';
import {color,space} from '@from-trees/ui/tokens.stylex';
import {dateTime} from './workspace.jsx';
import {waitingReasonLabel} from './waiting-label.mjs';

const styles=stylex.create({
  scroll:{overflowX:'auto',maxWidth:'100%'},
  table:{width:'100%',textAlign:'left',borderCollapse:'collapse'},
  cell:{paddingBlock:space.sm,paddingInline:space.sm,borderBottomWidth:1,borderBottomStyle:'solid',borderBottomColor:color.border},
  actions:{display:'flex',flexWrap:'wrap',gap:space.sm,alignItems:'center'},
});

async function queueRequest(query,body) {
  const response=await fetch('/api/tasks'+query,body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:undefined);
  const data=await response.json();
  if(!response.ok)throw Error(data.error?.message??'Task request failed');
  return data;
}
export function TaskPriorityQueue({onOpenRow,refreshKey,archiveAction}) {
  const [filters,setFilters]=useState({repositoryBinding:null,query:'',status:'',archival:'unarchived'});
  const [offset,setOffset]=useState(0),[page,setPage]=useState(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[revision,setRevision]=useState(0);
  const moving=useRef(false),generation=useRef(0);
  const limit=10;
  const change=(key,value)=>{setFilters(current=>({...current,[key]:value}));setOffset(0);setPage(null);};
  useEffect(()=>{
    let active=true;
    const load=async()=>{
      if(moving.current)return;
      const ticket=++generation.current;
      try{
        const params=new URLSearchParams({q:filters.query,status:filters.status,archival:filters.archival,limit,offset});
        if(filters.repositoryBinding!==null)params.set('repositoryBinding',filters.repositoryBinding);
        const next=await queueRequest('?'+params);
        if(active&&ticket===generation.current&&!moving.current){
          if(offset&&offset>=next.total){setOffset(Math.max(0,Math.floor((next.total-1)/limit)*limit));return;}
          setPage(next);
        }
      }catch(e){if(active&&ticket===generation.current)setError(e.message);}
    };
    void load();const timer=setInterval(()=>void load(),5000);
    return()=>{active=false;clearInterval(timer);};
  },[filters,offset,revision,refreshKey]);
  async function move(row,direction) {
    if(moving.current)return;
    moving.current=true;++generation.current;setBusy(true);setError('');
    const original=page,neighbor_id=direction==='up'?row.previous_id:row.next_id;
    // Optimistic insertion affects only the selected task. Reload resolves the
    // neighboring page and recomputes all server-authoritative neighbor IDs.
    const tasks=page.tasks.filter(task=>task.id!==row.id);
    const target=tasks.findIndex(task=>task.id===neighbor_id);
    if(target>=0)tasks.splice(target+(direction==='down'?1:0),0,row);
    setPage({...page,tasks});
    try{await queueRequest('/'+row.id+'/move',{direction,neighbor_id,order_version:page.order_version,filters:{...filters,query:filters.query.trim()||undefined}});}
    catch(e){setPage(original);setError(e.message);}
    finally{moving.current=false;setBusy(false);setRevision(value=>value+1);}
  }
  return <div {...stylex.props(layout.stack,gap.md)}>
    <p>Tasks are listed in priority order.</p>
    <TextInput label="Find task by number or title" type="search" maxLength={200} value={filters.query} disabled={busy} onChange={event=>change('query',event.target.value)} />
    <Select label="Archive filter" value={filters.archival} disabled={busy} onChange={event=>change('archival',event.target.value)}>
      <option value="unarchived">Active</option><option value="archived">Archived</option><option value="all">All</option>
    </Select>
    <Select label="Filter by repository binding" value={filters.repositoryBinding??''} disabled={busy} onChange={event=>change('repositoryBinding',event.target.value||null)}>
      <option value="">All repository bindings</option><option value="-">Standalone tasks</option>
      {(page?.bindings??[]).map(binding=><option key={binding} value={binding}>{binding}</option>)}
    </Select>
    <Select label="Filter by status" value={filters.status} disabled={busy} onChange={event=>change('status',event.target.value)}>
      <option value="">All statuses</option>
      {['draft','ready','queued','running','retry_wait','completed','blocked','failed','cancelled'].map(state=><option key={state}>{state}</option>)}
    </Select>
    {error&&<Status tone="danger">{error} <Button onPress={()=>{setError('');setRevision(value=>value+1);}}>Retry</Button></Status>}
    <div aria-live="polite">{busy?'Saving priority…':page?`${page.total} matching tasks`: 'Loading tasks…'}</div>
    <div {...stylex.props(styles.scroll)}><table aria-label="Tasks" {...stylex.props(styles.table)}><thead><tr><th scope="col" {...stylex.props(styles.cell)}>Task</th><th scope="col" {...stylex.props(styles.cell)}>Status</th><th scope="col" {...stylex.props(styles.cell)}>Waiting for</th><th scope="col" {...stylex.props(styles.cell)}>Repository binding</th><th scope="col" {...stylex.props(styles.cell)}>Created</th><th scope="col" {...stylex.props(styles.cell)}>Priority</th></tr></thead>
      <tbody>{page?.tasks.map(row=><tr key={row.id}>
        <td {...stylex.props(styles.cell)}><Button onPress={()=>onOpenRow(row)}>{`#${row.number} ${row.title}`}</Button></td><td {...stylex.props(styles.cell)}>{row.state}{row.archived && ' · Archived'}</td><td {...stylex.props(styles.cell)}>{waitingReasonLabel(row.waiting_reason)}</td><td {...stylex.props(styles.cell)}>{row.data.repositoryBinding??'Standalone'}</td><td {...stylex.props(styles.cell)}>{dateTime(row.created_at)}</td>
        <td {...stylex.props(styles.cell)}><div {...stylex.props(styles.actions)}><Button aria-label={'Move up: '+row.title} isDisabled={busy||!row.previous_id} onPress={()=>move(row,'up')}>Move up</Button>
          <Button aria-label={'Move down: '+row.title} isDisabled={busy||!row.next_id} onPress={()=>move(row,'down')}>Move down</Button>
          <MenuButton label={`#${row.number} ${row.title} actions`} actions={[archiveAction(row)]} /></div></td>
      </tr>)}</tbody>
    </table></div>
    <div {...stylex.props(styles.actions)}><Button isDisabled={busy||!offset} onPress={()=>setOffset(value=>Math.max(0,value-limit))}>Previous page</Button>
    <span> Page {Math.floor(offset/limit)+1} </span>
    <Button isDisabled={busy||!page||offset+limit>=page.total} onPress={()=>setOffset(value=>value+limit)}>Next page</Button></div>
  </div>;
}
