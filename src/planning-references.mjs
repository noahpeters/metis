import {githubHeaders} from './github-installation.mjs';
import {providerAuthorization} from './repository-service.mjs';

const maxFiles=32, maxBytes=48*1024, maxRequests=80;
const encoder=new TextEncoder();
const segment=value=>value&&value!=='.'&&value!=='..'&&!/[\\/\x00-\x1f\x7f]/.test(value);

function parseSource(url){
  const match=/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)(?:\/(blob|tree)\/(.+?))?\/?$/.exec(url);
  if(!match||!segment(match[1])||!segment(match[2]))return null;
  const tail=match[4]?.split('/').map(decodeURIComponent)??[];
  if(tail.some(part=>!segment(part))||tail.length>40)throw Error('Invalid GitHub source path.');
  return {repository:match[1]+'/'+match[2].replace(/\.git$/,''),kind:match[3],tail};
}

class SourceError extends Error {}
export async function readPlanningReferences(urls,{authorize,fetchImpl=fetch}){
  const references=[];
  let fileCount=0,bytes=0,requests=0;
  if(urls.length>8)return {error:'More than eight GitHub sources were supplied. Link the specific dependency files or folders.'};
  for(const url of urls){
    let token;
    try{
      const source=parseSource(url);
      if(!source)throw new SourceError('Invalid GitHub source link.');
      const {repository,tail,kind}=source;
      const base='https://api.github.com/repos/'+repository;
      async function get(path,allowMissing=false){
        async function request(){
          if(++requests>maxRequests)throw new SourceError('Too many source entries. Link narrower files or folders.');
          return fetchImpl(base+path,{headers:githubHeaders(token?'Bearer '+token:null),redirect:'manual',signal:AbortSignal.timeout(10000)});
        }
        let response=await request();
        if(!token&&[401,403,404,429].includes(response.status)){
          token=await authorize(repository);
          if(token)response=await request();
        }
        if(allowMissing&&[404,409,422].includes(response.status))return null;
        if(!response.ok)throw new SourceError('GitHub returned HTTP '+response.status+'. Check the source link and the Métis GitHub App’s read access.');
        return response.json();
      }
      let commit,refLength=0;
      if(!tail.length)[commit]=await get('/commits?per_page=1');
      else {
        // A GitHub URL can contain a branch name with slashes.
        for(let n=1;n<=tail.length;n++){
          const rows=await get('/commits?per_page=1&sha='+encodeURIComponent(tail.slice(0,n).join('/')),true);
          if(rows?.length){[commit]=rows;refLength=n;break;}
        }
      }
      if(!/^[a-f0-9]{40}$/.test(commit?.sha??''))throw new SourceError('Could not resolve the revision. Check the ref and the Métis GitHub App’s read access.');
      async function tree(sha){
        const result=await get('/git/trees/'+sha);
        if(result.truncated||!Array.isArray(result.tree))throw new SourceError('GitHub returned an incomplete directory listing. Link a narrower source.');
        return result.tree;
      }
      const parts=tail.slice(refLength);
      let entry={type:'tree',sha:commit.commit.tree.sha};
      for(const part of parts){
        if(entry?.type!=='tree'){entry=null;break;}
        entry=(await tree(entry.sha)).find(item=>item.path===part);
      }
      if(!entry||(kind==='blob'&&entry.type!=='blob')||(kind==='tree'&&entry.type!=='tree'))throw new SourceError('The linked file or folder is missing at '+commit.sha+'.');
      const files=[];
      async function collect(item,path){
        if(item.type==='tree'){
          for(const child of await tree(item.sha)){
            if(!segment(child.path))throw new SourceError('Unsupported file name.');
            await collect(child,path?path+'/'+child.path:child.path);
          }
          return;
        }
        if(item.type!=='blob'||!['100644','100755'].includes(item.mode))throw new SourceError('The dependency includes a symlink or submodule. Link the required source directly.');
        if(++fileCount>maxFiles||!Number.isSafeInteger(item.size)||bytes+item.size>maxBytes)
          throw new SourceError('The dependency exceeds the planning file or size limit. Link narrower files or folders.');
        const blob=await get('/git/blobs/'+item.sha);
        if(blob.encoding!=='base64'||blob.sha!==item.sha||blob.size!==item.size)throw new SourceError('GitHub returned an incomplete source file.');
        const raw=Uint8Array.from(atob(blob.content),c=>c.charCodeAt(0));
        if(raw.length!==item.size||raw.includes(0))throw new SourceError('The dependency includes a binary or incomplete file. Link the text sources.');
        let content;
        try{content=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw);}catch{throw new SourceError('The dependency includes a non-UTF-8 file. Link the text sources.');}
        bytes+=raw.length;
        files.push({path,content});
      }
      await collect(entry,parts.join('/'));
      if(!files.length)throw new SourceError('The linked source contains no files.');
      references.push({url,repository,commit:commit.sha,files});
      if(encoder.encode(JSON.stringify(references)).length>64*1024)throw new SourceError('The dependency handoff is too large. Link narrower files or folders.');
    }catch(error){
      return {error:url+' — '+(error instanceof SourceError?error.message:'GitHub source retrieval failed. Check the link and repository read access, then retry planning.')};
    }finally{
      if(token)await fetchImpl('https://api.github.com/installation/token',{method:'DELETE',headers:githubHeaders('Bearer '+token),redirect:'manual',signal:AbortSignal.timeout(5000)}).catch(()=>{});
    }
  }
  return {references};
}

export function planningReferencesForService(env,urls){
  return readPlanningReferences(urls,{authorize:async repository=>{
    const config={source:{adapter:'github',repository},discoverInstallation:true};
    try{return (await providerAuthorization(env,config,false)).token;}catch{return null;}
  }});
}
