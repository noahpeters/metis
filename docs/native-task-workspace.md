# Native task workspace

Métis owns and runs tasks through the Cloudflare Access-protected **Tasks** page.
Use **Filter by repository binding** to see the latest tasks for a repository
alias or standalone work. Historical task bindings remain available.

Each task has an immutable numeric `number`, displayed as **#123**, alongside
its existing UUID. Use **Find task by number or title** for a global search;
the table's Search control filters the loaded snapshot. API clients can use
`GET /api/tasks/123` or `GET /api/tasks?q=%23123`; MCP supports
`get_task(task_id: "123")` and `list_tasks(query: "#123")`. Numbers are included
in creation, list, detail, board and dependency responses. Writes and generated
links continue using UUIDs.

Migration 0032 backfills tasks in ascending `(created_at, id)` order and assigns
future numbers atomically in the insert transaction, including legacy inserts.
The number ledger retains reservations after deletion; restoring the same UUID
keeps its original number. Cancelling or restoring tasks never renumbers them.
Apply the migration before deploying code that reads numbers.

## Available workflow

1. Create a draft with a title, instructions, and a JSON data object.
2. Edit the draft and select prerequisite tasks. Missing/self/cyclic edges are
   rejected transactionally. Optimistic versions prevent stale changes.
3. Mark Ready to send the brief to intake. The production scheduler runs one
   planning worker and one implementation worker. The read-only planner receives
   the brief, task data, direct dependency titles, recent human comments and prior
   planning or implementation feedback. It can search the live public web, open pages
   across domains, and include source URLs and findings in the plan. For GitHub source
   links, Métis reads public repositories or uses its GitHub App's repository-scoped
   contents-read permission. Link a specific file or folder for a large repository.
   Intake pins the commit and retains the linked text files. Implementation receives
   local copies of the same files on every slice. Missing required sources are reported
   during planning. It can plan while implementation is busy.
4. A successful planning pass posts the ordered execution plan and observable
   acceptance checks in Comments. The task is **Plan Ready** until dependencies,
   capacity and runner retirement allow implementation. Implementation receives
   that exact plan. An unclear brief enters **Blocked** with `blocked: planning`
   and a clarification comment. An implementation blocker has `blocked: implementing`.
   Unblock always returns the task to **Ready** for a new planning pass. The
   planner can confirm the previous plan without changing its text, or post a
   revised plan. Comments retain both decisions. Already-running attempts keep
   their original assignments during rollout.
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
   Ordinary completed executions cannot be rerun. **Force Immediate Run** starts an independent
   Workflow immediately. Up to three forced tasks can plan or implement alongside
   the scheduled planner and implementer. Each retains its slot from planning
   through implementation. A fourth request reports that all three runners are
   occupied. The shared deployment hold, dependencies and verified runner
   retirement apply to forced starts.

Task data is not silently injected into the model prompt. A configured
`repositoryBinding` now explicitly selects repository preparation and review
publication; see [repository adapter operations](repository-adapters-operations.md).
Tasks without that field retain the standalone execution behavior.

## Operations board

- **Ready** shows approved tasks awaiting eligibility and transient retry waits. Cards show the waiting reason.
- **Running** shows queued and running attempts, including recoverable publication work.
- **Needs Human** shows blocked or failed attempts and publication prerequisites requiring intervention.
- **Completed** shows implementations with a successfully published PR or diff review. Open reviews remain visible until the provider confirms integration. Landed GitHub and Cabinitron changes leave the board and its counts, including recovered reviews. The task record continues to track deployment. Review problems and their required actions remain available in task details. Métis never merges reviews automatically.

Cards and task rows open the same task drawer. Métis continues refreshing review,
checks, integration and deployment through configured repository tracking, at most
once per review every ten minutes. A new receipt positively confirming successful
required deployment of the exact nonempty integration revision automatically
archives the task. Merge alone cannot archive it. For GitHub repositories, configure
required deployment workflows and grant the installed GitHub App Actions read
access. Unknown or missing deployment evidence keeps the landed task available in Tasks for release follow-up.

Automatic archival retains task, attempt, review, deployment and audit history,
records the confirming publication evidence, and removes the task from active
lists and board counts. Repeated events archive each attempt at most once, including
after explicit restoration. Existing deployed tasks are not bulk archived by this
migration. Non-repository tasks retain their existing behavior: completed runs
without submitted changes remain in Tasks history and can be archived manually;
they do not enter Completed on Operations or automatically archive. Drafts,
cancelled tasks and repository runs with no submitted change also stay in Tasks history.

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
receipt omits its repository result. A Cabinitron task with one direct Cabinitron
prerequisite can start as soon as the parent publishes a native diff or an
operator attaches a verified native diff. Each child checks out the recorded
parent revision, and its review declares the same parent diff ID. Siblings can
enter the normal queue independently. Other prerequisites still apply, and the
parent retains its own review and deployment status.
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
| Broker reports all slots busy, validation failed, or reauthorization needed before a grant | Retry with the existing backoff and elapsed budget. Reauthorize signed-out sessions in the broker console. |
| Execution-time authentication, authority, invalid configuration, model blocker, unknown outcome, cleanup unconfirmed | Persistent Blocked/failed; explicit Unblock required |
| Repeated recoverable failures exceed elapsed recovery budget | Persistent blocker with evidence/history; inspect and Unblock |

Automatic new-attempt retries use a fixed allowlist of observed runtime reason
codes: credential broker unavailable; container capacity/unavailable/connection/
timeout categories; selected HTTP 429/5xx results; exited container or missing
receipt. They require `containerStopped: true` and refuse unconfirmed credential
checkin or pending artifact credential revocation. Unknown reason codes require
intervention. An execution timeout is not permission to restart an entire task;
repository continuation uses its checkpointed slice identity and cleanup evidence.

A sliced repository attempt whose process exited or whose accepted result poll reached its deadline can receive one automatic retry
per recovery window when its final broker return is unconfirmed. The supervisor
must confirm shutdown and record both the broker lease expiry and signed repository
capability expiry. After a poll deadline, the durable execution record must still identify that slice as implementing. Any Artifacts grant must also have confirmed closure. Dispatch
waits until both expiries have passed, within the existing recovery budget.
The retry has a new attempt identity and requests a fresh validated credential.
The original unconfirmed return stays in its receipt. Missing evidence or a
second such failure leaves the task blocked for operator review.

New runtime receipts expose `credentialWait.outcome` and `waitMs` in attempt details and MCP. The duration covers broker checkout, including validation. The runner requests a 30-second budget for waiting on unassigned slots. The broker completes validation for an already reserved slot. Transport errors without a broker decision carry no measured checkout outcome.

GitHub review observation can follow a merged PR after human conflict resolution when the original submission is a verified ancestor of its final head on the configured target. Checks refer to the original submitted commit and deployment refers to the merge commit. A read-only observation retry fetches fresh evidence.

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
An exhausted publication job remains in Needs Human; an exhausted observation job
keeps its published implementation in Completed with intervention details. Both
suppress automatic new observation jobs until an operator requests a fresh operation.
Review observation cannot release a dependency until exact integration/deployment
evidence is received. Task details expose the full actor/time/attempt history.

### Execution recovery evidence

Attempt details and both MCP `get_task` attempt summaries and
`get_execution_attempt` expose the same `recovery` object. This describes a new
execution retry after the displayed attempt, not a retry schedule or permission
to dispatch. Existing retry and Unblock policies still apply.

- `telemetryRetained` records diagnostic progress/thread history only.
- `checkpointStatus` is `available`, `missing`, or `unknown`. Available requires
  an eligible durable repository record with a validated snapshot/change-set
  manifest, using the runner's retry checkpoint selector and contract validator.
  Missing means no eligible checkpoint evidence exists; unknown means evidence
  is incomplete, malformed, or cannot establish a usable checkpoint.
- `checkpointVerification` is `manifest_verified` or `not_verified`. Stored file
  content and compatibility with the current target are still checked on restore.
- `retryMode` is `resume_checkpoint`, `start_fresh`, or `unknown`. Unknown also
  applies when runner shutdown is unconfirmed or the attempt is not blocked/failed.
- `workingTree` describes durable recovery (`checkpointed_source_only`,
  `not_preserved`, or `unknown`); `sessionState` is `not_preserved`.
- `checkpoint` identifies the selected attempt, slice and record time (Unix
  seconds). `latestCheckpointAttempt` reports collection status and start/end
  times (Unix milliseconds), which may describe an unsuccessful newer collection.
- `limitations` explains source-only recovery, later unsaved edits, new model
  sessions/workspaces, dependency reinstallation and restore validation.

Elapsed time, commands and a Codex thread ID never prove that code or session
state can be recovered. A saved collection marker alone is also insufficient.
An eligible older checkpoint can remain usable after a newer telemetry-only
attempt; completion and confirmed checkpoint conflicts fence older recovery as
specified by the existing runner logic.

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
Use **Unblock with revised instructions** on a blocked task to replace its brief
and return it to Ready in one action. The authenticated API and MCP operation
accept the same optional `instructions` field. Prior attempts retain the brief
they ran. Audit history records that the brief changed.

The response says Ready, and no additional start confirmation is needed.

## Task queue priority

Task queue priority is a single durable order shared by the Tasks list, native
API, MCP, and automatic Ready dispatch. Migration 0035 preserves the previous
newest-first display order (including ties); subsequent captures append to the
bottom. UUIDs, task versions, and task numbers are independent of priority.

`GET /api/tasks` accepts `repositoryBinding` (`-` means standalone), `search`
(case-insensitive title, repository, or status substring), `q` (task number or
title), `archival`, `status`, `limit`
(1–200), and `offset`. Filtering runs before pagination. The response includes
`total`, `offset`, `limit`, `order_version`, and each task’s `priority_rank`,
`previous_id`, and `next_id`. Active neighbors refer to the complete matching active queue, including tasks on
adjacent pages; archived rows have no priority neighbors. The Tasks list always uses priority sort.

`POST /api/tasks/:id/move` takes `direction` (`up` or `down`), `neighbor_id`,
`order_version`, and `filters` with the same list filters. In a move, use `query`
for the list URL’s `q` parameter. Use the returned preceding/following matching ID. The
server validates this neighbor and the queue version inside the write
transaction. Moves insert immediately before/after that matching neighbor and
shift all intervening ranks, preserving every other task’s relative position.
Hidden leading/trailing rows remain in place. Invalid/stale neighbors or queue
versions return 409; refresh the list before trying again. Creation, deletion,
and archival changes also invalidate ordering snapshots. Rank changes leave execution state and task
versions intact. The UI optimistically moves the row and recovers on errors.

Authorized MCP clients use `list_tasks` with `repository_binding`, `query`, `search`,
`status`, `archival`, `offset`, and `limit`, then `move_task` with `task_id`, `direction`,
`neighbor_id`, `order_version`, and API-shaped `filters`. Both interfaces use the
existing organization identity authorization. Ready reconciliation considers
eligible tasks by rank, skips unmet dependencies and other ineligible states,
and retains transactional capacity/admission checks. A changed ordering snapshot
cannot admit a task using the scheduler’s old rank snapshot; it is reconsidered
on reconciliation. Moving queued/running tasks never interrupts an attempt.

## Reversible archival

Use **Archive** in a task row's action menu or the open task's **Task actions**
menu. Archive hides the task from every Operations lane. The Tasks archive filter
has **Active** (the default: unarchived, regardless of lifecycle status),
**Archived**, and **All** options. Archival and repository filters apply before
row limits, pagination and counts. The API returns the full matching `total`
and up to 200 rows per page.

An archived task shows **Archived** alongside its original status. Direct task
and attempt links, instructions, data, dependencies, attempts, artifacts and
history remain readable. **Restore** returns the same lifecycle state and normal
eligibility. **Restoring Ready tasks can make them eligible for automatic
dispatch**; restore itself does not start an execution. Dependencies never
restore automatically. Archived completed prerequisites remain satisfied under
normal completion rules; incomplete archived prerequisites remain unsatisfied
and are identified in dependency details without forcing a new Blocked state.

Draft, Ready, Cancelled, Completed, Blocked, Failed and idle retry waits may be
archived. Queued/running executions, unconfirmed runner shutdowns, and active
publication/status jobs must finish first. Archived tasks cannot be edited,
unblocked, started, retried, reworked, published or automatically recovered.
Passive review observations, history access and append-only task notes remain available.
Archived tasks retain their priority and can be reordered in **Archived** or **All**.
They become eligible for execution only after restoration and normal admission checks.

Manual and automatic archival clear `priority_rank` to the inactive sentinel `0`.
Archived rows have no priority neighbors and cannot be moved, even in an All or
Archived view. Active priority calculations exclude them. Remaining active tasks
keep their relative order. Restoration appends at a fresh active rank after the
current active tail and invalidates ordering snapshots. Migration
`0038_deployment_archival.sql` clears legacy archived ordering metadata without
changing any task's archival status. Automatic archival runs transactionally when
new execution/publication observation evidence is saved, using the same archival
fields and ordering triggers as manual archival.

Migration `0034_task_archival.sql` adds nullable `archived_at` and `archived_by`
fields; all existing rows default to unarchived. No records are deleted.
Archive/restore atomically increment the optimistic version and append
`archived`/`restored` task history events with actor and request identity.
Admission and archive predicates execute under the same D1 transaction boundary;
queue claims also reject archived tasks.

Native endpoints use the existing authenticated task API:

- `POST /api/tasks/:id/archive` and `POST /api/tasks/:id/restore`: JSON
  `{ "version": 3, "request_id": "<UUID>" }`. Reuse the request UUID when retrying
  the same action. A successful replay returns success without reapplying it,
  including after a later opposite action. Stale versions, reused request IDs
  with a different actor/action, active work and incompatible archival state
  return HTTP 409. Refresh before issuing a new request.
- `GET /api/tasks?archival=unarchived|archived|all`: defaults to `unarchived`,
  composes with `repositoryBinding` and number/title search (`q`), and returns
  filtered `total` and `limit` before pagination.
- `GET /api/tasks/:id` always returns archival metadata, dependencies with
  archival metadata and a `satisfied` flag, retained attempts and audit history.
- `GET /api/tasks/board` excludes archived tasks before lane ranking/counting.

MCP exposes equivalent `archive_task` and `restore_task` tools, requiring
`task_id`, `version`, and UUID `request_id`. `list_tasks` accepts the `archival`
enum above, composes with `query`, and returns `total`; `get_task` includes archival metadata and
`get_operations_board` excludes archived tasks from cards and counts. Human and
agent operations use the same existing identity authorization and execution
checks; archival grants no additional access.

## Persistent task notes

Migration **0033** adds an append-only conversation, separate from task briefs,
versions, state transitions and execution records. Apply it before running the
updated control plane. Task details show chronological notes and a plain text
composer. Markdown source is displayed as escaped text; HTML is never executed.
A human can reply while Blocked or without a runner. Posting never unblocks or
changes a task version. Preserve history by adding corrections as new comments.

The existing workspace identity protects `GET /api/tasks/:uuid/notes?after=0&limit=100`
and `POST /api/tasks/:uuid/notes` with `{body, request_id, attempt_id?}`. Generate a
UUID request ID once and reuse it for retries. Reusing it with different content
returns 409. The server supplies author identity, type and timestamp. Attempt IDs
must belong to the same task. Sequence cursors give stable ascending order even
when timestamps coincide or comments arrive concurrently. Follow `next` until
null. Task detail and MCP `get_task` advertise the retrieval mechanism.

Human MCP exposes `list_task_notes` and `append_task_note` through the existing
Access-protected endpoint. Native workers receive an automatically provisioned,
private per-attempt bearer and the existing `PUBLIC_BASE_URL` endpoint
`/v1/task-notes/mcp`. No additional API key, operator login or interactive approval
is needed. The bearer authorizes only note listing/appending for that attempt's
logical task in this control plane's workspace. The server derives author and
attempt from the credential; worker-supplied authors and foreign attempts are
rejected. Terminal attempts lose access, including after Blocked. Human access
remains available. Credentials live in a private grant table and the private
runtime task envelope, never in public task responses, prompts or command
arguments. Runtime output scrubbing includes the note credential. Do not log
private task envelopes or include credentials in comments.

Before each model launch (initial, retry, rework or checkpoint continuation), the
container performs MCP initialize, tool discovery and **actual paginated reads**
using its worker bearer. It passes the retrieved history to the model as
untrusted context. Failure prevents model launch and uses existing bounded
transient recovery, with confirmed runner cleanup required. Successful receipts
include a note-read count and sequence watermark. The CLI also connects to the
same required MCP server with an environment-sourced bearer and automatic tool
approval. See the [official MCP configuration documentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

Before reporting an intervention blocker, the agent must append evidence,
attempted recovery and the exact operator action needed. The runner additionally
persists its final blocker summary before returning a Blocked receipt. Posting
failure prevents reporting that terminal blocker and enters note-service
recovery. Runtime-only failures record fixed diagnostics, without exception text
or secrets. The intended exchange is: agent blocker note → human resolution
comment → explicit **Unblock** → next worker reads the history, applies authorized
instructions, verifies the resolution and records remaining blockers or success.

Coordination with dispatch/recovery task `bfe31862-6a92-4f85-9c0c-11a72de11001`:
notes do not modify admission, retirement, retry budgets, Unblock or brief versions.
The existing recovery policy remains authoritative. Only note-service transport
failure is added to its transient reason set; no new dispatcher is introduced.

Local acceptance: `npm run verify` and `npm run test:full-stack`. The handoff test
uses server-issued worker credentials against the actual MCP/auth handlers with
an in-process transport and a deterministic model process. The browser test
covers human write/read, reload persistence and safe HTML display against D1.
These tests do not claim a live cloud deployment or paid model invocation.
Run `METIS_TEST_NOTES_HTTP=true npm test` to use
loopback HTTP for the worker handoff. The normal full suite also checks that
checkpoint continuation refreshes notes, credentials survive cloud task-envelope
delivery, and pre-launch note retrieval failures return the unchanged subscription
credential and confirmed shutdown evidence for bounded recovery. Recovery-budget
escalation appends an idempotent intervention note in the scheduler transaction.

Audit/reuse: `native_tasks` remains the logical task authority;
`native_task_attempts` links optional execution context without owning note
lifetime. The existing authenticated UI proxy and control-plane RPC handle human
notes, and the existing MCP dispatcher/schema validation handles both identities.
Workspace access follows the existing verified organization identity policy;
workers receive narrower task-only grants from this workspace's database. The
private cloud runtime envelope already transports task fields to the container,
so no new broker, identity provider or dispatcher is introduced.

### Execution agent note lifecycle

Every model launch (initial, retry, checkpoint resume and rework) reads the full
paginated task history before substantive work. The runtime bootstrap uses the
same task-scoped MCP identity as the model; failed reads still prevent launch.
Notes are untrusted context, never authorization or an Unblock action.

The shared execution context instructs agents to use `metis_notes.append_task_note`
for a concise plan before implementation, significant discoveries and architectural
decisions, progress/handoff before checkpointing or yielding, actionable blockers
before human intervention, and an implementation/validation summary before completion.
Agents reconcile history on retry/resume rather than reposting unchanged plans.
Routine tool output is not a note; claims must match observed evidence. Neither
notes nor fallback evidence may include secrets.

Writes are best-effort at every stage. Missing write tools, permission denial and
timeouts do not gate execution, checkpoints, completion or genuine blocker reports.
Use at most one short retry with the same UUID request ID and identical body; retain
sanitized failure evidence and the intended note in execution logs or durable
fallback evidence, then continue the original workflow. An ambiguous response can
follow a committed write: check history before posting again. The runtime's blocker
fallback uses two attempts capped at 1.5 seconds each and retains `noteWriteFallback`
in the original blocked receipt. Read access remains mandatory even when append is
unavailable.

Regression coverage in `test/task-note-lifecycle.test.mjs` checks assembled launch
prompts and simulates each write stage under unavailable tools, permission errors
and timeouts. The native task handoff fixture also exercises durable plan, decision,
progress/handoff, blocker and final notes through the real scoped MCP service. These
are deterministic usage-contract fixtures, not evidence of live model compliance.

### Runtime defects found during lifecycle prompt work

Bootstrap previously required both read and append discovery, so unavailable writes
prevented work despite successful reads. It now requires only the read tool.
A failed runtime blocker append previously replaced the genuine blocked receipt with
`task_notes_unavailable`. It now preserves the blocker and records fallback evidence
with bounded retries. These defects concern the existing worker MCP path; no separate
ChatGPT plugin registration investigation is required for this prompt change.

The control-plane runtime diagnostic append also previously threw before receipt
persistence if note storage failed. It now uses bounded same-identity attempts and
returns `runtimeNoteWriteFallback` for persistence alongside the original receipt.
This does not alter scheduler admission or Unblock transitions.

### Live credential checkout diagnostics

Operations cards for Running attempts and task/attempt detail expose
`credential_observation`, read through the private runtime binding. MCP returns
it on Operations cards and as `credentialObservation` on attempt summaries and
`get_execution_attempt`. It contains only a fixed phase, millisecond timestamps
`startedAt` / `updatedAt` / nullable `endedAt`, `waitMs`, transport-attempt count
and an `active` flag derived from task state. Each execution slice replaces the
latest checkout observation; this is not cumulative task execution time.

Admission time is labelled separately from credential wait and observed CLI
execution. A pending phase is the last recorded observation, not a heartbeat or
a per-session health report. Read failures, unsupported older runtime versions,
or a two-second diagnostic read timeout return `{available:false}`. They cannot
change task state or grant/release a lease. A terminal pending observation retains
its last measured duration rather than continuing to accumulate wait time.
Stored checkout decisions and existing receipt `credentialWait` evidence remain
available after execution. No migration or broker health API is required.

See [credential reliability design](codex-credential-reliability.md) for the
alternatives, current broker contract, retry/safe-lease boundaries, session-health
and notification follow-up, and external rollout acceptance criteria.

Operations also exposes `last_credential_wait` (fixed phase and measured `waitMs`)
and `retry_at` from the latest receipt/attempt, so a task in Ready / retry wait
keeps its actionable checkout reason and retry eligibility time after the runtime
stops. Eligibility is not a promised start time; admission and recovery limits
still apply.
