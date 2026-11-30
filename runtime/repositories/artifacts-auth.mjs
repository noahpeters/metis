import {randomUUID} from 'node:crypto';
import {AdapterError,check} from './store.mjs';

// In-memory mailbox between a trusted Worker and its private container port.
// Source checkout closes it before any repository code or agent can run.
export function createArtifactsInbox(key,{remote,scope}) {
  let pending,grant,closed=false;
  async function request(operation) {
    check(!pending,'artifacts_credential_request_in_progress');
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        pending=null;
        reject(new AdapterError('artifacts_credential_broker_unavailable'));
      },15000);
      pending={id:randomUUID(),operation,resolve(result){
        clearTimeout(timer);
        pending=null;
        resolve(result);
      }};
    });
  }
  return {
    async authorization(refresh=false) {
      check(!closed,'artifacts_credential_session_closed');
      if(!refresh&&grant&&grant.expiresAt>Date.now()+15_000)return 'Bearer '+grant.token;
      grant=undefined;
      const result=await request('issue');
      if(result.kind!=='granted')throw new AdapterError(result.kind==='denied'?'artifacts_repository_access_denied':'artifacts_credential_broker_unavailable');
      // The native provider owns the token format. Accept opaque HTTP-safe
      // values while checking their bound remote, scope and expiry separately.
      check(result.remote===remote&&result.scope===scope&&Number.isSafeInteger(result.expiresAt)&&result.expiresAt>Date.now()&&
        typeof result.token==='string'&&result.token.length>0&&result.token.length<=4096&&!/[^!-~]/.test(result.token),'artifacts_credential_invalid');
      grant=result;
      return 'Bearer '+grant.token;
    },
    async close() {
      if(closed)return;
      grant=undefined;
      closed=true;
      const result=await request('close');
      check(result.kind==='closed','artifacts_credential_revocation_pending');
    },
    message(method,presented,body) {
      if(presented!==key||!pending)return null;
      if(method==='GET')return {id:pending.id,operation:pending.operation};
      if(method==='POST'&&body?.id===pending.id&&typeof body.result?.kind==='string')pending.resolve(body.result);
      return null;
    }
  };
}
