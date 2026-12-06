import {observeRetiredGithubReviews} from './retired-github-reviews.mjs';
import {observeQueuedConflictResolutions} from './native-rework.mjs';
import {refreshPlanningGithubReviews} from './planning-github-review.mjs';
import {attachmentRoute,taskAttachments,workerAttachmentIdentity} from './task-attachments.mjs';
import {executePlanning,reconcilePlanning} from './native-planning.mjs';
import {authenticateNoteWorker,taskNotes} from './task-notes.mjs';
import {chatgptMcp} from './chatgpt-mcp.mjs';
import {refreshRecoveredReviews} from './recovered-cabinitron-review.mjs';
import { scheduleBoardObservations } from './native-task-board.mjs';
import { executeNativeAttempt, flushNativeOutbox, reconcileNativeRunnerStops, reconcileStandaloneReleaseSlots, expireUnstartedForceRuns, reconcileNativeTasks } from './native-tasks.mjs';
import { executeRepositoryPublication, flushRepositoryPublications } from './repository-publication.mjs';
import { repositoryStore } from './repository-store.mjs';
import { executeStandaloneCodex } from './standalone-codex.mjs';
import { executeStandaloneProof, standaloneStatus, submitStandalone } from './standalone-dispatch.mjs';

const queueHandlers = new Map([
  ['native_planning',(env,id,attempts)=>executePlanning(env,id,attempts,'scheduled')],
  ['native_codex', executeNativeAttempt],
  ['native_repository_publish', executeRepositoryPublication],
  ['standalone_proof', executeStandaloneProof],
  ['standalone_codex', executeStandaloneCodex],
]);
const retiredMessageTypes = new Set(['intake', 'dispatch', 'revision']);

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if(pathname.startsWith('/v1/')&&attachmentRoute.test(pathname)){
      const identity=await workerAttachmentIdentity(request,env);
      return identity?taskAttachments(identity,request,env):new Response(null,{status:401});
    }
    const notePath=/^\/v1\/tasks\/([0-9a-f-]+)\/notes$/.exec(pathname);
    if(notePath) {
      const identity=await authenticateNoteWorker(request,env);
      if(!identity)return Response.json({error:'Unauthorized'},{status:401});
      let body={};
      if(request.method==='GET') {
        const params=new URL(request.url).searchParams;
        for(const key of ['after','limit'])if(params.has(key))body[key]=Number(params.get(key));
      }else if(request.method==='POST') {
        const raw=await request.text();if(new TextEncoder().encode(raw).length>40000)return new Response(null,{status:413});
        try{body=JSON.parse(raw);}catch{return new Response(null,{status:400});}
      }else return new Response(null,{status:405});
      return taskNotes(identity,request.method,notePath[1],body,env);
    }
    if(pathname==='/v1/task-notes/mcp') {
      const identity=await authenticateNoteWorker(request,env);
      if(!identity)return Response.json({error:'Unauthorized'},{status:401});
      if(request.method!=='POST')return new Response(null,{status:405});
      const raw=await request.text();
      if(new TextEncoder().encode(raw).length>40000)return new Response(null,{status:413});
      let message;try{message=JSON.parse(raw);}catch{return new Response(null,{status:400});}
      return chatgptMcp(identity,message,env);
    }
    if (request.method === 'POST' && pathname === '/v1/repositories/store') return repositoryStore(request, env);
    if (request.method === 'POST' && pathname === '/v1/standalone/tasks') return submitStandalone(request, env);
    if (request.method === 'GET' && /^\/v1\/standalone\/tasks\/[0-9a-f-]+$/.test(pathname)) {
      return standaloneStatus(request, env, pathname.split('/').at(-1));
    }
    if (request.method === 'GET' && pathname === '/health') return Response.json({ ok: true, service: 'metis-control-plane' });
    return Response.json({ error: 'not found' }, { status: 404 });
  },
  async queue(batch, env) {
    const planning=batch.messages.filter(message=>message.body?.type==='native_planning');
    const ordinary=batch.messages.filter(message=>message.body?.type!=='native_planning');
    await Promise.all([consumeMessages(planning,env),consumeMessages(ordinary,env)]);
  },
  async scheduled(_controller, env) {
    const outboxes = [
      ['Unstarted force runs', expireUnstartedForceRuns],
      ['Native runner reconciliation', reconcileNativeRunnerStops],
      ['Standalone runner reconciliation', reconcileStandaloneReleaseSlots],
      ['Recovered review observation', refreshRecoveredReviews],
      ['Retired GitHub review observation',observeRetiredGithubReviews],
      ['Queued conflict resolution observation',observeQueuedConflictResolutions],
      ['Recovered planning review observation',refreshPlanningGithubReviews],
      ['Task intake',reconcilePlanning],
      ['Native scheduler', reconcileNativeTasks],
      ['Native task', flushNativeOutbox],
      ['Repository observation scheduling', scheduleBoardObservations],
      ['Repository publication', flushRepositoryPublications],
    ];
    for (const [label, flush] of outboxes) {
      try { await flush(env); }
      catch { console.error(label + ' outbox unavailable'); }
    }
  },
};

async function consumeMessages(messages,env){
  for (const message of messages) {
    const { type, taskId } = message.body ?? {};
    // Messages admitted before cutover may remain in the shared queue.
    if (retiredMessageTypes.has(type)) {
      message.ack();
      continue;
    }
    try {
      const handler = queueHandlers.get(type);
      if (!handler) throw Error('Unknown queue message type');
      await handler(env, taskId, message.attempts);
      message.ack();
    } catch (error) {
      console.error('Queue operation failed', { messageId: message.id, error: String(error) });
      message.retry();
    }
  }
}
