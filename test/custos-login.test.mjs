import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import test from 'node:test';
import {build} from 'esbuild';
import {exportJWK, generateKeyPair, SignJWT} from 'jose';
import {Miniflare, convertV4MiniflareOptions} from 'miniflare';
import {issuer, webClient} from '../src/ui/custos-login.mjs';
import {resource, scope, mcpClient} from '../src/ui/mcp.mjs';

test('Custos signs in a mapped Métis account in workerd, caps the session and signs out locally', async t => {
  const ui = 'https://metis.from-trees.com';
  const callback = ui + '/auth/callback';
  const mapped = {custosEmail:'verified@example.test',email:'noah@from-trees.com'};
  const sessionAge = 1000;
  const secret = 'synthetic-private-client-secret-for-runtime-test';
  const {privateKey, publicKey} = await generateKeyPair('RS256');
  const jwk = {...await exportJWK(publicKey),kid:'fixture'};
  const {outputFiles} = await build({entryPoints:['src/ui/worker.mjs'],bundle:true,format:'esm',write:false});
  let challenge, claims, code;
  const outboundService = async request => {
    if (request.url === issuer + '/jwks') return Response.json({keys:[jwk]});
    assert.equal(request.url, issuer + '/token');
    assert.equal(request.headers.get('authorization'), 'Basic ' + btoa(webClient + ':' + secret));
    const form = new URLSearchParams(await request.text());
    assert.equal(form.get('code'), code);
    assert.equal(form.get('redirect_uri'), callback);
    assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), challenge);
    return Response.json({id_token:await new SignJWT(claims).setProtectedHeader({alg:'RS256',kid:jwk.kid}).sign(privateKey)});
  };
  const bindings = {ENVIRONMENT:'production',CUSTOS_CLIENT_SECRET:secret,CUSTOS_IDENTITIES:JSON.stringify({person:mapped})};
  const app = {name:'ui',modules:true,script:outputFiles[0].text,bindings,outboundService};
  const mf = new Miniflare(convertV4MiniflareOptions({compatibilityDate:'2026-08-30',cf:false,workers:[
    app, {...app,name:'removed',bindings:{...bindings,CUSTOS_IDENTITIES:'{}'}},
    {name:'provider',modules:true,script:'export default {fetch(r,env){return env.POLICY_METIS.fetch(r)}}',
      serviceBindings:{POLICY_METIS:{name:'ui',props:{custosDelegation:true}}}},
  ]}));
  t.after(() => mf.dispose());
  const fetchUi = (path, init) => mf.dispatchFetch(ui + path, {redirect:'manual',...init});
  async function flow(overrides={}, invalidState=false) {
    const begin = await fetchUi('/tasks?view=board');
    assert.equal(begin.status,303);
    const url = new URL(begin.headers.get('location'));
    assert.equal(url.origin + url.pathname,issuer + '/authorize');
    const params = url.searchParams;
    assert.equal(params.get('redirect_uri'),callback);
    assert.equal(params.get('scope'),'openid email');
    assert.equal(params.get('code_challenge_method'),'S256');
    challenge = params.get('code_challenge');
    code = randomBytes(32).toString('base64url');
    const now = Math.floor(Date.now()/1000);
    claims = {sub:'person',email:mapped.custosEmail,email_verified:true,iss:issuer,aud:webClient,exp:now+300,
      nonce:params.get('nonce'),iat:now,auth_time:now-sessionAge,...overrides};
    const query = new URLSearchParams({code,state:invalidState?'wrong':params.get('state'),iss:issuer});
    return fetchUi('/auth/callback?' + query, {headers:{cookie:begin.headers.get('set-cookie').split(';')[0]}});
  }
  for (const overrides of [{sub:'other'}, {nonce:'other'}, {iss:'other'}, {aud:'other'},
    {email_verified:false},{email:''},{auth_time:1}]) assert.equal((await flow(overrides)).status,403);
  assert.equal((await flow({},true)).status,403);
  const success = await flow({email:'new-primary@example.test'});
  assert.equal(success.status,303);
  assert.equal(success.headers.get('location'),'/tasks?view=board');
  const session = success.headers.getSetCookie().find(v=>v.startsWith('__Host-metis-session='));
  const age = Number(/Max-Age=(\d+)/.exec(session)[1]);
  assert.ok(age <= 604800-sessionAge && age >= 604800-sessionAge-5);
  const headers = {cookie:session.split(';')[0]};
  assert.equal((await fetchUi('/tasks',{headers})).status,200);
  const removed = await mf.getWorker('removed');
  assert.equal((await removed.fetch(ui+'/api/status',{headers})).status,401);
  assert.equal((await fetchUi('/auth/logout',{method:'POST',headers})).status,403);
  const signout = await fetchUi('/auth/logout',{method:'POST',headers:{...headers,origin:ui}});
  assert.equal(signout.status,303,await signout.text());
  assert.equal(signout.headers.get('location'),'/signed-out');
  assert.ok(signout.headers.getSetCookie().some(v=>v.startsWith('__Host-metis-session=;') && v.endsWith('Max-Age=0')));
  const after = {headers:{cookie:'__Host-metis-signed-out=1'}};
  assert.match(await (await fetchUi('/',after)).text(),/Signed out of Métis/);
  assert.equal(new URL((await fetchUi('/auth/login',after)).headers.get('location')).searchParams.get('prompt'),'login');

  const provider = await mf.getWorker('provider');
  const policy = await provider.fetch('https://policy.internal/custos/delegation',{method:'POST',
    body:JSON.stringify({issuer,subject:'person',client_id:mcpClient,resource,scopes:[scope]})});
  assert.deepEqual(await policy.json(),{allowed:true});
});
