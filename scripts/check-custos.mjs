import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {issuer, webClient, uiHost, callbackPath} from '../src/ui/custos-login.mjs';
import {resource, mcpClient, scope} from '../src/ui/mcp.mjs';

const ui = 'https://' + uiHost;
const random = () => randomBytes(32).toString('base64url');
const request = (url, init) => fetch(url, {...init, redirect: 'manual', signal: AbortSignal.timeout(10000)});

async function checkRegistration(client, redirect, scopes, target) {
  const state = random();
  const params = new URLSearchParams({client_id: client, redirect_uri: redirect, response_type: 'code',
    prompt: 'none', state, scope: scopes, code_challenge: random(), code_challenge_method: 'S256'});
  if (target) params.set('resource', target);
  const result = await request(issuer + '/authorize?' + params);
  assert.ok([302,303].includes(result.status), 'Custos registration is missing for ' + client);
  const location = new URL(result.headers.get('location'));
  assert.equal(location.searchParams.get('error'), 'login_required');
  assert.equal(location.searchParams.get('state'), state);
  assert.equal(location.searchParams.get('iss'), issuer);
  for (const key of ['error','iss','state']) location.searchParams.delete(key);
  assert.equal(location.href, redirect);
}

async function publicEndpoints() {
  const login = await request(ui);
  assert.equal(login.status, 303);
  const authorize = new URL(login.headers.get('location'));
  assert.equal(authorize.origin + authorize.pathname, issuer + '/authorize');
  assert.equal(authorize.searchParams.get('client_id'), webClient);
  assert.equal(authorize.searchParams.get('redirect_uri'), ui + callbackPath);
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.equal((await request(ui + '/api/status')).status, 401);
  const metadata = new URL('/.well-known/oauth-protected-resource/mcp', resource).href;
  const mcp = await request(resource, {method:'POST'});
  assert.equal(mcp.status, 401);
  assert.ok(mcp.headers.get('www-authenticate')?.includes(`resource_metadata="${metadata}"`));
  const discovery = await (await request(metadata)).json();
  assert.equal(discovery.resource, resource);
  assert.deepEqual(discovery.authorization_servers, [issuer]);
  assert.deepEqual(discovery.scopes_supported, [scope]);
}

if (process.argv[2] === 'registration') {
  const callback = process.env.METIS_CHATGPT_CALLBACK || 'https://chatgpt.com/connector_platform_oauth_redirect';
  assert.equal(new URL(callback).origin, 'https://chatgpt.com');
  await checkRegistration(webClient, ui + callbackPath, 'openid email');
  await checkRegistration(mcpClient, callback, scope, resource);
} else if (process.argv[2] === 'public') {
  for (let attempt = 1; ; attempt++) {
    try { await publicEndpoints(); break; }
    catch (error) { if (attempt === 24) throw error; await delay(5000); }
  }
} else throw Error('Expected registration or public');
