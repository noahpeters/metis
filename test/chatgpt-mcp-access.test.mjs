import test from 'node:test';
import assert from 'node:assert/strict';
import { authenticateMcp, serveMcp, resource, mcpClient, scope } from '../src/ui/mcp.mjs';
import worker from '../src/ui/worker.mjs';
import { issuer } from '../src/ui/custos-login.mjs';

test('MCP rechecks the Custos grant and current operator mapping for every call', async () => {
  const operator = 'noah@from-trees.com';
  const valid = 'a'.repeat(43);
  const env = { CUSTOS_INTROSPECTION_SECRET:'s'.repeat(43),
    CUSTOS_IDENTITIES:JSON.stringify({owner:{email:operator,custosEmail:'owner@example.test'}}) };
  const inspect = (req, settings, override = {}) => authenticateMcp(req, settings, async (url, init) => {
    assert.equal(url, issuer + '/introspect');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers.Authorization, 'Basic ' + btoa('metis-mcp:' + env.CUSTOS_INTROSPECTION_SECRET));
    assert.equal(init.body.get('token'), valid);
    return Response.json({active:true,iss:issuer,aud:resource,sub:'connection',delegated_by:'owner',
      client_id:mcpClient,scope,exp:Math.floor(Date.now()/1000)+60,token_type:'Bearer',...override});
  });
  const authenticate = (req, settings) => inspect(req, settings);
  const request = (jwt, { method = 'POST', origin, version, url = '/mcp', body } = {}) => new Request('https://metis-mcp.from-trees.com' + url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(jwt && { Authorization: 'Bearer ' + jwt }),
      ...(origin && { origin }),
      ...(version && { 'MCP-Protocol-Version': version }),
      'Cf-Access-Authenticated-User-Email': 'forged@from-trees.com',
    },
    ...(method === 'POST' && { body: body ?? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }),
  });
  let calls = 0;
  env.CONTROL_PLANE = { async chatgptMcp(email, message) {
    calls++;
    assert.equal(email, operator);
    assert.equal(message.method, 'tools/list');
    return { status: 200, body: '{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}' };
  }};
  for (const override of [{active:false}, {iss:'other'}, {aud:'other'}, {sub:''}, {client_id:'other'}, {exp:1},
      {token_type:'id_token'}, {scope:'other'}, {delegated_by:'other'}]) {
    const denied = await serveMcp(request(valid), env, (req, settings) => inspect(req, settings, override));
    assert.equal(denied.status, 401);
  }
  const anonymous = await serveMcp(request(null), env, authenticate);
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get('www-authenticate'), /oauth-protected-resource\/mcp/);
  assert.equal((await serveMcp(request(valid), env, () => { throw Error(); })).status, 503);
  assert.equal((await serveMcp(request(valid, { origin: 'https://evil.test' }), env, authenticate)).status, 403);
  assert.equal((await serveMcp(request(valid, { method: 'GET' }), env, authenticate)).status, 405);
  assert.equal((await serveMcp(request(valid, { version: 'unknown' }), env, authenticate)).status, 400);
  assert.equal((await serveMcp(request(valid, { url: '/tasks' }), env, authenticate)).status, 404);
  const oversized = await serveMcp(request(valid, { body: '"' + 'x'.repeat(40001) + '"' }), env, authenticate);
  assert.equal((await oversized.json()).error.code, -32700);
  assert.equal(calls, 0);
  const response = await serveMcp(request(valid, { origin: 'https://chatgpt.com' }), env, authenticate);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).result.tools, []);
  assert.equal(calls, 1);
});

test('only the private Custos binding can request a delegation decision', async () => {
  const env = { ENVIRONMENT:'production', CUSTOS_IDENTITIES:JSON.stringify({
    owner:{email:'noah@from-trees.com',custosEmail:'a@example.test'},
    member:{email:'member@from-trees.com',custosEmail:'b@example.test'},
  }) };
  const data = {issuer,subject:'owner',client_id:mcpClient,resource,scopes:[scope]};
  const policy = (override, ctx, origin='https://policy.internal') => worker.fetch(
    new Request(origin + '/custos/delegation', {method:'POST',body:JSON.stringify({...data,...override})}), env, ctx);
  const binding = {props:{custosDelegation:true}};
  assert.equal((await (await policy({}, binding)).json()).allowed, true);
  for (const override of [{subject:'member'}, {subject:'removed'}, {issuer:'another'}, {client_id:'other'},
    {resource:'another'}, {scopes:[scope,'extra']}]) {
    assert.equal((await (await policy(override, binding)).json()).allowed, false);
  }
  for (const origin of ['https://metis.from-trees.com','https://metis-mcp.from-trees.com','https://policy.internal']) {
    assert.ok((await policy({}, {}, origin)).status >= 400);
  }
  const discovery = await worker.fetch(new Request(new URL('/.well-known/oauth-protected-resource/mcp',resource)), env);
  assert.deepEqual(await discovery.json(), {resource,authorization_servers:[issuer],scopes_supported:[scope],bearer_methods_supported:['header']});
});
