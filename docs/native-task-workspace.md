# Native task workspace

Métis owns and runs tasks through the Cloudflare Access-protected **Tasks** page.
Use **Filter by repository binding** to see the latest tasks for a repository
alias or standalone work. Historical task bindings remain available.

## Available workflow

1. Create a draft with a title, instructions, and a JSON data object.
2. Edit the draft and select prerequisite tasks. Missing/self/cyclic edges are
   rejected transactionally. Optimistic versions prevent stale changes.
3. Mark ready. Instructions, data and dependencies are frozen, and Ready
   authorizes automatic dispatch. Creating an explicitly Ready task has the same
   effect. A task can wait on dependencies, execution capacity or the runner.
   Unexecuted tasks can still be cancelled.
4. Follow the task and its attempt URL. Temporary failures can enter a scheduled
   retry wait. A stopped runner can get a new attempt. Uncertain execution is
   reconciled against the original attempt UUID and holds its capacity slot.
5. For a persistent blocker, resolve the recorded condition and click **Unblock**
   in the task or Operations board. The API and MCP expose the same versioned,
   idempotent action. It returns the task to Ready, records the actor and time,
   and lets the scheduler recheck eligibility. It does not start a runner inline.

Repository dependencies release when the latest attempt finishes without a
change, or when its submitted review is integrated and the exact integrated
revision is verified as deployed under the repository's review settings.
Standalone dependencies release when their latest execution completes.

Task data is not silently injected into the model prompt. A configured
`repositoryBinding` now explicitly selects repository preparation and review
publication; see [repository adapter operations](repository-adapters-operations.md).
Tasks without that field retain the standalone execution behavior.

## Operations board

- **Ready** shows tasks marked ready.
- **In progress** shows queued and running attempts.
- **Needs human attention** shows blocked or failed attempts and explicit review, publication, check, or deployment problems.
- **Completed** shows published PRs and diffs awaiting review or deployment. Drafts, cancelled tasks, and completed runs with no submitted change stay in Tasks history.

Cards and task rows open the same task drawer. Métis refreshes published reviews
through the existing repository adapter on the scheduled reconciliation pass. Verified
deployment of the exact integrated revision removes the card. For GitHub
repositories, configure required deployment workflows and grant the installed
GitHub App Actions read access so Métis can verify the deployment. A missing
deployment signal keeps the review visible.

## Records and execution

Migration 0023 adds `native_tasks`, `native_task_dependencies`, and
`native_task_attempts`. Migration 0028 records scheduling state, retry dates,
and the recovery audit. It preserves the existing blocked and failed attempts
as persistent blockers and retains their histories. The attempt UUID is also the existing `standalone_tasks`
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
queued. The one-minute cron checks eligibility and resends undelivered attempts
with the same UUID. A crash between send and recording `sent_at` can redeliver
safely. Task and publication outboxes retry independently. Transient recovery
uses exponential backoff with `NATIVE_RETRY_BASE_SECONDS` (60),
`NATIVE_RETRY_MAX_SECONDS` (3600), and `NATIVE_RETRY_WINDOW_SECONDS` (86400).
An exhausted recovery window records a persistent blocker for inspection.

Tasks without repository bindings require no additional infrastructure or secrets.
Repository-backed tasks require the separate read proxy/publisher service and
its credential enrollment; see the adapter operations guide. No new R2 is provisioned. Apply pending D1 migrations before deploying the control-plane and UI,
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

Automated tests cover authentication, optimistic versions, idempotent
admission and unblock, dependency completion, slot accounting, durable
outbox recovery, and transient and persistent recovery. The browser tests
exercise both Unblock actions through local Cloudflare service RPC and D1.
Test commands use a localhost-only proxy bypass for their own HTTP fixtures.

Repository adapter execution is available through configured bindings.
Running-task cancellation and full session archives are outside this workflow.

The shared source, change, publication, and observation contract is defined in [repository adapters](repository-adapters.md). See the linked operating guide for implemented provider paths and rollout blockers.
