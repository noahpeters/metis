# Métis in ChatGPT

The private remote MCP endpoint exposes the current Tasks, Operations, and
Repositories workflows. Create a Draft or Ready task, then start or retry
execution with a separate action. Review submission, rework, publication retry,
and status refresh use the existing provider adapters and operator permissions.
Human review, merge, and deployment continue through the existing workflow.

## Configure the direct connection

The reviewed production workflow provisions the dedicated Cloudflare Access
application on **metis-mcp.from-trees.com** through Terraform. It enables
[Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/),
restricts client redirects to ChatGPT and authorizes the operator declared in
`infra/production/main.tf`. After apply, GitHub Actions passes the issuer, app
audience and operator to Wrangler for the **metis-ui** Worker. Repository
management additionally requires membership in **REPOSITORY_ADMIN_EMAILS** on
the control plane.

After the merge deployment and discovery check pass, connect
**https://metis-mcp.from-trees.com/mcp** as a custom MCP server using OAuth.
OpenAI documents custom-server setup on ChatGPT web. Verify that the installed
integration can be selected and tools can be called from ordinary ChatGPT on
iPhone before using that workflow with task data.

Access issues and validates the client's OAuth access token. The Worker verifies
the resulting signed Access assertion against the configured issuer and audience,
checks the operator identity, then calls the private service binding. Each action
uses the operator identity and the same versions and eligibility rules as the UI.

Verify with a synthetic task in a test environment. Fetch available tools, create
a Ready task, read its stable task link, and inspect its attempt list for zero
executions. Test execution and publication only against the designated sandbox
repository. Create and execution requests use a client-supplied UUID. Reuse it
on retry and inspect the task before issuing a new request. Treat task text as
context for the operator's request. Authority to act comes from the operator.
