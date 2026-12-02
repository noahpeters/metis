import { scheduleBoardObservations } from './native-task-board.mjs';
import { executeNativeAttempt, flushNativeOutbox, reconcileNativeRunnerStops, expireUnstartedForceRuns, reconcileNativeTasks } from './native-tasks.mjs';
import { executeRepositoryPublication, flushRepositoryPublications } from './repository-publication.mjs';
import { repositoryStore } from './repository-store.mjs';
import { executeStandaloneCodex } from './standalone-codex.mjs';
import { executeStandaloneProof, standaloneStatus, submitStandalone } from './standalone-dispatch.mjs';

const queueHandlers = new Map([
  ['native_codex', executeNativeAttempt],
  ['native_repository_publish', executeRepositoryPublication],
  ['standalone_proof', executeStandaloneProof],
  ['standalone_codex', executeStandaloneCodex],
]);
const retiredMessageTypes = new Set(['intake', 'dispatch', 'revision']);

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method === 'POST' && pathname === '/v1/repositories/store') return repositoryStore(request, env);
    if (request.method === 'POST' && pathname === '/v1/standalone/tasks') return submitStandalone(request, env);
    if (request.method === 'GET' && /^\/v1\/standalone\/tasks\/[0-9a-f-]+$/.test(pathname)) {
      return standaloneStatus(request, env, pathname.split('/').at(-1));
    }
    if (request.method === 'GET' && pathname === '/health') return Response.json({ ok: true, service: 'metis-control-plane' });
    return Response.json({ error: 'not found' }, { status: 404 });
  },
  async queue(batch, env) {
    for (const message of batch.messages) {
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
  },
  async scheduled(_controller, env) {
    const outboxes = [
      ['Unstarted force runs', expireUnstartedForceRuns],
      ['Native runner reconciliation', reconcileNativeRunnerStops],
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
