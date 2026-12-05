import {useEffect,useState} from 'react';
import {Panel,Status} from '@from-trees/ui';

export function TaskAttachments({taskId,archived}){
  const base='/api/tasks/'+taskId+'/attachments';
  const [files,setFiles]=useState(null),[error,setError]=useState(''),[uploading,setUploading]=useState(false);
  const [version,setVersion]=useState(0);
  useEffect(()=>{
    const abort=new AbortController();
    const load=async()=>{
      try{
        const r=await fetch(base,{signal:abort.signal});
        if(!r.ok)throw Error('Could not load attachments.');
        const data=await r.json();
        if(!abort.signal.aborted)setFiles(data.files);
      }catch(e){if(!abort.signal.aborted)setError(e.message);}
    };
    void load();
    return ()=>abort.abort();
  },[base,version]);
  async function upload(event){
    const selected=Array.from(event.target.files);
    event.target.value='';
    if(!selected.length)return;
    setError('');setUploading(true);
    try{
      for(const file of selected){
        if(file.size>15*1024*1024)throw Error(file.name+' exceeds the 15 MB limit.');
        const r=await fetch(base+'?'+new URLSearchParams({name:file.name}),{method:'POST',body:file});
        if(!r.ok)throw Error((await r.json()).error?.message??'Upload failed.');
      }
    }catch(e){setError(e.message);}
    finally{setUploading(false);setVersion(v=>v+1);}
  }
  return <Panel title="Attachments">
    {!archived&&<label>Add reference files (up to 15 MB each) <input type="file" multiple disabled={uploading} onChange={upload}/></label>}
    {uploading&&<Status>Uploading files…</Status>}
    {error&&<Status tone="danger">{error}</Status>}
    {files?.length>0&&<ul>{files.map(f=><li key={f.id}><a href={base+'/'+f.id} download={f.name}>{f.name}</a> · {f.size.toLocaleString()} bytes · {f.author.startsWith('planner:')?'Planner':f.author}</li>)}</ul>}
  </Panel>;
}
