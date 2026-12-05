// Private stdio tools. The planner can inspect inputs and compose output files
// without a shell, network credentials, or write access to the repository.
import {readlineInterface} from './planner-file-wire.mjs';
import {open,readFile,mkdtemp,rename,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {fileLimit,safeName} from './attachment-files.mjs';

const string={type:'string'};
const offset={type:'integer',minimum:0};
const descriptor=(name,description,properties,required)=>({name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}});
const catalog=[
  descriptor('read_reference','Read a portion of an attached UTF-8 file or base64 bytes. Use the returned next byte offset to continue.',{id:string,offset,encoding:{enum:['utf8','base64']}},['id']),
  descriptor('write_attachment','Create a task file in successive chunks. Start at byte offset 0. Use final=true on the last chunk. A finished file is attached when this plan returns.',{name:string,offset,encoding:{enum:['utf8','base64']},content:string,final:{type:'boolean'}},['name','offset','encoding','content','final'])
];
export async function plannerTools(index,output){
  const files=new Map(JSON.parse(await readFile(index,'utf8')).map(f=>[f.id,f]));
  const scratch=await mkdtemp(join(output,'../planner-drafts-'));
  const finished=new Set();
  return {catalog,async call(name,a){
    if(name==='read_reference'){
      const f=files.get(a.id),start=a.offset??0;
      if(!f||!Number.isSafeInteger(start)||start<0||start>f.size)throw Error('Invalid attachment or offset.');
      const handle=await open(f.path,'r');
      try{
        const bytes=Buffer.alloc(Math.min(16000,f.size-start));
        await handle.read(bytes,0,bytes.length,start);
        let end=bytes.length;
        if(a.encoding!=='base64'&&start+end<f.size){
          const next=Buffer.alloc(1);await handle.read(next,0,1,start+end);
          if((next[0]&192)===128){while(end>0&&(bytes[end-1]&192)===128)end--;if(end>0)end--;}
        }
        return {content:bytes.subarray(0,end).toString(a.encoding==='base64'?'base64':'utf8'),next:start+end<f.size?start+end:null};
      }finally{await handle.close();}
    }
    if(name!=='write_attachment'||!safeName(a.name)||finished.has(a.name)||!Number.isSafeInteger(a.offset)||a.offset<0||
      typeof a.content!=='string'||!['utf8','base64'].includes(a.encoding)||typeof a.final!=='boolean')throw Error('Invalid attachment chunk.');
    const bytes=Buffer.from(a.content,a.encoding);
    if(a.encoding==='base64'&&bytes.toString('base64')!==a.content)throw Error('Invalid base64.');
    if(a.offset+bytes.length>fileLimit)throw Error('Each attachment can be up to 15 MB.');
    const path=join(scratch,a.name),handle=await open(path,'a+',0o600);
    try{
      if((await handle.stat()).size!==a.offset)throw Error('Chunk offset differs from current file size.');
      await handle.writeFile(bytes);
    }finally{await handle.close();}
    if(a.final){await rename(path,join(output,a.name));finished.add(a.name);}
    return {name:a.name,size:a.offset+bytes.length,finished:a.final};
  },async complete(){await rm(scratch,{recursive:true,force:true});}};
}
if(process.argv[1]===new URL(import.meta.url).pathname){
  const tools=await plannerTools(process.argv[2],process.argv[3]);
  await readlineInterface(tools);
}
