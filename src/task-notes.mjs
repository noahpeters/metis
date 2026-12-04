import {emailAllowed} from './ui/auth.mjs';
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const json=(body,status=200)=>Response.json(body,{status,headers:{'cache-control':'no-store'}});
const fail=(message,status=400)=>json({error:{message}},status);
export async function provisionTaskNotes(env,attemptId) {
  const attempt=await env.DB.prepare('SELECT task_id FROM native_task_attempts WHERE id=?').bind(attemptId).first();
  if(!attempt)throw Error('note_task_missing');
  await env.DB.prepare('INSERT OR IGNORE INTO native_task_note_grants(attempt_id,token) VALUES (?,?)').bind(attemptId,crypto.randomUUID()+crypto.randomUUID()).run();
  const grant=await env.DB.prepare('SELECT token FROM native_task_note_grants WHERE attempt_id=?').bind(attemptId).first();
  const url=new URL('/v1/task-notes/mcp',env.PUBLIC_BASE_URL);
  return {url:url.href,token:grant.token,taskId:attempt.task_id,attemptId};
}
export async function authenticateNoteWorker(request,env) {
  const token=request.headers.get('authorization')?.replace(/^Bearer /,'');
  if(!token||token.length!==72)return null;
  const row=await env.DB.prepare(`SELECT a.id,a.task_id FROM native_task_note_grants g
    JOIN native_task_attempts a ON a.id=g.attempt_id JOIN standalone_tasks s ON s.id=a.id
    WHERE g.token=? AND s.state IN ('queued','running')`).bind(token).first();
  return row?{type:'agent',id:'worker:'+row.id,taskId:row.task_id,attemptId:row.id}:null;
}
export async function taskNotes(identity,method,taskId,body,env) {
  const human=typeof identity==='string'&&emailAllowed(identity);
  if(!human&&!(identity?.type==='agent'&&identity.taskId===taskId))return fail('Task note access denied',403);
  if(!uuid.test(taskId??''))return fail('Invalid task ID');
  if(!await env.DB.prepare('SELECT id FROM native_tasks WHERE id=?').bind(taskId).first())return fail('Task not found',404);
  const author=human?identity.trim().toLowerCase():identity.id;
  if(method==='GET') {
    const {after=0,limit=100,through=Number.MAX_SAFE_INTEGER}=body??{};
    if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(through)||through<after)return fail('Invalid note pagination');
    const {results}=await env.DB.prepare('SELECT sequence,task_id,attempt_id,author_id,author_type,created_at,body FROM native_task_notes WHERE task_id=? AND sequence>? AND sequence<=? ORDER BY sequence LIMIT ?').bind(taskId,after,through,limit+1).all();
    const notes=results.slice(0,limit);
    return json({notes,next:results.length>limit?notes.at(-1).sequence:null});
  }
  if(method!=='POST'||!body||Object.keys(body).some(k=>!['body','request_id','attempt_id'].includes(k))||!uuid.test(body.request_id??'')||typeof body.body!=='string'||!body.body.trim()||body.body.length>10000)return fail('A note (1–10000 characters) and request_id UUID are required');
  const leaked=await env.DB.prepare('SELECT 1 AS found FROM native_task_note_grants WHERE instr(?,token)>0 LIMIT 1').bind(body.body).first();
  if(leaked)return fail('Credentials must not be included in notes');
  const attemptId=human?(body.attempt_id??null):identity.attemptId;
  if(!human&&body.attempt_id&&body.attempt_id!==attemptId)return fail('Attempt access denied',403);
  if(attemptId&&!await env.DB.prepare('SELECT id FROM native_task_attempts WHERE id=? AND task_id=?').bind(attemptId,taskId).first())return fail('Attempt does not belong to task',403);
  await env.DB.prepare('INSERT OR IGNORE INTO native_task_notes(task_id,attempt_id,author_id,author_type,request_id,body) VALUES (?,?,?,?,?,?)').bind(taskId,attemptId,author,human?'human':'agent',body.request_id,body.body).run();
  const note=await env.DB.prepare('SELECT sequence,task_id,attempt_id,author_id,author_type,created_at,body FROM native_task_notes WHERE task_id=? AND author_id=? AND request_id=?').bind(taskId,author,body.request_id).first();
  return note.body===body.body&&note.attempt_id===attemptId?json({note},201):fail('Note request ID already used with different content',409);
}

// Runtime diagnostics contain fixed reason codes, never raw exception/model output.
// Recording evidence does not participate in scheduler or Unblock transitions.
export async function recordRuntimeNote(env,native,receipt,slice=null,transient=false,{timeoutMs=1500}={}) {
  const reason=String(receipt.reason??'execution_incomplete').replace(/[^a-z0-9_]/gi,'').slice(0,100);
  const body=`Attempt ${native.id}: ${reason}.\nEvidence: runtime returned ${receipt.state}; runner stopped: ${receipt.result?.containerStopped===true}.\nRecovery evidence: inspect execution/receipt delivery and credential cleanup in this attempt; no additional recovery is claimed.\n${transient?'Recovery remains governed by the automatic dispatch policy; inspect retry history.':'Intervention needed: inspect this attempt and its evidence, resolve the reported condition, confirm runner retirement, then explicitly Unblock. Comments alone do not unblock.'}`;
  const requestId=`runtime:${native.id}:${slice??0}:${reason}`;
  for(let attempt=0;attempt<2;attempt++) {
    let timer;
    try {
      await Promise.race([
        env.DB.prepare("INSERT OR IGNORE INTO native_task_notes(task_id,attempt_id,author_id,author_type,request_id,body) VALUES (?,?,'runtime','automation',?,?)")
          .bind(native.task_id,native.id,requestId,body).run(),
        new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('note_write_timeout')),timeoutMs);})
      ]);
      return {posted:true};
    }catch{}finally{clearTimeout(timer);}
  }
  // Persist alongside the original receipt; failed diagnostics cannot redirect recovery.
  return {posted:false,failure:'task_note_write_unavailable',requestId,intendedNote:body};
}

// Include escalation in the existing scheduler transaction. This adds evidence
// only; admission, retry budgets and explicit Unblock remain scheduler-owned.
export function recoveryBudgetNote(db,taskId=null) {
  return db.prepare(`INSERT OR IGNORE INTO native_task_notes(task_id,attempt_id,author_id,author_type,request_id,body)
    SELECT t.id,a.id,'runtime','automation','budget:'||a.id,
      'Attempt '||a.id||': automatic execution recovery budget exhausted.'||char(10)||
      'Evidence: '||json_extract(t.scheduling_blocker_json,'$.evidence.budget_seconds')||' second recovery window expired.'||char(10)||
      'Recovery: bounded automatic recovery was attempted; inspect attempt and retry history for individual delivery results.'||char(10)||
      'Intervention needed: inspect the repeated failure, restore service, confirm runner retirement, then explicitly Unblock. Comments alone do not unblock.'
    FROM native_tasks t JOIN native_task_attempts a ON a.id=json_extract(t.scheduling_blocker_json,'$.attempt_id')
    WHERE t.archived_at IS NULL AND json_extract(t.scheduling_blocker_json,'$.reason')='Automatic execution recovery budget exhausted'
      AND (? IS NULL OR t.id=?)`).bind(taskId,taskId);
}
