# Métis sign-in and connector enrollment

Open `https://metis.from-trees.com`, enter your email at `signin.from-trees.com`, then enter the emailed code. Approve Métis the first time it requests your account ID and verified email. Subsequent sign-ins reuse that grant. Your Métis session lasts up to seven days from email verification. Choose **Account → Sign out** to leave Métis. The next explicit sign-in from that browser asks for a fresh code.

## Prepare the existing accounts

The Métis UI Worker uses three protected runtime bindings. Stage them on **metis-ui** before merging. GitHub Actions inherits the bindings during deployment.

| Binding | Value |
| --- | --- |
| `CUSTOS_IDENTITIES` | JSON keyed by verified Custos subject. Each value has `email` (the existing Métis account). The mapping survives a verified primary-email change at Custos. |
| `CUSTOS_CLIENT_SECRET` | Independent random 32-byte base64url secret for the confidential `metis-web` client. |
| `CUSTOS_INTROSPECTION_SECRET` | A second independent secret for the `metis-mcp` resource inspector. |

Obtain each subject from a verified Custos identity issued by `https://signin.from-trees.com`. Map each person individually. Preserve the original Métis email, including the operator account `noah@from-trees.com`. The control plane uses the existing repository-admin allowlist. Removing a subject from the active mapping cuts off its browser and delegated MCP access on the next request.

## Register with Custos

1. In the Custos production environment, set `CUSTOS_METIS_REGISTRATION` to an object with `webHash`, `inspectorHash` and `chatgptRedirectUris`. For each hash, compute SHA-256 over the UTF-8 **secret string** and base64url-encode the digest without padding. Put only digests and callback URLs in this setting.
2. Include the exact ChatGPT connector callback. Métis checks `https://chatgpt.com/connector_platform_oauth_redirect` by default. Set the Métis production variable `METIS_CHATGPT_CALLBACK` if the connector supplies a different exact ChatGPT callback. Release the Custos companion PR first. Its private binding targets the existing Métis UI Worker.
3. Configure the ChatGPT connector with server `https://metis-mcp.from-trees.com/mcp`, OAuth client ID `metis-chatgpt`, PKCE and scope `metis:operate`. It is a registered public client. The web client has its own fixed callback at `https://metis.from-trees.com/auth/callback`.

## Cut over and verify

1. Before merging Métis, confirm the mappings and stage both Worker secrets. Set the production variables `METIS_UI_ACCESS_ID` and `METIS_MCP_ACCESS_ID` to the IDs of the two existing Métis Access apps. Set `METIS_RETIRE_ACCESS=true` for the cutover.
2. The reviewed release checks both registrations at Custos, deploys the Worker, then imports the two legacy gates into isolated Terraform state. It checks IDs, names, account, destinations and delete plans before applying. Reruns skip already absent gates. The normal production configuration continues to manage attachment storage and the planning queue.
3. The release checks the browser redirect, anonymous API denial, MCP bearer challenge and protected-resource discovery. After success, clear the retirement flag.
4. Open Métis, sign in as a mapped user and confirm the expected repositories and tasks. Sign out, sign in again and confirm the same permissions. Reconnect the existing ChatGPT connector through Custos and run the read-only `tools/list`. To withdraw the connector grant, revoke its connection at Custos.
