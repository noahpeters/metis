#!/usr/bin/env node

import {importAttachmentBucket} from "./import-attachment-bucket.mjs";
import { spawnSync } from "node:child_process";

const apiToken = process.env.CLOUDFLARE_API_TOKEN || process.env.TF_VAR_cloudflare_api_token;
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || process.env.TF_VAR_cloudflare_account_id;
const applications = [
  { address: "cloudflare_zero_trust_access_application.metis_ui", name: "Metis administration", domain: "metis.from-trees.com/*" },
  { address: "cloudflare_zero_trust_access_application.metis_mcp", name: "Metis MCP", domain: "metis-mcp.from-trees.com" },
];

if (!apiToken || !accountId) {
  console.error("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set.");
  process.exit(1);
}

await importAttachmentBucket(accountId, apiToken);

const pending = applications.filter(({ address }) =>
  spawnSync("terraform", ["-chdir=infra/production", "state", "show", address], { stdio: "ignore" }).status !== 0,
);
if (pending.length === 0) process.exit(0);

const existing = [];
for (let page = 1; ; page++) {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/access/apps?page=${page}&per_page=50`,
    { headers: { Authorization: `Bearer ${apiToken}` }, signal: AbortSignal.timeout(15_000) },
  );
  const payload = await response.json();
  if (!response.ok || !payload.success || !Array.isArray(payload.result)) {
    console.error(`Unable to discover Cloudflare Access applications (${response.status}).`);
    process.exit(1);
  }
  existing.push(...payload.result);
  const totalPages = payload.result_info?.total_pages;
  if (totalPages ? page >= totalPages : payload.result.length < 50) break;
}

for (const { address, name, domain } of pending) {
  const matches = existing.filter(application => application.domain === domain);
  if (matches.length > 1 || matches.some(application => application.name !== name)) {
    console.error(`Conflicting Access application on ${domain}; inspect ownership before applying.`);
    process.exit(1);
  }
  if (matches.length === 0) continue;
  const imported = spawnSync("terraform", ["-chdir=infra/production", "import", "-input=false", address, `accounts/${accountId}/${matches[0].id}`], { stdio: "inherit" });
  if (imported.status !== 0) process.exit(imported.status ?? 1);
}
