# Native task workspace

Métis owns and runs tasks through the Cloudflare Access-protected **Tasks** page.
Use **Filter by repository binding** to see the latest tasks for a repository
alias or standalone work. Historical task bindings remain available.

## Available workflow

1. Create a draft with a title, instructions, and a JSON data object.
2. Edit the draft and select prerequisite tasks. Missing/self/cyclic edges are
   rejected transactionally. Optimistic versions prevent stale changes.
3. Mark ready. This approves execution and freezes instructions, data and
   dependencies. Tasks created Ready through MCP have the same authorization.
   The durable scheduler automatically admits eligible work on its next minute
   tick; there is no second start confirmation. Manual start remains compatible
   and uses the same atomic admission checks.
4. Ready tasks waiting on dependencies, capacity or runner retirement remain
   Ready. The UI, board and MCP expose the waiting reason. A dependency uses its
   **latest** attempt: standalone execution must complete; repository work must
   have a published review, integrated review and integration, and successful
   required deployment evidence for the exact integration revision. Merely
   completing Codex, publishing a review or merging is insufficient.
5. Follow queued, running, transient retry waiting (`retry_wait`) and persistent
   Blocked states. Automatic retries preserve earlier attempts and evidence.
   A lost RPC uses the **same** durable attempt/slice identity; a confirmed
   transient terminal failure may create a new attempt after backoff.
6. Persistent Blocked requires intervention. Resolve the recorded condition and
   press **Unblock** in task details or on its Operations card. This returns the
   task to Ready; the scheduler checks dependencies, capacity and runner state
   before admission. It never executes directly. Prior attempts remain intact.
   Unblocking an unknown runner does not authorize overlapping execution: the
   runtime must first confirm retirement. Runner reconciliation runs each minute.
7. Published, updateable changes retain explicit rework and publication actions.
   Ordinary completed executions cannot be rerun. **Force Immediate Run** remains
   an explicitly confirmed compatibility action with a three-runner ceiling;
   it checks dependencies, persistent blockers and ambiguous runner reservations.

Task data is not silently injected into the model prompt. A configured
`repositoryBinding` now explicitly selects repository preparation and review
publication; see [repository adapter operations](repository-adapters-operations.md).
Tasks without that field retain the standalone execution behavior.

## Operations board

- **Ready** shows approved tasks awaiting eligibility and transient retry waits. Cards show the waiting reason.
- **In progress** shows queued and running attempts.
- **Needs human attention** shows blocked or failed attempts and explicit review, publication, check, or deployment problems.
- **Completed** shows published PRs and diffs awaiting review or deployment. Drafts, cancelled tasks, and completed runs with no submitted change stay in Tasks history.

Cards and task rows open the same task drawer. Métis refreshes published reviews
through the existing repository adapter, at most once per review every ten minutes. Verified
deployment of the exact integrated revision removes the card. For GitHub
repositories, configure required deployment workflows and grant the installed
GitHub App Actions read access so Métis can verify the deployment. A missing
deployment signal keeps the review visible.

## Records and execution

Migration 0023 adds `native_tasks`, `native_task_dependencies`, and
`native_task_attempts`. The attempt UUID is also the existing `standalone_tasks`
UUID, the Queue identity, and the runtime's durable deduplication identity.
The task has a stable ID across attempts. Attempt rows retain the requesting
identity and queue-send time. Existing standalone state events and result JSON
remain authoritative; API reads join them instead of copying completion flags.

A D1 transaction checks dependencies, task version, prior attempts, and the
configured native execution capacity before creating an attempt and standalone row.
It also counts queued or running work from the authenticated standalone diagnostic API.

Queue messages use `native_codex`, invoking the existing subscription-only
executor, receipt validation, retry, and Durable Object deduplication path.
A committed attempt is an outbox record: initial queue-send failure leaves it
queued. The minute cron resends unsent queued attempts and reconciles running receipts with
the same UUID. A crash between send and recording `sent_at` can redeliver safely.
The task and publication outboxes retry independently.

Tasks without repository bindings require no additional infrastructure or secrets.
Repository-backed tasks require the separate read proxy/publisher service and
its credential enrollment; see the adapter operations guide. No new R2 is provisioned. Apply migration 0023 before deploying the control-plane and UI,
using the existing deployment workflow. The cloud runtime and its Credential Broker
binding must already be configured, and its existing admission setting must be
true for a start request to be accepted.

## Execution tracing

`/tasks/<task-id>/attempts/<attempt-id>` opens the retained Metis execution
record: queue/start/completion timestamps, state events, failure category,
result artifacts/evidence, and the exact Codex thread ID when supplied by the
completed runtime receipt. These reads are authenticated at both UI and RPC.

This is not a Codex cloud browser-session URL. The current CLI uses ephemeral
sessions and deletes its workspace; no full session transcript is archived here.
Failed pre-completion runs may have no thread ID. Durable session retention and
provider navigation remain follow-ups. Never manufacture a Codex URL from a CLI
thread ID.

## Independent verification

Using a read-only D1 query, join `native_task_attempts a` to
`standalone_tasks s ON s.id=a.id`, filtered by `a.task_id`. Inspect `s.state`,
`s.result_json`, and `standalone_task_events WHERE task_id=a.id`. A successful
receipt must include the matching attempt ID, included-subscription billing,
completed turn, successful commands, actual thread ID, and confirmed shutdown.
Task completion is derived from this receipt rather than an editable UI flag.

## Validation and boundaries

Automated SQLite tests cover auth, validation, idempotency, stale writes,
self/missing/cyclic dependencies, dependency order, slot reservation, real queue
handler processing, direct database receipt checks, cross-task UUID collision,
outbox recovery, ambiguous failure, and safe explicit retries. Browser tests
exercise the real local UI -> service RPC -> D1 path at desktop/mobile sizes.
The provider receipt in tests is a fixture; these tests do not run paid or
subscription inference and are not a production end-to-end execution claim.

This slice does not add projects, pagination beyond the latest 200 tasks,
running-task cancellation, or full session archives. Repository adapter execution is now available through
configured bindings. GitHub and Cloudflare Artifacts /
Cabinitron adapters should each declare context inputs and output publication
contracts, including producing a branch/PR or an artifact review without a
manual provider-UI step.

The shared source, change, publication, and observation contract is defined in [repository adapters](repository-adapters.md). See the linked operating guide for implemented provider paths and rollout blockers.

## Durable recovery and operator contract

Migration **0031** adds scheduler/recovery timestamps and `native_task_history`.
Apply migrations before deploying the new worker/UI. Existing Ready tasks become
eligible automatically: inventory approved Ready work and available capacity
before rollout. Existing Blocked/failed receipts are inventoried in history and
**never** automatically reclassified as transient, even if runtime reconciliation
later proves shutdown. Existing explicit unblock markers retain their meaning.
No production data is changed by local verification.

The scheduler scans durable state rather than relying on notifications. A missed
Ready event, queue send failure, dead-letter delivery or worker restart therefore
cannot lose scheduling intent. D1 admission transactions recheck version, latest
attempt, dependencies and global capacity. Unsent attempts and stale running
receipts are redelivered; runtime acceptance and repository slice identities
remain durably deduplicated. Queued and running work, plus terminal native runners
without shutdown/retirement evidence, consume capacity. Retiring a runner releases
capacity independently from resolving its persistent task blocker.
Retirement checks rotate durably through unknown runners, so one unavailable
runner cannot prevent later attempts from releasing capacity. Repository-bound
dependencies require review and exact deployment evidence even when an execution
receipt omits its repository result.
Recovery advances the saved execution slice monotonically. Delayed Workflow
steps catch up without contacting a newer runner, and stale slice receipts cannot
overwrite its state or rewind the outbox cursor. Recovery writes also compare the
execution slice atomically, so a delayed transport or Workflow infrastructure
failure cannot defer a newer slice or exhaust its recovery budget.

| Condition | State and recovery |
| --- | --- |
| Dependencies incomplete / capacity occupied | Ready with waiting reason; reevaluate each minute |
| Eligible approved work | Queued through transactional admission and durable outbox |
| Lost runtime RPC / D1 receipt write | Running with `receipt_retry` and persisted backoff; request same identity |
| Known transient service/container receipt with shutdown evidence | `retry_wait`; new attempt when due |
| Authentication, authority, invalid configuration, model blocker, unknown outcome, cleanup unconfirmed | Persistent Blocked/failed; explicit Unblock required |
| Repeated recoverable failures exceed elapsed recovery budget | Persistent blocker with evidence/history; inspect and Unblock |

Automatic new-attempt retries use a fixed allowlist of observed runtime reason
codes: credential broker unavailable; container capacity/unavailable/connection/
timeout categories; selected HTTP 429/5xx results; exited container or missing
receipt. They require `containerStopped: true` and refuse unconfirmed credential
checkin or pending artifact credential revocation. Unknown reason codes require
intervention. An execution timeout is not permission to restart an entire task;
repository continuation uses its checkpointed slice identity and cleanup evidence.

Recovery is configurable using positive integer seconds:
`NATIVE_RETRY_BASE_SECONDS` (60), `NATIVE_RETRY_MAX_SECONDS` (3600), and
`NATIVE_RETRY_BUDGET_SECONDS` (86400). Exponential backoff is capped at one hour;
the default one-day elapsed budget tolerates service incidents while putting
sustained failures on the operations board for intervention. It is an operational
remediation window, not an arbitrary number of attempts. Set it to the service's
incident-response window. New-attempt series carry their original failure time;
explicit Unblock starts a fresh recovery window. Retry deadlines, counts and
failure time persist across restarts. Inspect task history for scheduling,
terminal receipt, retry-budget and unblock evidence. Terminal receipts and new-attempt retry intent commit atomically; a failed write leaves the same runtime identity available for receipt recovery. Workflow infrastructure failures also recover through the durable outbox with the same execution slice. Unstarted immediate runs use the same recovery budget; admission and slow Workflow creation do not immediately block the task. No silent infinite retry.

Exhausted execution retries expose the recovery window, last failure, affected
attempt and required intervention as the persistent blocker in task details,
the operations board and MCP. The original execution receipt remains intact.

Publication and review observation jobs also recover queued or interrupted running
operations using their original operation identity and this backoff/budget policy.
They never rerun the completed execution. Exhausted operation recovery is audited;
restore the repository service and use Retry publication or Refresh review status.
An exhausted job remains in Needs human attention and suppresses automatic new
observation jobs until an operator explicitly requests a fresh operation.
Review observation cannot release a dependency until exact integration/deployment
evidence is received. Task details expose the full actor/time/attempt history.

### Supported unblock API for automation

Use the existing authenticated JSON endpoint:

```http
POST /api/tasks/{task_id}/unblock
Content-Type: application/json

{"version": 7, "request_id": "a-stable-uuid-for-this-unblock"}
```

The automation must resolve the recorded condition first and use its verified
allowed organization identity through the existing Access-protected API. Trusted
internal services may use the existing `CONTROL_PLANE.nativeTasks(email, 'POST',
'/api/tasks/'+id+'/unblock', body)` binding with the authenticated actor identity;
never trust an actor email supplied by an unverified external caller. No new
credential or public unauthenticated endpoint is introduced. MCP `unblock_task`
accepts the same `version` and `request_id`. Fetch the task first and preserve the
request ID across retries. Legacy clients may omit those fields: the server checks
its observed version atomically and derives a token from it. Modern clients should
always send both to protect against stale intent and ambiguous-response retries.

Only persistent blocked/failed tasks can be unblocked. Draft, completed, running,
queued and transient-retry tasks reject the action. Stale versions conflict;
repeating a recorded request by the same actor is a no-op success. Audit history
records the attempt, actor, time, previous version and request ID. Concurrent
unblock, scheduler and manual admission requests cannot create active overlaps.
The response says Ready, and no additional start confirmation is needed.

Task queue priority is a single durable order shared by the Tasks list, native
API, MCP, and automatic Ready dispatch. Migration 0032 preserves the previous
newest-first display order (including ties); subsequent captures append to the
bottom. UUIDs, task versions, and task numbers are independent of priority.
There is currently no task archival operation.

`GET /api/tasks` accepts `repositoryBinding` (`-` means standalone), `search`
(case-insensitive title, repository, or status substring), `status`, `limit`
(1–200), and `offset`. Filtering runs before pagination. The response includes
`total`, `offset`, `limit`, `order_version`, and each task’s `priority_rank`,
`previous_id`, and `next_id`. Neighbors refer to the complete matching queue,
including tasks on adjacent pages. The Tasks list always uses priority sort.

`POST /api/tasks/:id/move` takes `direction` (`up` or `down`), `neighbor_id`,
`order_version`, and `filters` with the same `repositoryBinding`, `search`, and
`status` as the list. Use the returned preceding/following matching ID. The
server validates this neighbor and the queue version inside the write
transaction. Moves insert immediately before/after that matching neighbor and
shift all intervening ranks, preserving every other task’s relative position.
Hidden leading/trailing rows remain in place. Invalid/stale neighbors or queue
versions return 409; refresh the list before trying again. Creation and deletion
also invalidate ordering snapshots. Rank changes leave execution state and task
versions intact. The UI optimistically moves the row and recovers on errors.

Authorized MCP clients use `list_tasks` with `repository_binding`, `search`,
`status`, `offset`, and `limit`, then `move_task` with `task_id`, `direction`,
`neighbor_id`, `order_version`, and API-shaped `filters`. Both interfaces use the
existing organization identity authorization. Ready reconciliation considers
eligible tasks by rank, skips unmet dependencies and other ineligible states,
and retains transactional capacity/admission checks. A changed ordering snapshot
cannot admit a task using the scheduler’s old rank snapshot; it is reconsidered
on reconciliation. Moving queued/running tasks never interrupts an attempt.
