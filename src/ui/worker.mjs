import { workspaceShell } from './workspace-shell.mjs';
import { authenticate } from "./auth.mjs";
import { proxyApi } from "./api.mjs";
import { mcpHostname, serveMcp } from "./mcp.mjs";

const assetPaths = new Set(["/build/assets/workspaces.js", "/build/assets/stylex.css"]);

export default { async fetch(request, env) {
  const url = new URL(request.url);
  if (url.hostname === mcpHostname) return serveMcp(request, env);
  if (assetPaths.has(url.pathname)) return env.ASSETS.fetch(request);
  try {
    const identity = await authenticate(request, env);
    if (url.pathname.startsWith("/api/")) return proxyApi(request, env, identity);
    if (request.method !== "GET" || !(url.pathname === "/" || url.pathname === "/repositories" || url.pathname === "/dashboard" || /^\/tasks(?:\/[0-9a-f-]+(?:\/attempts\/[0-9a-f-]+)?)?$/.test(url.pathname))) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
    // React Aria attaches the per-response nonce to its interaction styles.
    const nonce = crypto.randomUUID();
    const page = url.pathname === "/dashboard" ? "dashboard" : url.pathname === "/" ? "operations" : url.pathname === "/repositories" ? "repositories" : "tasks";
    const csp = `default-src 'self'; style-src 'self' 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`;
    return new Response(workspaceShell(page, nonce), {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": csp },
    });
  } catch {
    return new Response("<!doctype html><title>Unauthorized · metis</title><main><h1>Access denied</h1><p>A verified from-trees.com identity is required.</p></main>", { status: 401, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
} };
