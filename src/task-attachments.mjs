import {emailAllowed} from './ui/auth.mjs';
import {authenticateNoteWorker} from './task-notes.mjs';

export const attachmentLimit = 15 * 1024 * 1024;
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
export const attachmentRoute = new RegExp('^/(?:api|v1)/tasks/('+uuid+')/attachments(?:/([a-f0-9]{64}))?$');
const json = (body,status=200) => Response.json(body,{status,headers:{'cache-control':'no-store'}});
const error = (message,status) => json({error:{message}},status);
const hex = buffer => Array.from(new Uint8Array(buffer),v=>v.toString(16).padStart(2,'0')).join('');
const digest = async data => hex(await crypto.subtle.digest('SHA-256',data));

async function boundedBytes(request) {
  if(Number(request.headers.get('content-length'))>attachmentLimit)return null;
  const reader=request.body?.getReader();
  if(!reader)return new Uint8Array();
  const chunks=[];
  let size=0;
  for(;;){
    const {value,done}=await reader.read();
    if(done)break;
    size+=value.byteLength;
    if(size>attachmentLimit){await reader.cancel();return null;}
    chunks.push(value);
  }
  const bytes=new Uint8Array(size);
  let offset=0;
  for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
  return bytes;
}

export async function workerAttachmentIdentity(request,env){
  const bearer=request.headers.get('authorization')?.match(/^Bearer ([a-f0-9-]{72})$/)?.[1];
  if(!bearer)return null;
  const plan=await env.DB.prepare(`SELECT p.task_id,p.id FROM native_planning_runs p
    JOIN native_tasks t ON t.planning_run_id=p.id AND t.archived_at IS NULL
    JOIN standalone_tasks s ON s.id=p.id AND s.state='running' WHERE p.attachment_token=?`).bind(bearer).first();
  return plan?{type:'planner',id:plan.id,taskId:plan.task_id}:authenticateNoteWorker(request,env);
}

export async function plannerAttachmentAccess(env,planId){
  await env.DB.prepare('UPDATE native_planning_runs SET attachment_token=? WHERE id=? AND attachment_token IS NULL')
    .bind(crypto.randomUUID()+crypto.randomUUID(),planId).run();
  const plan=await env.DB.prepare('SELECT task_id,attachment_token FROM native_planning_runs WHERE id=?').bind(planId).first();
  return attachmentAccess(env,plan.task_id,plan.attachment_token);
}
export function attachmentAccess(env,taskId,token){
  return {url:new URL('/v1/tasks/'+taskId+'/attachments',env.PUBLIC_BASE_URL).href,token};
}

export async function taskAttachments(identity,request,env){
  const url=new URL(request.url);
  const match=attachmentRoute.exec(url.pathname);
  if(!match)return error('Attachment route not found.',404);
  const [,taskId,id]=match;
  const human=typeof identity==='string'&&emailAllowed(identity);
  if(!human&&(!identity||identity.taskId!==taskId||!['agent','planner'].includes(identity.type)))return error('Task access denied.',403);
  const task=await env.DB.prepare('SELECT archived_at FROM native_tasks WHERE id=?').bind(taskId).first();
  if(!task)return error('Task not found.',404);
  const store=env.TASK_ATTACHMENTS;
  const prefix=taskId+'/';
  if(request.method==='GET'&&!id){
    const files=[];
    let cursor;
    do{
      const page=await store.list({prefix,cursor,include:['customMetadata']});
      for(const item of page.objects)files.push({...item.customMetadata,id:item.key.slice(prefix.length),size:item.size,createdAt:item.uploaded});
      cursor=page.truncated?page.cursor:undefined;
    }while(cursor);
    return json({files:files.sort((a,b)=>a.createdAt-b.createdAt)});
  }
  if(request.method==='GET'&&id){
    const item=await store.get(prefix+id);
    if(!item)return error('Attachment not found.',404);
    return new Response(item.body,{headers:{'content-type':'application/octet-stream','content-length':String(item.size),
      'content-disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(item.customMetadata.name).replace(/'/g,'%27'),
      'cache-control':'private, no-store','x-content-type-options':'nosniff','content-security-policy':"sandbox; default-src 'none'"}});
  }
  if(request.method!=='POST'||id)return error('Method not allowed.',405);
  if(task.archived_at!=null||(!human&&identity.type!=='planner'))return error('This task cannot receive attachments from this identity.',403);
  const name=url.searchParams.get('name');
  if(!name||name!==name.trim()||/[\\/\x00-\x1f\x7f]/u.test(name)||['.','..'].includes(name)||new TextEncoder().encode(name).length>240)return error('Choose a valid filename.',400);
  const bytes=await boundedBytes(request);
  if(!bytes)return error('Each file can be up to 15 MB.',413);
  const author=human?identity.toLowerCase():'planner:'+identity.id;
  const sha256=await digest(bytes);
  const key=await digest(new TextEncoder().encode(JSON.stringify([taskId,author,name,sha256])));
  const metadata={name,author,sha256};
  await store.put(prefix+key,bytes,{onlyIf:{etagDoesNotMatch:'*'},customMetadata:metadata});
  return json({file:{...metadata,id:key,size:bytes.length}},201);
}
