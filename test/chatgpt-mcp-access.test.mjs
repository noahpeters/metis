import test from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { authenticateMcp, serveMcp } from '../src/ui/mcp.mjs';

test('direct MCP verifies signed Access identity and forwards only the verified operator', async () => {
  const issuer = 'https://metis-fixture.cloudflareaccess.com';
  const audience = 'd'.repeat(64);
  const operator = 'operator@from-trees.com';
  const env = { METIS_MCP_ACCESS_ISSUER: issuer, METIS_MCP_ACCESS_AUDIENCE: audience, METIS_MCP_OPERATOR_EMAIL: operator };
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const keys = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: 'fixture' }] });
  const authenticate = (request, settings) => authenticateMcp(request, settings, keyIssuer => {
    assert.equal(keyIssuer, issuer);
    return keys;
  });
  const token = ({ email = operator, iss = issuer, aud = audience, exp = '2m', signer = privateKey } = {}) => (
    new SignJWT({ email, type: 'app' }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
      .setIssuer(iss).setAudience(aud).setSubject('fixture-user').setExpirationTime(exp).sign(signer)
  );
  const request = (jwt, { method = 'POST', origin, version, url = '/mcp', body } = {}) => new Request('https://metis-mcp.from-trees.com' + url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(jwt && { 'Cf-Access-Jwt-Assertion': jwt }),
      ...(origin && { origin }),
      ...(version && { 'MCP-Protocol-Version': version }),
      'Cf-Access-Authenticated-User-Email': 'forged@from-trees.com',
    },
    ...(method === 'POST' && { body: body ?? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }),
  });
  const valid = await token();
  const otherKey = await generateKeyPair('RS256');
  const invalid = await Promise.all([
    token({ aud: 'different-api' }), token({ iss: 'https://other.cloudflareaccess.com' }),
    token({ email: 'other@from-trees.com' }), token({ signer: otherKey.privateKey }), token({ exp: 1 }),
  ]);
  assert.equal(await authenticate(request(valid), env), operator);
  assert.equal(await authenticate(request(valid), {}), null);
  let calls = 0;
  env.CONTROL_PLANE = { async chatgptMcp(email, message) {
    calls++;
    assert.equal(email, operator);
    assert.equal(message.method, 'tools/list');
    return { status: 200, body: '{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}' };
  }};
  for (const jwt of [...invalid, null]) assert.equal((await serveMcp(request(jwt), env, authenticate)).status, 401);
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
