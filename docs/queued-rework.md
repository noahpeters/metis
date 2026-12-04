# Durable submitted-review rework

Rework requests now persist separately from execution attempts. A valid request returns 202 even when all execution slots are occupied. It stores the request UUID, actor, reason, original rework instructions, combined execution brief, target attempt, publication receipt and original repository authority. It neither replaces the submitted review nor consumes execution capacity.

## Diagnosis

The original rework handler inserted an execution attempt only if the ordinary admission capacity and dependency predicates passed. A failed insert returned one generic dependencies/capacity/already-attempted error and saved no intent. The scheduler selected only unattempted or explicitly retryable Ready tasks, so it could not subsequently recover a rejected rework request. Saturated-capacity tests reproduce that mechanism. This explains the reported task 21 / PR #158 symptom; production task records were not accessed in this isolated implementation run.

## Scheduling and visibility

Migration `0036_queued_rework.sql` introduces the durable request table and a pinned target on execution attempts. The existing reconciliation loop selects queued rework alongside ordinary Ready tasks, in the same canonical task priority order. Dependencies, capacity (including ambiguous runner shutdowns), task phase, archival state, version, ordering version, original runner retirement and active publication jobs gate dispatch. A pending rework makes the task incomplete for downstream dependencies.

Before claiming capacity, a read-only repository RPC checks the existing review is open, updateable, still on the recorded head and on the enrolled repository/target. It uses existing provider authentication and review-reading code, without starting a Codex runner. Provider outages retain the request and retry with the scheduler delay. Closed/merged reviews, moved heads and incompatible providers surface a task blocker with recovery instructions. A single database transaction claims the request, creates the execution attempt, reserves capacity, marks the request dispatched and records history. Existing queue delivery, outbox recovery and execution handle the attempt. The runner checks the pinned publication again before preparing rework; the existing adapter conditionally updates the same review and never merges it.

UI and authorized MCP use the same request API. Task detail retains request history and displays queued reason/instructions/target; Operations shows queued rework and its waiting reason. Reuse the same UUID and exact payload when retrying a request; changed actor/payload, another pending request, stale versions and existing execution IDs return conflicts. The original request remains immutable for idempotency; an explicit Unblock with revised instructions updates its saved execution brief.

Apply the migration through the approved release workflow before running the updated worker. Review publication belongs to the configured Métis publisher after the implementation receipt; no direct push, merge or deployment is part of this workspace task.
