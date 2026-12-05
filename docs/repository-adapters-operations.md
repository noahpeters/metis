# Operating repository-backed cloud tasks

## Source stays in Git

Metis never stores a Git repository, packfile, full source tree, or full source
snapshot in D1. A task pins its enrolled repository and immutable commit. The
execution container fetches that commit and exports the files into its
temporary workspace. GitHub sources use the existing read-only smart-HTTP
proxy. Artifacts sources use the authoritative remote directly with a
repository-scoped token from the credential broker.

D1 holds task/attempt state, instruction-file hashes, a small Git-reference
metadata descriptor, execution evidence, changed-file blobs, review images,
publication intents and receipts. Unchanged source files are neither uploaded
nor mirrored. Git must retain the pinned commits; D1 is not a repository backup.
Legacy full-source snapshot descriptors are rejected rather than re-created.
Existing rows are not deleted or converted by this release.

## Services and boundaries

1. The control-plane admits a native task and sends its attempt through Queues.
2. The private `metis-codex-runtime` asks `metis-repository-service` for execution
   configuration through a service binding. That configuration contains only
   the selected source, trusted setup/capture instructions and a 30-minute
   task/binding-scoped capability. Provider write credentials and the upstream
   D1 bridge secret never enter the execution container.
3. For Artifacts, the private execution supervisor supplies a short-lived
   read grant to the container's trusted checkout process. Git accesses the
   enrolled remote directly with redirects disabled. The supervisor closes
   the grant before setup or Codex starts. Capture uses the already fetched
   revision. For GitHub, the public repository-service endpoint validates
   the capability and forwards only smart Git `info/refs?service=git-upload-pack` and
   `git-upload-pack` requests to the enrolled upstream. It streams pack
   responses and strips client credentials/cookies. Push/receive-pack,
   arbitrary paths, redirects and other query parameters are rejected.
4. Codex runs in the existing subscription-authenticated execution container.
   Metis captures a binary-safe replacement/delete manifest, file modes,
   Markdown and revision-bound before/after UI images. Only changed bytes and
   evidence enter D1. Explicit blocked model outcomes cannot submit a package.
5. The execution supervisor submits the package to the repository service.
   Its separate `RepositoryPublisher` container validates it against the
   durable completed attempt and configured source, checks actual base-file
   hashes and expected review head, applies it to a dedicated change branch,
   and opens/updates the native review. It never invokes Codex and receives no
   subscription credential. For Artifacts it uses its own broker identity
   with explicit write policy for the native review's change branch. Its
   review API session remains separate from Git authentication.
6. Publication intent, operation key, expected previous revision and receipt
   provide idempotency and reconciliation. A failed publication can reuse the
   saved package without another model invocation. Observe/read-change calls
   also go through the publisher and bind to the recorded change identity.

The execution app retains `max_instances: 1`. The publisher is a separate
container app with `max_instances: 1` and a single named Durable Object; it
rejects concurrent requests as busy rather than competing for its slot.
Execution waits while publication completes, so one execution container and
one publisher container can be active together. Both confirm shutdown, with a
forced-stop fallback. This is a new service/app, not an increased execution-app
limit. No R2 resource is provisioned.

No proxy or publisher operation merges a PR, approves/lands an Artifacts diff,
or deploys a project. Existing human approval and automatic release flows
remain authoritative. Existing GitHub issue dispatch is unchanged.

## Enrollment and deployment

Migration 0026 pins the Artifacts remote and ref at native attempt admission.
Drain or restart queued Artifacts attempts created before the migration. Legacy
Artifacts publication packages need their original authority verified before
retrying under a new, pinned attempt.

Migration 0025 adds `repository_object_grants(binding, ref)`, which scopes
content reads to an enrolled binding. It uses the existing Metis D1 database.
Migration 0024's objects, chunks, records and fenced leases are reused for
change packages; it is no longer a source snapshot store.

The GitHub Actions production workflow applies migrations, deploys the new
repository service/publisher, then deploys the execution runtime, control-plane
and UI. PR checks do not deploy. All Worker configurations preserve existing
secrets. Deploy only through the existing authorized workflow.

Operator enrollment is required; implementation does not copy personal tokens,
broaden GitHub App permissions, rotate existing secrets or install credentials.

On the **control-plane**, retain/install `REPOSITORY_STORE_TOKEN` for its private
D1 bridge. On **metis-repository-service**, install:

- `REPOSITORY_CAPABILITY_KEY`: independently generated high-entropy secret,
  at least 32 characters, used to sign expiring task capabilities.
- `REPOSITORY_PUBLIC_ORIGIN`: its exact HTTPS origin, without a trailing slash,
  path, query or fragment (for example its assigned workers.dev origin).
- `REPOSITORY_PROVIDERS_JSON`: encrypted operator binding configuration below.
- For GitHub App authentication, `GITHUB_APP_ID`,
  `GITHUB_APP_INSTALLATION_ID`, and `GITHUB_APP_PRIVATE_KEY` on this service.
  App enrollment/permission changes require their own authorization. Read Git
  requests mint repository-specific `contents:read` installation tokens;
  publication mints `contents:write`, `pull_requests:write`, `issues:write`.
  The App must already have those permissions and repository access.
  New registrations resolve the App installation for the exact repository.
  The fixed installation ID continues to support legacy protected bindings.
  To connect a different App for an organization, set the encrypted
  `GITHUB_APPS_BY_OWNER_JSON` Worker secret to a JSON object keyed by
  lowercase GitHub owner. Each value has `appId` and `privateKey` fields.
  Owner-specific Apps apply to new-style GitHub App registrations. Keep
  the default App credentials for its existing repositories and approve
  only the repository access needed for each account.

The checked-in `REPOSITORY_STORE` service binding routes broker-to-control-plane
store calls privately. It is required; the broker does not fall back to public
Worker-to-Worker fetch. The existing bridge token still authenticates each call.
The trusted Node publisher continues to use the authenticated HTTPS store bridge.

The execution runtime's legacy `REPOSITORY_BINDINGS_JSON` is no longer read.
Remove an old provider-credential binding only through an authorized cleanup;
this change does not delete secrets. Execution uses the checked-in private
`REPOSITORY_SERVICE` binding. Missing enrollment fails admission closed.

Example repository-service secret (placeholders only):

```json
{
  "github-example": {
    "source":{"adapter":"github","repository":"example/project","ref":"main"},
    "remote":"https://github.com/example/project.git",
    "store":{
      "origin":"https://control-plane.example/v1/repositories/store",
      "token":"<matching bridge secret>"
    },
    "taskUiOrigin":"https://metis.example",
    "executionTimeoutMs":90000,
    "requiredChecks":["verify"],
    "requiredDeploymentWorkflows":["CI"]
  },
  "artifacts-example": {
    "source":{"adapter":"artifacts","repository":"namespace/project","ref":"main"},
    "remote":"https://ffffffffffffffffffffffffffffffff.artifacts.cloudflare.net/git/namespace/project.git",
    "origin":"https://project.example",
    "session":"<authenticated operator review cookie>",
    "store":{
      "origin":"https://control-plane.example/v1/repositories/store",
      "token":"<matching bridge secret>"
    }
  }
}
```

Without App authentication, GitHub bindings may explicitly enroll distinct
`readToken` and `token` credentials. The proxy never falls back to a write token
when its read credential is missing. Do not use a broad personal credential as
an implicit fallback. Artifacts enrollment requires the canonical remote and
an operator session for the project's existing review API. The runtime and
publisher bind separately to the credential broker. Deploy the broker first and
enroll both application policies for each publishing repository. The execution
policy uses read scope. The publisher policy requires explicit write scope.
Remove legacy Git headers from the private enrollment during the authorized
rollout. The publisher still requires its project review API session.

The supervisor replaces a grant near expiry or once after a Git authorization
rejection. It closes the grant after checkout or publisher shutdown, including
failed requests, and the broker retries unconfirmed revocation. Codex receives
the staged source and uses the existing subscription lease. A long-running
working session uses the staged snapshot offline. A separate publishing
operation gets its own grant. A broker or Git authorization failure blocks the
affected operation without switching remotes. If publication fails after
capture, retry publication from the saved change package.

Interrupted Codex runs remain blocked. Their receipts retain a validated thread
UUID when available, a successful-command count, elapsed time, and the last
command's fixed hint/status/timing. Hints summarize CLI-reported command text;
they do not establish that a required check ran or passed. Raw command text,
stdout, stderr and credentials are excluded. The task API and D1 retain this
metadata for diagnosis; publication still requires a verified completed turn.
Interrupted receipts also retain the latest 32 observed commands with relative
start times and durations, the number of older commands omitted, the last fixed
CLI event type, and time since that event. Overlapping command durations are
tracked independently. This is an observed CLI timeline, not a transcript or
proof that project verification passed. No reasoning text is retained.

Native repository dispatch starts a Cloudflare Workflow keyed by attempt UUID.
The queue acknowledges the Workflow handoff. Credential wait, container work,
and continuation run in durable Workflow steps, outside the queue invocation's
15-minute limit. Each step uses the same attempt UUID and a distinct execution
slice. Retrying transport reads the slice's durable receipt or reports ambiguity.

`executionTimeoutMs` controls Codex inactivity for these tasks. It defaults to
90 seconds and keeps the existing 1–600 second API range. Observable Codex
events count as activity. A running shell command can continue without output.
Each slice allows up to 10 minutes of Codex execution, with a 13-minute
container window for preparation, capture and publication. The runtime sends
one short launch request and polls the same runner for its receipt. A lost
launch response is reconciled by reading status. Polls cannot start another
runner or replay the execution. Private read-only diagnostics keep their
separate wall-clock budget.

A timed-out slice saves source edits against the pinned base using the existing
binary-safe change manifest. Once container shutdown and credential return are
confirmed, the next turn reconstructs the workspace and continues the same
attempt. Each turn uses a new ephemeral Codex session and reruns setup. Source
checkpoints exclude ignored files, package caches, and the previous conversation.
Only a completed and verified turn can submit the review. Repeated timeout
without source progress surfaces as Failed and preserves the last checkpoint.
A manual Retry for an initial repository change checks for the most recent
usable checkpoint from a stopped, Blocked or Failed attempt of the same task.
It prepares the current registered branch head and restores the checkpoint when
each affected path still matches its recorded starting state. This preserves
changes on unrelated paths, such as fixes merged after the first attempt. If
the source branch or a touched path changed, the runner reports a checkpoint
blocker before starting Codex. After a touched-path conflict and confirmed
shutdown, the next manual retry starts at the registered branch head without
applying earlier checkpoints. The earlier checkpoints remain saved, and a
later attempt can save a new checkpoint. A successful restore is recorded as
`result.checkpointRecovery` with the previous attempt ID, restored file count,
and new base revision. A first attempt, a retry without a saved checkpoint,
or a review rework uses its normal preparation path. Ambiguous cleanup keeps
the attempt Blocked for inspection.

For a result timeout, inspect `get_execution_attempt`. The `containerPoll`
receipt records the slice, absolute start and deadline, and exit. An exit of
`consecutive_failures` means the status poll exhausted its consecutive failure
limit. An exit of `deadline` means the outer budget elapsed. Both can report
`container_result_timeout`. The independent `checkpoint` marker records when
the runner entered checkpoint collection and its outcome if recorded. The
`executionRecord` is the latest durable repository state, including for older
attempts. Older receipts may have no poll or checkpoint marker.

For a controlled verification after deployment, start a test repository task
that stays active beyond its inactivity setting and another that crosses a
slice boundary. Confirm that the second resumes with the same attempt and base,
retains its source edits, and submits only one review after verification. Check
the stopped-runner and credential-return receipts. Existing terminal attempts
retain their history and can be retried through the normal Start action.

## Change package and limits

The submitted patch is a structured file-change manifest, rather than a
text-only unified diff. Each entry includes a validated relative path, expected
before SHA-256/mode or null, and after SHA-256/mode/content reference or null.
This preserves binaries, additions, deletions and executable modes. The intent
includes repository, exact base commit, task/attempt/change IDs, Markdown, image
pairs, submission digest and, for rework, previous publication/review revision.
The publisher reads referenced changed blobs from D1 and verifies them before
reconstructing a tree. The default branch is never a write target.

Source checkout is independently bounded at 5,000 regular/executable files and
1 GiB of checked-out content. Existing files larger than 5 MiB are supported;
streamed hashing skips them if unchanged. Symlinks/submodules are rejected.
Changed output remains bounded at 5 MiB per added/replaced file, 50 MiB total,
and 1,000 changes. Large unchanged assets do not consume the output budget.
A larger changed file is explicitly blocked; it never causes full-source
storage. Review image comparison limits remain unchanged. Request and metadata
limits can also reject oversized packages before any review write.

The capability-protected store route permits only the attempt's own execution
record/lease, its logical change record, and its publication lineage. It cannot
write change/publication records. Blob reads require a binding-and-repository-specific D1
grant. Grants partition enrolled repositories, not individual attempts within
one repository. Retargeting a binding invalidates existing capabilities and does
not grant access to the previous repository's blobs. The publisher uses the private bridge with fenced leases
for publication records. Raw credentials, capability tokens, source archives,
provider error bodies and model prompts are not logged.

## Package registry access

Every GitHub and Cloudflare Artifacts implementation repository receives access to
`registry.npmjs.org` through the pinned CLI's network proxy. Registration needs no
package setting. Read-only diagnostics and standalone jobs retain their own profiles.

Each fresh implementation workspace installs root npm or pnpm dependencies after
restoring its source and any saved edits. npm uses `ci` with a lockfile and
`install --no-package-lock` without one. pnpm uses its frozen lockfile when
available. Repositories without a Node manifest skip this step. Workspaces that
declare a different package manager can run their own setup using the same registry.
The installer runs under the same registry-only shell policy with a private,
credential-free home. An unsuccessful install is reported to the agent so it can
diagnose the problem and retry. Newly generated node_modules files are excluded
from source checkpoints. Cabinitron and FTOPS retain their existing local Git
baseline for repository checks.

## UI capture, media and rework

Trusted `setupCommands` are bounded argument arrays. They share a private
temporary `HOME` and `XDG_CACHE_HOME` outside the
source workspace. Their working directory remains the repository, so dependency
installation still writes normal project dependencies there. The setup home and
cache are removed after setup, including failure. This prevents package-manager
metadata caches from becoming source-change candidates; file-size and symlink
capture protections remain unchanged.

The Cabinitron Artifacts binding requires at least one paired screenshot for
changes under `app/`, `public/`, `ui-assets/`, or to CSS, HTML, JSX, or TSX
files. The execution supervisor tells the agent about the rule before its first
turn and on resumed turns. GitHub bindings may configure capture for their
reviews. The runner image provides Playwright and Chromium. Configure
`setupCommands` for the repository's locked dependencies and a capture command
that can run against both the base and completed changes using local fixtures.
Keep generated outputs ignored and choose a fresh, untracked PNG output path.

The capture recipe supplies a command, output path, scenario, route and viewport.
The supervisor captures the base and completed change in separate workspaces.
It verifies PNG bytes and metadata and checks the source manifest after capture.
The following example captures the task list with synthetic records.

```json
{
  "setupCommands":[["npm","ci"]],
  "capture":{
    "command":["node","scripts/capture-review.mjs"],
    "output":"output/review.png",
    "scenario":"Task list with synthetic records",
    "route":"/tasks",
    "viewport":{"width":1280,"height":900,"deviceScaleFactor":1},
    "fullPage":false,
    "label":"Task list",
    "alt":"Task list with synthetic records"
  }
}
```

Configure media transport **on the repository service**, not in execution:
`allowPublicMediaBranch:true` only for explicitly public GitHub repositories
(verified through the provider API); otherwise `media:{origin,token,allowedOrigins}`
for an enrolled gateway. Artifacts can use
`artifactsMedia:{accountId,bucket,apiToken,origin}` for its existing review-media
bucket. No bucket is created. All before/after mappings must validate before
source or review writes. Capture/setup child processes receive no provider,
bridge or publishing credentials.

### Recover review evidence

A completed agent turn, review publication, merge, and deployment have separate
receipts. The runner first persists the complete change package and report. It
then tries capture before returning its receipt and retiring the container.
Screenshots live in content-addressed storage. The intent binds them to the
base revision, change digest and attempt. A verified baseline survives an
interruption between captures and is reused only for the same capture recipe,
base and change digest. Checkpoint retries retain source changes and confirm
evidence against their own pinned base and final diff.

The maintenance tick schedules an evidence recovery job for incomplete
capture, including legacy Artifacts blockers with intact change packages.
A recovery job uses the saved snapshot and changed blobs, retrieves short-lived
read credentials if needed, and runs setup and capture. It never calls Codex.
On success it resumes publication using the existing publisher. The outbox
persists exponential backoff with a maximum interval. Duplicate deliveries share
a deterministic runtime identity per retry and a storage lock on the attempt.
New retries preserve the original attempt, including its tests and checkpoints.

Use the attempt detail to inspect the capture stage, base revision, change
digest, and last error. If automation reports a missing capture command or
insufficient access to the original source, restore the recipe or access, then
call `recover_review_evidence` or POST to `/api/tasks/{id}/recover-evidence`
with the observed task `version`, `attempt_id`, and stable `publication_id`
(MCP calls it `request_id`). Use `retry_review_publication` or
`/api/tasks/{id}/publish` to retry a saved publication. A historical receipt
without a complete change package needs the original verified output recovered
from storage. An earlier checkpoint or a browser-test summary cannot replace it.

### Reconcile an already merged GitHub review

When the historical UI evidence gate was applied to a GitHub binding, the task
detail shows the saved comparison count, base and manifest digest if available.
If the change has already been merged through a GitHub pull request, use
`reconcile_review_publication` or POST to `/api/tasks/{id}/reconcile-review`.
Supply the attempt, observed task version, GitHub pull request number and a
stable request UUID. Métis verifies the canonical repository and target branch,
the merged PR's immutable head and the complete tree reconstructed from the
saved base and patch. A mismatch leaves publication blocked with a specific
reason. Reconciliation records a normal provider receipt and observes the
existing review. It creates no branch or pull request and cannot mark a
deployment successful. When no review exists, use normal publication retry.

Task #18 used the obsolete gate before it was limited to Cabinitron. Its
[completed attempt](https://metis.from-trees.com/tasks/bfe31862-6a92-4f85-9c0c-11a72de11001/attempts/8162da46-fddb-49b8-9027-c21f84f5f6ab)
was submitted independently using its saved change package in
[GitHub PR #148](https://github.com/noahpeters/metis/pull/148). After this
recovery capability is deployed, read task `bfe31862-6a92-4f85-9c0c-11a72de11001`
for its current version and request reconciliation for attempt
`8162da46-fddb-49b8-9027-c21f84f5f6ab` with `review_number: 148`. Then check
the publication receipt and exact integration revision
`09a78089bab2d98579cf60ea757570a3aef652d9`. Its original
[required CI run](https://github.com/noahpeters/metis/actions/runs/46830647289)
was cancelled. A successful run on a later revision cannot satisfy the
configured deployment gate for this merge.

Task data remains `{ "repositoryBinding":"github-example",
"reviewDescription":"## Change\n\nMarkdown explanation and validation." }`.
The existing UI exposes Run and submit change, publication retry, native review
links, review refresh, and GitHub rework. Rework applies the prior full diff to
the latest target, surfaces text conflicts, rejects unresolved markers, and
conditionally replaces the same change branch/review revision. Human PR-body
edits are preserved; revision summaries are appended idempotently.

**Artifacts rework remains blocked** because its current review update API
lacks an atomic expected-previous-review-version guard. Initial publication and
observation are supported; no unsafe client-only guard is substituted.

## Controlled live validation after authorized rollout

1. Verify CI/deployment for the exact merge, migration 0025, enrolled credentials
   and capability reporting. Confirm existing Worker secrets remain bound.
2. Submit one documentation-only native task against an explicitly disposable
   GitHub repository. Require a single README comment and normal project tests.
3. Independently compare API and D1 task/attempt/execution/publication records.
   Verify D1 contains the tiny Git-reference descriptor and only changed blobs,
   not baseline source. Inspect the native PR's exact files/base/head.
4. Repeat publication/observation against the same execution; confirm no second
   Codex invocation and no duplicate review. Exercise GitHub rework separately.
5. Repeat a documentation-only task against Cabinitron/Artifacts. Verify its
   actual source can resolve despite existing large assets, then inspect the
   source branch and native review. Do not land or approve until authorized.
6. Confirm both containers stopped. Land only the reviewed no-op when authorized,
   then observe exact integration/deployment evidence through the normal release
   pipeline. Local tests and fixture HTTP responses are not live-run proof.

Enrollment and cloud end-to-end checks remain deployment prerequisites. Full
Codex transcript archives, a rich-text editor, approval-rule inference and
Artifacts guarded-update support remain outside this change.

## Live repository execution diagnostics

Repository executions best-effort checkpoint an isolated `progress:<attempt>`
record every five seconds, with at most one write in flight. The existing
execution lease fences writes; capabilities permit writing only that attempt's
progress key, never another task or a publication record. No migration is
needed. Checkpoints never overwrite the execution receipt or change task state.
A failed checkpoint does not fail or replay Codex execution.

The authenticated native task API exposes `observed_progress`, its D1 update
time, and whether the attempt is still running. The existing task page polls
this API and shows running command categories, elapsed time, time since a CLI
event, session identity, and the bounded timeline. Observations older than 15
seconds are marked potentially stale. Terminal result metadata takes precedence;
a retained progress snapshot cannot turn an interrupted run into completion.
This is polling of structured CLI observations, not a raw stdout stream or a
Codex browser session link. Update failures may make observations unavailable.

A trusted provider binding may opt into `captureCommandOutput:true` for a
controlled diagnostic. This retains tails of CLI-reported command output only:
2,000 characters per command and 8,000 across the latest 32 command observations.
Known subscription credential values (including refreshed auth), common
credential-bearing lines and long token-like strings are filtered before
persistence. Provider secrets remain excluded from the CLI environment, and the
repository-store credential guard still applies. The default retains no output.
Private diagnostic tails are untrusted text, rendered as text, and are never
appended to a review description by this feature. Output is available only when
the CLI emits it; a silent child process does not itself generate live output.

### Next Cabinitron no-op experiment

After human merge and exact-commit deployment, use a temporary **read-only**
Cabinitron binding for this diagnostic. Set `readOnlyDiagnostic:true`,
`executionTimeoutMs:2100000` (35 minutes), and `captureCommandOutput:true` in its
trusted configuration. Enroll the diagnostic repository only in the broker's
execution read policy. Use the authenticated private runtime RPC client with
`readOnlyDiagnostic:true` and `repositoryAuthority:{source,remote}` matching the
reviewed binding. This diagnostic uses neither native API submission nor Queues. Diagnostic bindings report `configured:false` for queued admission,
and execution config rejects payloads without the private marker. The longer
mode cannot mint write credentials or publish/update reviews; unexpected source
changes prevent publication.

Create one fresh source-unchanged diagnostic task. Retain the same five project
checks and run the harness exactly once from the prepared repository workspace:

```sh
python3 /app/runtime/container/sequential-checks.py \
  --pnpm /tmp/metis-tools/node_modules/.bin/pnpm --timeout-seconds 1800
```

The harness invokes normal `pnpm lint`, `typecheck`, `test`, `build`, and
`build:worker`, sequentially, without skipping tests or changing flags. It
provides bounded progress every 15 seconds and private
`/tmp/metis-checks-*/progress.json` plus per-check logs. Verification children
receive `CI=true`; the parent Codex environment remains unchanged. Have Codex
poll the same shell session and progress file, printing only the current check
and its last 20 log lines (at most 2,000 characters). Never start another harness
while that session is active. Retain actual elapsed times and final test totals,
or report totals unavailable if no aggregate result was produced.

The default remains four minutes per check. This experiment opts into 30 minutes,
the maximum accepted value, with a 35-minute overall Codex deadline to allow the
other checks and reporting to finish. The container request allows 38 minutes,
idle sleep is 40 minutes, the execution lease is 45 minutes, and the scoped
capability lasts 50 minutes. No D1 schema migration is needed; leases already
store expiry timestamps. These longer values apply only to trusted read-only
diagnostics. Ordinary bindings retain the existing 90-second default,
ten-minute maximum, 20-minute lease, and 30-minute capability.

A check exceeding its selected timeout or 5 MB log limit is terminated; the
harness returns nonzero and stops all later checks. The overall Codex deadline
can still terminate a task; incomplete verification remains blocked. The prior
CI-profile run passed lint and type checking, but tests hit the eight-minute
limit without aggregate counts and neither build ran. A targeted eight-case
comparison passed with CI enabled without a GPU; WebGL errors in full-suite
output do not establish a GPU requirement or a passing full-suite result.

Observe execution/progress records directly through read-only D1 queries during
this private diagnostic; it does not create a native API task record. Compare
its final runtime receipt if available, independently confirm the execution
container is inactive, retain any local bridge error, and remove temporary
read-only enrollment after the run. Do not automatically replay an attempt after
a transport failure: recover its existing D1 result first.

For a subsequent normally enrolled no-op publication test, watch the task
page/API and independently SELECT the corresponding progress
record in D1 during execution. Confirm timestamps advance and output is bounded;
compare the terminal API/D1 results and independently confirm the container
stops. Verify native review bytes/check evidence before claiming publication
success. Remove the temporary Cabinitron enrollment and local credential copies,
while preserving GitHub enrollment, Safari login, and the existing gate/token.

## Unattended Cabinitron review submission

Set the protected production environment input `CABINITRON_ARTIFACTS_REMOTE`
to the verified canonical Git remote. The existing reviewed release passes it
to the repository Worker without printing it. Enroll `from-trees/cabinitron`
in the broker's execution read policy and separate publisher write policy.
The new `cabinitron` alias reuses the existing private store bridge. It stays
unavailable if the enrolled store bridges disagree.

Use `{"repositoryBinding":"cabinitron"}` when capturing a native task. Once
started, Métis stages the Artifacts source, executes Codex, and submits a review
for the resulting change using the private Cabinitron review binding. The
publisher's capability authorizes reads and submission for the task's
deterministic change branch, and Cabinitron records `service:metis` as the
author. Human review and landing use the normal native controls. UI changes
continue to require the configured before/after capture and media transport.

### GitHub target changes during initial publication

For a new GitHub pull request, the publisher can keep the original tested commit if the target advances during execution. It verifies that the pinned base is an ancestor of the new target and computes a clean Git merge in its temporary object store. GitHub receives the original review commit and runs the repository's normal PR checks. The publisher checks the target again before pushing the review branch. If ancestry cannot be proven within the bounded fetch or there is a conflict, publication retains the package for recovery. Updates to existing reviews and native Artifacts publication still require their pinned base.


### Attach a Cabinitron review recovered by an operator

Open the original blocked or failed task and expand **Attach recovered Cabinitron review**. Enter the native diff ID and its full reviewed commit. The native review description must link to the original Métis task. Métis compares the provider's base and changed paths with the latest stopped attempt's saved manifest. The operator selects the final reviewed commit, which can include verification edits made during recovery. The action records their identity, the attempt, the review ID and the commit.

Métis polls Cabinitron without checking out a ChatGPT credential. The original execution receipt remains available in Attempt details. A replacement or changed revision needs explicit attachment. Dependencies wait for approval, passing native checks on the pinned head and deployment evidence. For a batch release, Cabinitron must identify the reviewed head on main and confirm the deployed integration commit across its production workers.
