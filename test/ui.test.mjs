import assert from "node:assert/strict";
import test from "node:test";
import { allowedApiRequest, proxyApi } from "../src/ui/api.mjs";
import { authenticate, emailAllowed } from "../src/ui/auth.mjs";
import uiWorker from "../src/ui/worker.mjs";

test("authorization matches only the exact organization domain", () => {
  assert.equal(emailAllowed("Person@FROM-TREES.COM"), true);
  assert.equal(emailAllowed("person@evilfrom-trees.com"), false);
  assert.equal(emailAllowed("@from-trees.com"), false);
});

test("deployed auth requires the identity header injected by Cloudflare Access", async () => {
  await assert.rejects(authenticate(new Request("https://ui/"), { ENVIRONMENT: "production" }));
  await assert.rejects(authenticate(new Request("https://ui/", { headers: { "Cf-Access-Authenticated-User-Email": "user@example.com" } }), { ENVIRONMENT: "production" }));
  assert.equal((await authenticate(new Request("https://ui/", { headers: { "Cf-Access-Authenticated-User-Email": "User@FROM-TREES.COM" } }), { ENVIRONMENT: "production" })).email, "user@from-trees.com");
});

test("local auth is explicit and cannot be enabled in a deployed environment", async () => {
  await assert.rejects(authenticate(new Request("https://ui/"), { ENVIRONMENT: "production", LOCAL_AUTH_ENABLED: "true", LOCAL_AUTH_EMAIL: "dev@from-trees.com" }));
  assert.equal((await authenticate(new Request("https://ui/"), { ENVIRONMENT: "local", LOCAL_AUTH_ENABLED: "true", LOCAL_AUTH_EMAIL: "dev@from-trees.com" })).email, "dev@from-trees.com");
});

test("UI keeps native task and repository routes and retires the GitHub scheduler", () => {
  for (const route of ["/api/status", "/api/tasks", "/api/repository-registrations", "/api/task-repositories"])
    assert.equal(allowedApiRequest("GET", route), true);
  for (const route of ["/api/pacing", "/api/stream", "/api/repositories", "/api/repositories/revalidate",
    "/api/issues/reset-ready", "/api/issues/force-complete", "/api/pacing/nudge", "/api/capacity/reenergize"])
    for (const method of ["GET", "POST"]) assert.equal(allowedApiRequest(method, route), false);
});

test("status forwards only the authenticated identity", async () => {
  const calls = [];
  const env = { CONTROL_PLANE: { async uiStatus(email) {
    calls.push(email);
    return { status: 200, body: JSON.stringify({ occupied: 1, capacity: 3 }) };
  } } };
  const result = await proxyApi(new Request("https://ui/api/status"), env, { email: "admin@from-trees.com" });
  assert.equal(result.status, 200);
  assert.deepEqual(calls, ["admin@from-trees.com"]);
});

test("SSR fails closed and never caches unauthorized state", async () => {
  const response = await uiWorker.fetch(new Request("https://ui/"), {});
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(await response.text(), /Access denied/);
});

test("authenticated pages use the shared workspace bundle and matching style nonce", async () => {
  const env = { ENVIRONMENT: "local", LOCAL_AUTH_ENABLED: "true", LOCAL_AUTH_EMAIL: "admin@from-trees.com" };
  const response = await uiWorker.fetch(new Request("https://ui/"), env);
  const html = await response.text();
  assert.match(html, /data-page="operations"/);
  assert.match(html, /src="\/build\/assets\/workspaces\.js"/);
  assert.match(response.headers.get("content-security-policy"), new RegExp("nonce-" + html.match(/name="csp-nonce" nonce="([^"]+)"/)[1]));
});

test("UI serves the shared bundle and stylesheet from the asset binding", async () => {
  const seen = [];
  const paths = ["/build/assets/workspaces.js", "/build/assets/stylex.css"];
  const env = { ASSETS: { fetch(request) { seen.push(new URL(request.url).pathname); return new Response("asset"); } } };
  for (const path of paths) assert.equal((await uiWorker.fetch(new Request(`https://ui${path}`), env)).status, 200);
  assert.deepEqual(seen, paths);
});

test('dashboard has an authenticated native workspace route',async()=>{
  const env={ENVIRONMENT:'local',LOCAL_AUTH_ENABLED:'true',LOCAL_AUTH_EMAIL:'admin@from-trees.com'};
  const response=await uiWorker.fetch(new Request('https://ui/dashboard'),env);
  assert.equal(response.status,200);assert.match(await response.text(),/data-page="dashboard"/);
  assert.equal((await uiWorker.fetch(new Request('https://ui/dashboard'),{})).status,401);
});
