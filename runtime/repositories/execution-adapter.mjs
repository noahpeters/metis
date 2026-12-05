import {createRepositoryAdapter} from './adapter.mjs';
import {check} from './store.mjs';
import {cabinitronRepository} from './cabinitron-review.mjs';
// A replace/delete file manifest is the binary-safe patch format. No source
// write credentials or provider write operations exist in this execution adapter.
export function createExecutionAdapter(config,store,{fetchImpl=fetch,artifactsInbox,retainedRoot}={}) {
  const {broker,source}=config;
  const origin=source.adapter==='github'?'https://github.com':config.reviewOrigin;
  const localBaseline=(source.adapter==='github'&&source.repository==='noahpeters/ftops'&&config.localBaseline===true)||
    (source.adapter==='artifacts'&&source.repository===cabinitronRepository&&config.localBaseline===true);
  const local=createRepositoryAdapter({source,parentReview:config.parentReview,remote:config.remote,store,retainedRoot,localBaseline,refreshAuthorization:!!artifactsInbox,authorization:artifactsInbox?.authorization??(async()=>config.authorization),provider:{origin}});
  const call=async(operation,payload)=>{
    const response=await fetchImpl(broker.origin,{method:'POST',redirect:'error',headers:{authorization:'Bearer '+broker.token,'content-type':'application/json'},body:JSON.stringify({operation,...payload}),signal:AbortSignal.timeout(390000)});
    check(response.ok,'repository_publisher_rejected');const result=await response.json();check(result.ok,result.reason??'repository_publisher_blocked');return result.value;
  };
  return {...local,publish:({intent})=>call('publish',{intent}),update:({intent})=>call('update',{intent}),reconcile:({intent})=>call('reconcile',{intent}),readChange:({publication})=>call('readChange',{publication}),observe:({publication})=>call('observe',{publication})};
}
