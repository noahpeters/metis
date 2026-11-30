import { createRemoteJWKSet, jwtVerify } from 'jose';
import { emailAllowed } from './auth.mjs';

export const mcpHostname = 'metis-mcp.from-trees.com';
const maxRequestBytes = 40_000;
const allowedOrigins = new Set(['https://' + mcpHostname, 'https://chatgpt.com']);
const versions = new Set(['2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28']);
const accessKeys = new Map();

function fail(message, status, headers = {}) {
  return Response.json({ error: { message } }, { status, headers: { 'cache-control': 'no-store', ...headers } });
}

export function cloudflareAccessKeys(issuer) {
  if (!accessKeys.has(issuer)) {
    accessKeys.set(issuer, createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer)));
  }
  return accessKeys.get(issuer);
}

export async function authenticateMcp(request, env, keysForIssuer = cloudflareAccessKeys) {
  const issuer = env.METIS_MCP_ACCESS_ISSUER;
  const audience = env.METIS_MCP_ACCESS_AUDIENCE;
  const operator = env.METIS_MCP_OPERATOR_EMAIL?.trim().toLowerCase();
  const assertion = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer ?? '') ||
      !/^[a-f0-9]{64}$/.test(audience ?? '') || !emailAllowed(operator) || !assertion) return null;

  try {
    const { payload } = await jwtVerify(assertion, keysForIssuer(issuer), {
      issuer, audience, algorithms: ['RS256'], requiredClaims: ['exp', 'sub', 'email'],
    });
    const email = typeof payload.email === 'string' && payload.email.trim().toLowerCase();
    return email === operator && payload.type === 'app' ? email : null;
  } catch {
    return null;
  }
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
  if (url.pathname !== '/mcp' || url.search) return fail('Not found.', 404);
  if (request.method !== 'POST') return fail('Use POST for this MCP endpoint.', 405, { allow: 'POST' });

  const origin = request.headers.get('origin');
  if (origin !== null && !allowedOrigins.has(origin)) return fail('Origin denied.', 403);
  const email = await authenticate(request, env);
  if (!email) return fail('A verified Métis operator is required.', 401);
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
