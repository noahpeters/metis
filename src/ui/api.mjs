import {attachmentRoute} from '../task-attachments.mjs';
const repositoryRoutes=new Set(["/api/repository-registrations","/api/task-repositories","/api/repository-options"]);
export const allowedApiRequest = (method, pathname) => (pathname.startsWith("/api/")&&attachmentRoute.test(pathname)&&["GET","POST"].includes(method)) || (method === "GET" && pathname === "/api/dashboard") || (method==="GET"&&repositoryRoutes.has(pathname)&&pathname!=="/api/repository-options")||(method==="POST"&&["/api/repository-registrations","/api/repository-options"].includes(pathname))|| ((method === "GET" && (/^\/api\/tasks(?:\/[0-9a-f-]+(?:\/notes)?)?$/.test(pathname) || pathname === "/api/tasks/board")) || (method === "POST" && /^\/api\/tasks(?:\/[0-9a-f-]+\/(?:move|notes|edit|dependencies|ready|cancel|start|force-run|unblock|rework|publish|observe|recover-evidence|reconcile-review|attach-review|attach-github-review|archive|restore|revise-held))?$/.test(pathname))) || (method === "GET" && pathname === "/api/status");

export async function proxyApi(request, env, identity) {
  const url = new URL(request.url);
  if (!allowedApiRequest(request.method, url.pathname)) return response({ error: { code: "not_found", message: "API route is not allowed" } }, 404);
  let upstream;
  if(attachmentRoute.test(url.pathname)){
    if(request.method==='POST'&&request.headers.get('origin')!==url.origin)return response({error:{message:'Cross-origin uploads are forbidden.'}},403);
    try{return await env.CONTROL_PLANE.taskFiles(identity.email,request);}
    catch{return response({error:{message:'Attachment storage is temporarily unavailable.'}},503);}
  }
  if(url.pathname==='/api/dashboard'){
    if([...url.searchParams.keys()].some(k=>!['days','repository'].includes(k))||['days','repository'].some(k=>url.searchParams.getAll(k).length>1))return response({error:{message:'Invalid dashboard filters'}},400);
    try{
      upstream=await env.CONTROL_PLANE.dashboard(identity.email,Object.fromEntries(url.searchParams));
      return new Response(upstream.body,{status:upstream.status,headers:{'content-type':'application/json','cache-control':'no-store'}});
    }catch{return response({error:{message:'Dashboard is temporarily unavailable'}},503);}
  }
  if(repositoryRoutes.has(url.pathname)){
    let body=null;
    if(request.method==="POST"){
      if(request.headers.get("origin")!==url.origin)return response({error:{message:"Cross-origin writes are forbidden."}},403);
      if(request.headers.get("content-type")?.split(";")[0]!=="application/json")return response({error:{message:"JSON content type is required."}},415);
      const reader=request.body?.getReader();
      if(!reader)return response({error:{message:"A JSON request is required."}},400);
      const decoder=new TextDecoder();
      let size=0,raw="";
      try{
        for(;;){
          const {value,done}=await reader.read();
          if(done)break;
          size+=value.length;
          if(size>16000){await reader.cancel();return response({error:{message:"Request too large."}},413);}
          raw+=decoder.decode(value,{stream:true});
        }
        body=JSON.parse(raw+decoder.decode());
      }catch{return response({error:{message:"Invalid JSON."}},400);}
    }
    try{upstream=await env.CONTROL_PLANE.repositoryAdministration(identity.email,request.method,body,url.pathname==="/api/task-repositories",url.pathname==="/api/repository-options");}
    catch{return response({error:{message:"The repository service is temporarily unavailable."}},503);}
    return new Response(upstream.body,{status:upstream.status,headers:{"content-type":"application/json","cache-control":"no-store"}});
  }
  if (url.pathname.startsWith("/api/tasks")) {
    let body=null;
    if(request.method === "POST") {
      if(request.headers.get("origin") && request.headers.get("origin")!==url.origin) return response({error:{message:"Cross-origin writes are forbidden"}},403);
      if(!request.headers.get("content-type")?.startsWith("application/json")) return response({error:{message:"JSON content type is required"}},415);
      if(Number(request.headers.get("content-length"))>40000) return response({error:{message:"Request too large"}},413);
      const raw=await request.text();
      if(new TextEncoder().encode(raw).length>40000) return response({error:{message:"Request too large"}},413);
      try { body=JSON.parse(raw); } catch { return response({error:{message:"Invalid JSON"}},400); }
    }
    if(request.method==='GET'&&url.pathname.endsWith('/notes')){body={};for(const k of ['after','limit'])if(url.searchParams.has(k))body[k]=Number(url.searchParams.get(k));}
    const filters = url.searchParams.getAll('repositoryBinding');
    if (filters.length > 1 || (filters.length && !(request.method === 'GET' && url.pathname === '/api/tasks')))
      return response({ error: { message: 'Invalid repository binding filter' } }, 400);
    const queries=url.searchParams.getAll('q');
    if(queries.length>1||(queries.length&&!(request.method==='GET'&&url.pathname==='/api/tasks'))||queries.some(q=>q.length>200))
      return response({error:{message:'Invalid task search'}},400);
    const archival = url.searchParams.getAll('archival');
    if(archival.length>1 || (archival.length && (!(request.method==='GET' && url.pathname==='/api/tasks') || !['unarchived','archived','all'].includes(archival[0]))))
      return response({error:{message:'Invalid archival filter'}},400);
    const queue = {};
    for(const name of ['search','status','limit','offset']){
      const values=url.searchParams.getAll(name);
      if(!values.length)continue;
      if(values.length!==1||request.method!=='GET'||url.pathname!=='/api/tasks')
        return response({error:{message:'Invalid queue filters or pagination'}},400);
      queue[name]=['limit','offset'].includes(name)?Number(values[0]):values[0];
    }
    try { upstream=await env.CONTROL_PLANE.nativeTasks(identity.email,request.method,url.pathname,body,filters[0] ?? null,queries[0] ?? null,archival[0] ?? 'unarchived',queue); }
    catch { return response({error:{message:"Task service is temporarily unavailable"}},503); }
    return new Response(upstream.body,{status:upstream.status,headers:{"content-type":"application/json","cache-control":"no-store"}});
  }
  try {
    upstream = await env.CONTROL_PLANE.uiStatus(identity.email);
    return new Response(upstream.body, { status: upstream.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  } catch { return response({ error: { message: "Métis status is temporarily unavailable" } }, 503); }
}

export function response(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
