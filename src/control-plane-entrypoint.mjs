import {repositoryAdministration} from './repository-admin.mjs';
import { nativeTasksForIdentity } from './native-tasks.mjs';
import { WorkerEntrypoint } from "cloudflare:workers";
import worker, { resumeReadyBacklog, uiStatusForIdentity } from "./index.mjs";
import { nudgeReadyWorkForIdentity, pacingOverviewForIdentity, reenergizeCapacityForIdentity } from "./pacing-api.mjs";
import { repositoryOverviewForIdentity, revalidateRepositoryForIdentity } from "./recovery-admin.mjs";
import { administerIssueForIdentity } from "./issue-admin.mjs";

async function rpcResult(response) {
  return { status: response.status, body: await response.text() };
}

export default class MetisControlPlane extends WorkerEntrypoint {
  fetch(request) { return worker.fetch(request, this.env); }
  queue(batch) { return worker.queue(batch, this.env); }
  scheduled(controller) { return worker.scheduled(controller, this.env); }

  async repositoryAdministration(email,method,body,taskChoices) { return rpcResult(await repositoryAdministration(email,method,body,this.env,taskChoices)); }

  async nativeTasks(email,method,path,body) { return rpcResult(await nativeTasksForIdentity(email,method,path,body,this.env)); }

  async uiStatus(email) {
    return rpcResult(uiStatusForIdentity(email));
  }

  async pacingOverview(email) {
    return rpcResult(await pacingOverviewForIdentity(email, this.env));
  }

  async nudgeReadyWork(email) {
    return rpcResult(await nudgeReadyWorkForIdentity(email, () => resumeReadyBacklog(this.env)));
  }

  async reenergizeCapacity(email, body) {
    const request = new Request("https://rpc.invalid/internal/ui/capacity/reenergize", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return rpcResult(await reenergizeCapacityForIdentity(email, request, this.env, () => resumeReadyBacklog(this.env)));
  }

  async repositoryOverview(email) { return rpcResult(await repositoryOverviewForIdentity(email, this.env)); }

  async revalidateRepository(email, body, idempotencyKey) {
    const request = new Request("https://rpc.invalid/internal/ui/repositories/revalidate", { method: "POST", headers: { "content-type": "application/json", "Idempotency-Key": idempotencyKey || "" }, body: JSON.stringify(body) });
    return rpcResult(await revalidateRepositoryForIdentity(email, request, this.env, () => resumeReadyBacklog(this.env)));
  }

  async administerIssue(email, body, idempotencyKey, action) {
    const request = new Request("https://rpc.invalid/internal/ui/issues/admin", { method: "POST", headers: { "content-type": "application/json", "Idempotency-Key": idempotencyKey || "" }, body: JSON.stringify(body) });
    return rpcResult(await administerIssueForIdentity(email, request, this.env, () => resumeReadyBacklog(this.env), action));
  }
}
