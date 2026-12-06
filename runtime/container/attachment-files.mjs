import {createHash} from 'node:crypto';
import {mkdir, open, readdir, writeFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import {join} from 'node:path';

export const fileLimit=15*1024*1024;
export function safeName(name){
  return typeof name==='string'&&name.length>0&&name===name.trim()&&name!=='.'&&name!=='..'&&!/[\\/\x00-\x1f\x7f]/u.test(name)&&Buffer.byteLength(name)<=240;
}
export async function prepareAttachments(root,access,request=fetch){
  const headers={authorization:'Bearer '+access.token};
  const response=await request(access.url,{headers,redirect:'error',signal:AbortSignal.timeout(30000)});
  if(!response.ok)throw Error('attachment_list_unavailable');
  const {files}=await response.json();
  const input=join(root,'task-files'),output=join(root,'planner-files');
  await mkdir(input,{mode:0o700});await mkdir(output,{mode:0o700});
  const manifest=[];
  for(const {id,sha256,size,name} of files){
    if(!/^[a-f0-9]{64}$/.test(id)||!safeName(name)||!Number.isSafeInteger(size)||size<0||size>fileLimit)throw Error('invalid_attachment');
    const download=await request(access.url+'/'+id,{headers,redirect:'error',signal:AbortSignal.timeout(30000)});
    if(!download.ok||Number(download.headers.get('content-length'))!==size)throw Error('attachment_download_failed');
    const bytes=Buffer.from(await download.arrayBuffer());
    if(bytes.length!==size||createHash('sha256').update(bytes).digest('hex')!==sha256)throw Error('attachment_integrity_failed');
    const dir=join(input,id);
    await mkdir(dir);
    const path=join(dir,name);
    await writeFile(path,bytes,{mode:0o444,flag:'wx'});
    manifest.push({id,name,size,sha256,path});
  }
  const index=join(input,'manifest.json');
  await writeFile(index,JSON.stringify(manifest),{flag:'wx',mode:0o400});
  return {index,output,manifest};
}
export async function publishPlannerFiles(folder,access,secrets,request=fetch){
  for(const entry of await readdir(folder,{withFileTypes:true})){
    if(!entry.isFile()||!safeName(entry.name))throw Error('planner_attachment_invalid');
    const handle=await open(join(folder,entry.name),constants.O_RDONLY|constants.O_NOFOLLOW);
    try{
      const stat=await handle.stat();
      if(!stat.isFile()||stat.nlink!==1||stat.size>fileLimit)throw Error('planner_attachment_invalid');
      const bytes=await handle.readFile();
      if(bytes.length!==stat.size||secrets.some(s=>bytes.includes(Buffer.from(s))))throw Error('planner_attachment_invalid');
      const url=new URL(access.url);url.searchParams.set('name',entry.name);
      const result=await request(url,{method:'POST',headers:{authorization:'Bearer '+access.token},redirect:'error',signal:AbortSignal.timeout(30000),body:bytes});
      if(!result.ok)throw Error('planner_attachment_upload_failed');
    }finally{await handle.close();}
  }
}
