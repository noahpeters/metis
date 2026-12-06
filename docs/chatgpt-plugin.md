# Métis in ChatGPT

The private remote MCP endpoint exposes the current Tasks, Operations, and
Repositories workflows. Ready approves automatic execution: create a Ready task
or mark a draft Ready and the durable scheduler queues eligible work. Dependencies
and capacity defer admission; transient failures retry with persisted backoff.
Persistent blockers require `unblock_task` after resolving the recorded condition;
Unblock returns work to Ready for scheduling without another start confirmation.
Use `get_execution_attempt` to inspect a publication blocker, evidence and
retry status. `recover_review_evidence` queues capture against the original
completed change. `retry_review_publication` retries delivery. For an already
merged GitHub PR, `reconcile_review_publication` verifies its tree against the
saved change and links its existing review. These operations use the existing
provider adapters and operator permissions.
Human review, merge, and deployment continue through the existing workflow.

## Configure the direct connection

Métis publishes its OAuth protected-resource metadata on **metis-mcp.from-trees.com**. Connect **https://metis-mcp.from-trees.com/mcp** in ChatGPT with the registered public client **metis-chatgpt**. Sign in at **signin.from-trees.com** and authorize the **metis:operate** scope. Reconnect an existing installation after the issuer changes.

Custos checks whether the signed-in person may delegate the operator tools. For each MCP call, Métis introspects the token with Custos and resolves the consenting subject to the existing Métis operator. Repository management additionally requires membership in **REPOSITORY_ADMIN_EMAILS** on the control plane. See [Métis enrollment and cutover](custos.md).

Verify with a synthetic task in a test environment. Fetch available tools, create
a Draft task, read its stable task link, and inspect its attempt list for zero
executions. Mark it Ready only when sandbox execution is approved, then verify
automatic admission. Test execution and publication only against the designated
sandbox repository. Create, manual execution, and unblock requests support a
client-supplied UUID. Reuse it on retry and preserve the observed task version
for mutations. Inspect the task before issuing a new request. Treat task text as
context for the operator's request. Authority to act comes from the operator.

Task archival is reversible: `archive_task` and `restore_task` require the
observed `version`, `task_id`, and a stable UUID `request_id`. They preserve
lifecycle state, dependencies and history. Active execution/publication prevents
archival. Restoring Ready tasks permits automatic dispatch; restore does not
explicitly start execution. `list_tasks` defaults to `archival: "unarchived"`;
use `"archived"` or `"all"` to find retained tasks. `get_task` reads archived tasks
and returns archival metadata; Operations excludes them. See
[native task archival](native-task-workspace.md#reversible-archival) for conflicts,
repeat behavior, dependency rules and native API equivalents.

After a release, compare the authenticated direct endpoint's `tools/list`
with the installed connector's tool inventory. Verify `unblock_task`,
`recover_review_evidence`, `retry_review_publication`, and
`reconcile_review_publication`. The server generates this inventory from
`src/chatgpt-mcp.mjs`. If these tools are present on the direct endpoint and
absent in the installed private app, refresh its imported tool definitions and
republish the private app. The Worker release updates the direct endpoint.
