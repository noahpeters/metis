import { workspaceShell } from './workspace-shell.mjs';
import { authenticate, beginLogin, finishLogin, logout, signedOut, signedOutPath, callbackPath, uiHost } from './custos-login.mjs';
import { proxyApi, response } from './api.mjs';
import { delegationPolicy, mcpHostname, serveMcp } from './mcp.mjs';

const assetPaths = new Set(['/build/assets/workspaces.js', '/build/assets/stylex.css']);
const workspacePath = /^\/(?:repositories|dashboard|tasks(?:\/[0-9a-f-]+(?:\/attempts\/[0-9a-f-]+)?)?)?$/;
const noStore = { 'cache-control': 'no-store' };

function accountPage(signedIn) {
  const title = signedIn ? 'Sign out of Métis?' : 'Signed out of Métis';
  const action = signedIn ? '<form method="post" action="/auth/logout"><button>Sign out</button></form>' :
    '<a href="/auth/login">Sign in with Custos</a>';
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><main><h1>${title}</h1>${action}</main></html>`, {
    headers: { ...noStore, 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'same-origin',
      'content-security-policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" },
  });
}

export default { async fetch(request, env, ctx) {
  const url = new URL(request.url);
  if (ctx?.props?.custosDelegation === true) return delegationPolicy(request, env);
  if (url.hostname === mcpHostname) return serveMcp(request, env);
  const deployed = url.origin === 'https://' + uiHost;
  if (env.ENVIRONMENT === 'production' && !deployed) return new Response('Access denied', { status: 401, headers: noStore });
  if (assetPaths.has(url.pathname)) return env.ASSETS.fetch(request);
  if (deployed) {
    if (url.pathname === callbackPath && request.method === 'GET') return finishLogin(request, env);
    if (url.pathname === '/auth/logout' && request.method === 'POST') return logout(request);
    if (url.pathname === signedOutPath && request.method === 'GET') return accountPage(false);
    if (url.pathname === '/auth/login' && request.method === 'GET') return beginLogin(env, '/', signedOut(request));
  }
  try {
    const identity = await authenticate(request, env);
    if (url.pathname.startsWith('/api/')) {
      if (!identity) return response({ error: { message: 'Sign in to Métis.' } }, 401);
      return proxyApi(request, env, identity);
    }
    if (deployed && url.pathname === '/auth/logout' && request.method === 'GET') return accountPage(Boolean(identity));
    if (request.method !== 'GET' || !workspacePath.test(url.pathname)) return new Response('Not found', { status: 404, headers: noStore });
    if (!identity) {
      if (!deployed) throw Error('Unauthorized');
      if (signedOut(request)) return accountPage(false);
      return beginLogin(env, url.pathname + (url.search.length < 1024 ? url.search : ''), false);
    }
    const nonce = crypto.randomUUID();
    const page = url.pathname === '/dashboard' ? 'dashboard' : url.pathname === '/' ? 'operations' : url.pathname === '/repositories' ? 'repositories' : 'tasks';
    const csp = `default-src 'self'; style-src 'self' 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;
    return new Response(workspaceShell(page, nonce), {
      headers: { ...noStore, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp },
    });
  } catch {
    return new Response('Access denied', { status: 401, headers: noStore });
  }
} };
