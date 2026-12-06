import { issuer } from './custos-login.mjs';
import { mappedAccount } from './auth.mjs';
export const mcpHostname = 'metis-mcp.from-trees.com';
const maxRequestBytes = 40_000;
const allowedOrigins = new Set(['https://' + mcpHostname, 'https://chatgpt.com']);
const versions = new Set(['2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28']);
export const resource = 'https://' + mcpHostname + '/mcp';
export const mcpClient = 'metis-chatgpt';
export const scope = 'metis:operate';
const metadataPath = '/.well-known/oauth-protected-resource/mcp';
const metadataUrl = 'https://' + mcpHostname + metadataPath;
const operator = 'noah@from-trees.com';

function delegatedEmail(env, subject) {
  const account = mappedAccount(env, subject);
  return account?.email === operator ? operator : null;
}

export async function delegationPolicy(request, env) {
  if (request.method !== 'POST' || request.url !== 'https://policy.internal/custos/delegation') return fail('Not found.', 404);
  try {
    const grant = await request.json();
    const allowed = grant.issuer === issuer && grant.resource === resource && grant.client_id === mcpClient &&
      Array.isArray(grant.scopes) && grant.scopes.length === 1 && grant.scopes[0] === scope &&
      Boolean(delegatedEmail(env, grant.subject));
    return Response.json({ allowed }, { headers: { 'cache-control': 'no-store' } });
  } catch { return fail('Invalid delegation.', 400); }
}

function fail(message, status, headers = {}) {
  return Response.json({ error: { message } }, { status, headers: { 'cache-control': 'no-store', ...headers } });
}

export async function authenticateMcp(request, env, send = fetch) {
  const token = /^Bearer ([\w-]{43})$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
  const secret = env.CUSTOS_INTROSPECTION_SECRET;
  if (!token || !secret || secret.length < 32) return null;
  const response = await send(issuer + '/introspect', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000),
    headers: { Authorization: 'Basic ' + btoa('metis-mcp:' + encodeURIComponent(secret)) },
    body: new URLSearchParams({ token }),
  });
  if (!response.ok) throw Error('Custos introspection unavailable');
  const grant = await response.json();
  if (grant.active !== true || grant.iss !== issuer || grant.aud !== resource ||
      grant.client_id !== mcpClient || grant.token_type !== 'Bearer' || grant.scope !== scope ||
      !Number.isSafeInteger(grant.exp) || grant.exp <= Date.now() / 1000 ||
      typeof grant.sub !== 'string' || !grant.sub) return null;
  return delegatedEmail(env, grant.delegated_by);
}

async function readJson(request) {
  const reader = request.body?.getReader();
  if (!reader) throw Error('A JSON body is required.');
  let bytes = 0;
  let body = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return JSON.parse(body + decoder.decode());
    bytes += value.byteLength;
    if (bytes > maxRequestBytes) {
      await reader.cancel();
      throw Error('Request too large.');
    }
    body += decoder.decode(value, { stream: true });
  }
}

export async function serveMcp(request, env, authenticate = authenticateMcp) {
  const url = new URL(request.url);
  if (request.method === 'GET' && !url.search &&
      [metadataPath, '/.well-known/oauth-protected-resource'].includes(url.pathname)) {
    return Response.json({ resource, authorization_servers: [issuer], scopes_supported: [scope],
      bearer_methods_supported: ['header'] });
  }
  if (url.pathname !== '/mcp' || url.search) return fail('Not found.', 404);


  const origin = request.headers.get('origin');
  if (origin !== null && !allowedOrigins.has(origin)) return fail('Origin denied.', 403);
  let email;
  try { email = await authenticate(request, env); }
  catch { return fail('Custos is temporarily unavailable.', 503); }
  if (!email) return fail('A verified Métis operator is required.', 401, {
    'WWW-Authenticate': `Bearer resource_metadata="${metadataUrl}", scope="${scope}"`,
  });
  if (request.method !== 'POST') return fail('Use POST for this MCP endpoint.', 405, { allow: 'POST' });
  const version = request.headers.get('mcp-protocol-version');
  if (version !== null && !versions.has(version)) return fail('Unsupported MCP protocol version.', 400);
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return fail('Expected application/json.', 415);

  let message;
  try { message = await readJson(request); }
  catch {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid or oversized JSON request.' } },
      { headers: { 'cache-control': 'no-store' } });
  }

  try {
    const upstream = await env.CONTROL_PLANE.chatgptMcp(email, message);
    return new Response(upstream.status === 202 ? null : upstream.body, {
      status: upstream.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  } catch {
    return fail('Métis is temporarily unavailable.', 503);
  }
}
