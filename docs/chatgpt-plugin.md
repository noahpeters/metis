# Métis in ChatGPT

The private remote MCP endpoint exposes the current Tasks, Operations, and
Repositories workflows. Create a Draft or Ready task, then start or retry
execution with a separate action. Review submission, rework, publication retry,
and status refresh use the existing provider adapters and operator permissions.
Human review, merge, and deployment continue through the existing workflow.

## Configure the direct connection

1. Configure a dedicated Cloudflare Access application for
   **metis-mcp.from-trees.com** on the same Cloudflare account as the existing
   UI Worker. Enable [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)
   and dynamic client registration. Allow the exact ChatGPT redirect URI shown
   in the connector setup. Restrict the Access Allow policy to the designated
   From Trees operator.
2. Configure **METIS_MCP_ACCESS_ISSUER** with the exact HTTPS Cloudflare Access
   team origin, **METIS_MCP_ACCESS_AUDIENCE** with the dedicated application's
   AUD tag, and **METIS_MCP_OPERATOR_EMAIL** with the operator's authorized
   From Trees email on the **metis-ui** Worker. The connection fails closed
   until these settings are present. Repository management additionally requires
   membership in **REPOSITORY_ADMIN_EMAILS** on the control plane.
3. After the reviewed Workers deployment, connect
   **https://metis-mcp.from-trees.com/mcp** as a custom MCP server using OAuth.
   OpenAI documents the private custom-server setup on ChatGPT web. Verify that
   the installed integration can be selected and tools can be called from
   ordinary ChatGPT on iPhone before using that workflow with task data.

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
