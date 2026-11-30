import test from 'node:test';
import assert from 'node:assert/strict';
import site from '../integrations/chatgpt-sites/worker.mjs';

test('Site relay forwards MCP only for the verified owner and uses its dedicated secret',async t=>{
  const env={METIS_CHATGPT_OWNER_EMAIL:'owner@example.com',METIS_CHATGPT_TOKEN:'test-service-credential'};
  const forwarded=t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'https://metis-control-plane.gr4gwzrfq2.workers.dev/v1/chatgpt/mcp');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers.authorization,'Bearer '+env.METIS_CHATGPT_TOKEN);
    assert.deepEqual(Object.keys(options.headers).sort(),['authorization','content-type']);
    return Response.json({jsonrpc:'2.0',id:1,result:{tools:[]}});
  });
  const request=(method,headers={},params)=>site.fetch(new Request('https://test.chatgpt.site/mcp',{
    method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
  }),env);
  assert.deepEqual((await (await request('server/discover')).json()).result.supportedVersions,['2026-07-28']);
  assert.equal(forwarded.mock.callCount(),0);
  assert.deepEqual((await (await request('tools/list')).json()).result.tools,[]);
  const params={name:'get_status'};
  const headers={'oai-authenticated-user-id':'sites-id','oai-authenticated-user-email':'OWNER@example.com'};
  assert.equal((await (await request('tools/call',{},params)).json()).result.isError,true);
  assert.equal((await (await request('tools/call',{...headers,'oai-authenticated-user-email':'other@example.com'},params)).json()).result.isError,true);
  assert.equal(forwarded.mock.callCount(),1);
  await request('tools/call',{...headers,authorization:'Bearer untrusted'},params);
  assert.equal(forwarded.mock.callCount(),2);
  assert.deepEqual(JSON.parse(forwarded.mock.calls[1].arguments[1].body).params,params);
});
