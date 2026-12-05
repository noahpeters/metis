import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {prepareAttachments,publishPlannerFiles,fileLimit} from '../runtime/container/attachment-files.mjs';
import {plannerTools} from '../runtime/container/planner-file-tools.mjs';
import {taskAttachments} from '../src/task-attachments.mjs';

test('planner reads a complete reference and hands a 15 MiB binary to the implementer',async t=>{
  const root=await mkdtemp(join(tmpdir(),'task-files-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const data=Buffer.from('x'.repeat(15999)+'🌲 '+'y'.repeat(8012));
  const sha=b=>createHash('sha256').update(b).digest('hex');
  const contents=new Map([['schema.json',data]]);
  const access={url:'https://control.test/v1/tasks/test/attachments',token:'synthetic-grant'};
  const request=async (url,init)=>{
    assert.equal(init.headers.authorization,'Bearer synthetic-grant');
    const path=new URL(url);
    if(init.method==='POST'){contents.set(path.searchParams.get('name'),Buffer.from(init.body));return new Response('',{status:201});}
    if(path.pathname.endsWith('/attachments'))return Response.json({files:[...contents].map(([name,b])=>({id:sha(b),name,size:b.length,sha256:sha(b)}))});
    const file=[...contents.values()].find(b=>sha(b)===path.pathname.split('/').at(-1));
    return new Response(file,{headers:{'content-length':String(file.length)}});
  };
  const prepared=await prepareAttachments(root,access,request);
  const tools=await plannerTools(prepared.index,prepared.output);
  const read=offset=>tools.call('read_reference',{id:sha(data),offset});
  const first=await read(0),second=await read(first.next);
  assert.equal(first.content+second.content,data.toString());
  const write=(name,offset,content,final)=>tools.call('write_attachment',{name,offset,content,final,encoding:'base64'});
  const chunk=Buffer.alloc(1024*1024,0xab);
  for(let i=0;i<15;i++)await write('drawing.bin',i*chunk.length,chunk.toString('base64'),i===14);
  await assert.rejects(write('../outside',0,'',true));
  await assert.rejects(write('oversize',fileLimit,'AA==',true));
  await write('unfinished',0,'YQ==',false);
  await tools.complete();
  await publishPlannerFiles(prepared.output,access,['synthetic-grant'],request);
  assert.deepEqual([...contents.keys()],['schema.json','drawing.bin']);
  const next=await mkdtemp(join(root,'run-'));
  const handoff=await prepareAttachments(next,access,request);
  const drawing=handoff.manifest.find(f=>f.name==='drawing.bin');
  assert.deepEqual(await readFile(drawing.path),Buffer.alloc(fileLimit,0xab));
  await assert.rejects(prepareAttachments(await mkdtemp(join(root,'bad-')),access,async(url,init)=>{
    if(String(url).endsWith('/attachments'))return Response.json({files:[{id:sha(data),sha256:sha(chunk),size:data.length,name:'bad'}]});
    return request(url,init);
  }),/integrity/);
});

test('file grants are task-scoped and implementations cannot write',async()=>{
  const id=crypto.randomUUID(),other=crypto.randomUUID();
  const db={prepare:()=>({bind:()=>({first:()=>({archived_at:null})})})};
  const post=new Request('https://control.test/v1/tasks/'+id+'/attachments?name=file.txt',{method:'POST',body:'x'});
  for(const who of [{type:'planner',taskId:other},{type:'agent',taskId:id},'outside@example.com']){
    assert.equal((await taskAttachments(who,post,{DB:db})).status,403);
  }
});
