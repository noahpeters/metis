function check(condition,message){if(!condition)throw new Error(message);}


import {cabinitronRepository} from '../../src/repository-adapters/ui-evidence.mjs';
export {cabinitronRepository};
export const cabinitronReviewOrigin='https://cabinitron.com';
export const cabinitronReviewPurpose='cabinitron-review-publisher';
const revision=/^[a-f0-9]{40}$/;
const reviewPath='/api/operator/reviews';

export function cabinitronReviewTransport({origin,token},fetchImpl=fetch){
  return async (url,options)=>{
    const target=new URL(url);
    check(target.origin===cabinitronReviewOrigin&&!target.search&&!target.hash,'invalid_cabinitron_review_target');
    return fetchImpl(origin,{method:'POST',redirect:'error',signal:options.signal,
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:JSON.stringify({path:target.pathname,method:options.method,body:options.body?JSON.parse(options.body):undefined})});
  };
}

export async function cabinitronReviewRequest(service,branch,{path,method,body}={}){
  check(/^codex\/metis-[a-f0-9]{40}$/.test(branch),'invalid_cabinitron_review_branch');
  const callback=(suffix,init)=>service.fetch(new Request('https://review.internal'+suffix,{
    ...init,headers:{'X-Review-Actor':'service:metis','content-type':'application/json'},
  }));
  const read=async id=>{
    check(/^[a-f0-9]{32}$/.test(id),'invalid_cabinitron_review_id');
    const response=await callback('/reviews/'+id);
    if(!response.ok)return response;
    const data=await response.json();
    check(data?.revision?.branch===branch,'cabinitron_review_branch_mismatch');
    return Response.json(data);
  };
  if(path===reviewPath&&method==='GET'){
    const response=await callback('/reviews/list?q='+encodeURIComponent(branch));
    if(!response.ok)return response;
    const {items,total}=await response.json();
    check(Array.isArray(items)&&Number.isSafeInteger(total)&&items.length===total,'cabinitron_review_lookup_incomplete');
    const matches=items.filter(item=>item.branch===branch);
    check(matches.length<=1,'ambiguous_provider_review');
    if(!matches.length)return Response.json([]);
    const detail=await read(matches[0].id);
    return detail.ok?Response.json([(await detail.json()).revision]):detail;
  }
  if(method==='GET'&&path?.startsWith(reviewPath+'/'))return read(path.slice(reviewPath.length+1));
  check(method==='POST'&&path===reviewPath&&body?.branch===branch&&revision.test(body.head)&&revision.test(body.base),'cabinitron_review_operation_rejected');
  // Only the normal submit fields cross the binding. Approval, parent chains,
  // replacement and auto-land are unavailable to the service identity.
  const {head,base,title,description,uiChange,beforeMedia,afterMedia}=body;
  return callback('/reviews',{method:'POST',body:JSON.stringify({branch,head,base,title,description,uiChange,beforeMedia,afterMedia})});
}
