import {latestAttemptSQL,repositoryBindingSQL,taskStateSQL} from './native-task-board.mjs';
const states=['draft','ready','queued','running','planning','plan_ready','implementing','retry_wait','queued_rework','in_review','completed','blocked','failed','cancelled'];
export function priorityFilter(input={}) {
  if(!input||typeof input!=='object'||Array.isArray(input))throw Error('Invalid queue filters');
  const {repositoryBinding=null,query=null,archival='unarchived',search='',status=''}=input;
  if(repositoryBinding!==null&&repositoryBinding!=='-'&&(typeof repositoryBinding!=='string'||!/^[a-z][a-z0-9_-]{0,63}$/.test(repositoryBinding)))throw Error('Invalid repository binding filter');
  if(typeof search!=='string'||search.length>200||typeof status!=='string'||(status&&!states.includes(status)))throw Error('Invalid queue filters');
  if(query!==null&&(typeof query!=='string'||query.length>200))throw Error('Invalid task search');
  if(!['unarchived','archived','all'].includes(archival))throw Error('Invalid archival filter');
  const clauses=['1=1'],args=[];
  if(archival!=='all')clauses.push(`t.archived_at IS ${archival==='archived'?'NOT ':''}NULL`);
  const needle=query?.trim()??'';
  if(needle){
    const number=/^#?[1-9][0-9]*$/.test(needle)?Number(needle.replace('#','')):null;
    clauses.push(Number.isSafeInteger(number)?'t.number=?':"instr(lower(t.title),lower(?))>0");
    args.push(Number.isSafeInteger(number)?number:needle);
  }
  if(repositoryBinding==='-')clauses.push(`${repositoryBindingSQL} IS NULL`);
  else if(repositoryBinding!==null){clauses.push(`${repositoryBindingSQL}=?`);args.push(repositoryBinding);}
  if(status){clauses.push(`(${taskStateSQL})=?`);args.push(status);}
  if(search.trim()){clauses.push(`instr(lower(t.title||' '||COALESCE(${repositoryBindingSQL},'Standalone')||' '||(${taskStateSQL})),lower(?))>0`);args.push(search.trim());}
  return {where:clauses.join(' AND '),args};
}
export const priorityFrom=`FROM native_tasks t LEFT JOIN standalone_tasks s ON s.id=${latestAttemptSQL}`;
export function matchingQueueSQL(filter) {
  return `WITH matching AS (SELECT t.id,t.priority_rank,t.archived_at ${priorityFrom} WHERE ${filter.where})
    SELECT t.id,t.priority_rank,LAG(t.id) OVER (ORDER BY t.priority_rank) AS previous_id,LEAD(t.id) OVER (ORDER BY t.priority_rank) AS next_id FROM matching t WHERE t.archived_at IS NULL
    UNION ALL SELECT t.id,t.priority_rank,NULL AS previous_id,NULL AS next_id FROM matching t
    WHERE t.archived_at IS NOT NULL`;
}
export async function movePriority(DB,id,body) {
  if(!['up','down'].includes(body.direction)||!Number.isSafeInteger(body.order_version)||typeof body.neighbor_id!=='string')throw Error('Direction, matching neighbor and ordering version are required');
  const filter=priorityFilter(body.filters);
  const token=crypto.randomUUID(),neighbor=body.direction==='up'?'previous_id':'next_id';
  // The gate validates the complete matching queue inside the same transaction
  // as the range update. Only the moved row changes relative to other rows.
  const result=await DB.batch([
    DB.prepare(`UPDATE native_task_order SET version=version+1,mutation_token=? WHERE id=1 AND version=? AND EXISTS (
      SELECT 1 FROM (${matchingQueueSQL(filter)}) WHERE id=? AND ${neighbor}=? AND priority_rank>0)`).bind(token,body.order_version,...filter.args,id,body.neighbor_id),
    DB.prepare(`WITH positions AS MATERIALIZED (SELECT
      (SELECT priority_rank FROM native_tasks WHERE id=?) AS source,
      (SELECT priority_rank FROM native_tasks WHERE id=?) AS target)
      UPDATE native_tasks SET priority_rank=CASE WHEN id=? THEN (SELECT target FROM positions)
        WHEN (SELECT source>target FROM positions) THEN priority_rank+1 ELSE priority_rank-1 END
      WHERE archived_at IS NULL AND priority_rank BETWEEN (SELECT min(source,target) FROM positions) AND (SELECT max(source,target) FROM positions)
      AND EXISTS (SELECT 1 FROM native_task_order WHERE id=1 AND mutation_token=?)`).bind(id,body.neighbor_id,id,token)
  ]);
  return Boolean(result[0].meta.changes);
}
