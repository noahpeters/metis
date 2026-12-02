# Native task workspace

Métis owns and runs tasks through the Cloudflare Access-protected **Tasks** page.
Use **Filter by repository binding** to see the latest tasks for a repository
alias or standalone work. Historical task bindings remain available.

## Available workflow

1. Create a draft with a title, instructions, and a JSON data object.
2. Edit the draft and select prerequisite tasks. Missing/self/cyclic edges are
   rejected transactionally. Optimistic versions prevent stale changes.
3. Mark ready. Instructions, data, and dependencies are then frozen.
4. Explicitly start a cloud execution when prerequisites have completed. Ready
   does not automatically enqueue work; automatic dependency scheduling is a
   follow-up. Unexecuted tasks can be cancelled.
5. Monitor queued/running/completed/blocked/failed states and open the stable
   attempt URL. The page refreshes every five seconds while visible.
6. A failed or blocked attempt can be explicitly retried only when its receipt
   confirms `containerStopped: true`. Each retry gets a new attempt UUID.
   Ordinary completed executions cannot be rerun. A published, updateable GitHub
   change can now start a separate rework attempt through the adapter workflow.
   A terminal attempt with an unconfirmed shutdown reserves capacity until the
   scheduled check verifies its Cloudflare container is inactive. The check runs
   every ten minutes and permanently retires the old attempt ID before releasing
   capacity, including when the final receipt was lost. A runner that is starting,
   active, or unreachable keeps its reservation. The task stays blocked when its
   outcome is unknown. The task details show when the slot has been released.
7. Use **Unblock** on a blocked task to return it to Ready immediately.
   This is also available through the `unblock_task` operator tool. The action
   records the operator and time, preserves earlier attempts, and requires no
   runner, dependency, or capacity check.
8. Select **Force Immediate Run** on a Ready task and confirm to start it
   directly through the Cloudflare execution workflow. It skips the Métis
   dispatch queue and the regular one-run admission limit. Up to three attempts
   can be admitted in total. If all three places are in use, the action returns
   an error without creating an attempt. Task dependencies and the duplicate
   attempt guard still apply.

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
through the existing repository adapter on the ten-minute schedule. Verified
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
queued. The existing ten-minute cron resends unsent/still-queued attempts with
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
automatic scheduling, running-task cancellation, or full session archives. Repository adapter execution is now available through
configured bindings. GitHub and Cloudflare Artifacts /
Cabinitron adapters should each declare context inputs and output publication
contracts, including producing a branch/PR or an artifact review without a
manual provider-UI step.

The shared source, change, publication, and observation contract is defined in [repository adapters](repository-adapters.md). See the linked operating guide for implemented provider paths and rollout blockers.
