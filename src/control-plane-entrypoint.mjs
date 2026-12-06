import {taskAttachments} from './task-attachments.mjs';
import {dashboardForIdentity} from './dashboard.mjs';
import { WorkerEntrypoint, WorkflowEntrypoint } from 'cloudflare:workers';
import {executePlanning} from './native-planning.mjs';
import worker from './index.mjs';
import { chatgptMcp } from './chatgpt-mcp.mjs';
import { nativeTasksForIdentity } from './native-tasks.mjs';
import { repositoryAdministration } from './repository-admin.mjs';
import { runRepositoryExecution } from './repository-execution-workflow.mjs';
import { emailAllowed } from './ui/auth.mjs';

async function rpcResult(response) {
  return { status: response.status, body: await response.text() };
}

export class RepositoryExecution extends WorkflowEntrypoint {
  run(event,step) {
    if(event.payload.stage==='planning'){
      return step.do('execute intake plan',{timeout:'30 minutes',retries:{limit:3,delay:'30 seconds',backoff:'exponential'}},
        ({attempt})=>executePlanning(this.env,event.payload.id,attempt,'direct'));
    }
    return runRepositoryExecution(this.env,event.payload.id,step);
  }
}

export default class MetisControlPlane extends WorkerEntrypoint {
  fetch(request) { return worker.fetch(request, this.env); }
  queue(batch) { return worker.queue(batch, this.env); }
  scheduled(controller) { return worker.scheduled(controller, this.env); }

  async repositoryAdministration(email, method, body, taskChoices, discovery) {
    return rpcResult(await repositoryAdministration(email, method, body, this.env, taskChoices, discovery));
  }

  taskFiles(email,request) { return taskAttachments(email,request,this.env); }

  async nativeTasks(email, method, path, body, repositoryBinding, query = null, archival = 'unarchived', queue = {}) {
    return rpcResult(await nativeTasksForIdentity(email, method, path, body, this.env, repositoryBinding, {...queue,query,archival}));
  }

  async chatgptMcp(email, message) {
    return rpcResult(await chatgptMcp(email, message, this.env));
  }

  async dashboard(email, options) {
    return rpcResult(await dashboardForIdentity(email, options, this.env));
  }

  async uiStatus(email) {
    return emailAllowed(email)
      ? { status: 200, body: JSON.stringify({ service: 'metis', status: 'operational' }) }
      : { status: 401, body: JSON.stringify({ error: { message: 'Verified identity required' } }) };
  }
}
