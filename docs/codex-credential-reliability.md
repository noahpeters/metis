# Codex credential availability: Métis design and handoff

## Evidence and alternatives (before implementation)

On December 2 task 28 reportedly remained Running about fifteen minutes without
an observed thread. Both configured sessions required authorization; a thread
appeared soon after both authorizations were saved. Credential wait is a plausible
cause, not a proven root cause. Main awaits NativeCodexRunner.waitForCredential
before launching the container, but marks scheduler admission Running first.
Missing thread evidence alone cannot establish whether checkout or startup stalled.

Alternatives:

1. Race checkout against a caller timeout. Rejected: a late reply may own a lease;
   abandoning it or launching a replacement can leak credentials or overlap work.
2. Preflight health before admission. Useful as an advisory, but races checkout,
   cannot reserve capacity safely, and must not become a second scheduler.
3. Broker-owned bounded checkout and validation, combined with Métis observations
   and its existing bounded recovery. Selected: the broker owns credential truth
   and leases; Métis owns task state, admission, recovery and operator visibility.

## Current-main contract and Métis implementation

The configured broker binding is credential-broker / NativeCodexRunner. Checkout
is waitForCredential(requestId, 30000). Known decisions are granted (private auth,
slot and leaseId), busy, validation_failed and reauthorize. Thirty seconds is the
requested unassigned-slot wait budget, not a caller-enforced RPC deadline:
reserved-slot validation can take longer. No per-session health or wait-status
RPC is established in this repository. Do not invent calls or infer that
reauthorize describes every configured session.

Persist a separate, allowlisted runner observation before checkout and after its
decision, with checkout start/end, phase and transport-attempt count. Read it via
private runtime RPC only for active attempts on the Operations board and task
detail; retain it for terminal attempt detail. Show observation age and measured
credential wait separately from admission and CLI execution. A stale observation
is evidence of the last known phase, not proof that an RPC is still alive. A
failed diagnostic read reports unavailable, never healthy. Never expose auth,
slot IDs, lease IDs, request envelopes, broker exception text or arbitrary fields.
The UI polls its existing endpoints; there is no additional dispatcher.

Keep three transport tries with the same checkout identity and add 1s/2s backoff.
Do not race or abandon checkout, retry a grant with a fresh identity, or return a
lease while a container could still use it. Existing durable acceptance, late
grant retirement checks, return confirmation and admission capacity stay intact.
Explicit pre-grant decisions use the existing capped scheduler backoff and
recovery budget (defaults: 60-second base, one-hour cap, 24-hour budget).
Operations retains the last sanitized decision and measured wait, including
transport exhaustion, alongside retry eligibility between attempts. Uncertain
replies stay blocked. Restored authorization can be
used on a subsequent scheduler retry; an in-flight checkout's wakeup remains a
broker responsibility. No promise of immediate resume is made.

## Broker follow-up and rollout acceptance (external, pending)

The broker owner should define a versioned, secret-free health contract before
Métis consumes it. Report each configured session by a non-sensitive display
alias, configured count, state (available, leased, signed_out, expired, invalid,
validation_failed, unknown), checked time, freshness, next probe time, fixed
reason and recovery action. Distinguish invalid authorization from temporary
validation/service failure. Explicitly aggregate zero available sessions and
both-sessions-sign-in-required without hiding individual reasons. Never report
healthy from file presence or an unvalidated token expiry alone; validate with
supported provider operations, including refresh outcomes. Bound proactive
probes, deduplicate concurrent validation, and do not interfere with leased auth.

Publish sanitized wait status for a checkout identity, including pending
validation versus no usable sessions. Define bounded idempotent checkout,
reserved-slot validation deadlines, durable decision replay, safe cancellation
acknowledgment and lease reconciliation. Reauthorization should invalidate stale
health and wake eligible waiters atomically; periodic bounded retries cover lost
wakeups. A timed-out consumer must reconcile a potentially granted lease before
another run. Failed checkin/quarantine remains unavailable until safely resolved.

Notify operators on transitions to sign-in-required / zero available sessions,
with debounce, deduplication and recovery notification. Link the approved session
reauthorization flow; never place credentials in notifications. Unknown/probe
outages need distinct service-recovery guidance. Polling current Métis endpoints
provides visibility, not proactive notifications. No health endpoint, sign-in UI
or notification channel is fabricated by this change.

External rollout/live proof remains pending: verify each session signed out,
expired, invalid, refresh failed, leased and unknown; both sessions requiring
sign-in; restored authorization waking an already waiting checkout; lost grant
reply replay; no duplicate execution/lease reuse; broker restart and stale health;
notification deduplication; late grant after runner retirement. Use exact deployed
versions and correlate admission, wait, grant and CLI timestamps without secrets.
Local contract tests establish Métis behavior, not the December 2 root cause or
live broker health. Publisher review, human merge and required deployment success
for the exact merge SHA remain separate from this implementation receipt.

## Local verification

After restoring the workspace, `npm ci` reinstalled the package-lock dependencies.
`npm run verify` passed 287 tests with zero failures, cancellations or skips.
`npm run build:ui` and `node scripts/capture-ui.mjs` passed, including desktop
and mobile credential wait visibility, no-thread wording, and the polled
transition to granted credentials and CLI progress. The supplemental
`node --test test/full-stack/native.test.mjs` passed the D1/control-plane
RPC/rendered UI round-trip. Contract tests cover a
synthetic fifteen-minute wait resuming from its original grant, same-identity
transport backoff, all current broker decisions, secret filtering, diagnostic
failure, retained retry reasons and single-task admission during checkout.
