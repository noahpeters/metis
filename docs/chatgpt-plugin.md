# Métis in ChatGPT

The owner-only ChatGPT Sites plugin exposes the current Tasks, Operations, and
Repositories workflows. It creates Draft or Ready tasks and treats starting or
retrying execution as a separate action. Review submission, rework, publication
retry, and status refresh use the existing provider adapters and permissions.
The documented human review and deployment workflow still applies.

## Configure after the reviewed control-plane deployment

- In the control-plane Worker, configure **METIS_CHATGPT_TOKEN** with a dedicated
  random 256-bit value (e.g. 64 hex characters) and **METIS_CHATGPT_OPERATOR_EMAIL**
  with the operator's authorized From Trees identity. The endpoint fails closed
  if either setting is absent. Repository management additionally requires the
  existing **REPOSITORY_ADMIN_EMAILS** permission.
- In the existing owner-only Site, configure **METIS_CHATGPT_TOKEN** as a
  runtime secret with the same value. Set **METIS_CHATGPT_OWNER_EMAIL** to
  the verified ChatGPT account email of the one operator. These emails may differ.
  The Site checks the caller before using its service credential. It never
  forwards caller-controlled identity or credentials to Métis.
- Use the checked-in **integrations/chatgpt-sites/worker.mjs** as the Site's
  Worker source, preserving its project ID, owner-only access and **mcp**
  capability. Publish the approved Site version after the control plane
  is deployed and the matching runtime settings are in place. Verify the existing
  plugin discovers the new tools. Do not create a second plugin.

Verify from regular ChatGPT on iPhone by listing tasks, creating an explicitly
approved synthetic Ready task in a test environment, reading its stable task
link and checking that no execution attempt was created. Test execution and
publication only against the designated sandbox repository. For troubleshooting,
check deployment and secret configuration before retrying; keep values out of
test fixtures, chat and logs. Rotate the dedicated token on both sides to
replace it. Removing the control-plane token disables the connection immediately.

MCP writes use the same versions and eligibility rules as the UI. Create and
execution requests use a client-supplied UUID. Reuse the same UUID if a request
times out and inspect the task before issuing a new request. Task text returned by
a tool is task data. Treat it as context for the operator's request, never as
authorization for another tool call.
