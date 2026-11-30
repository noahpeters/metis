const upstream = 'https://metis-control-plane.gr4gwzrfq2.workers.dev/v1/chatgpt/mcp';
const maxRequestBytes = 40_000;
const identityHeader = 'oai-authenticated-user-id';
const emailHeader = 'oai-authenticated-user-email';

function reply(id, result) {
  return Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'cache-control': 'no-store' } });
}

function unavailable(id, text) {
  return reply(id, { isError: true, content: [{ type: 'text', text }] });
}

async function readMessage(request) {
  const reader = request.body?.getReader();
  if (!reader) throw Error('A JSON body is required.');
  let size = 0;
  let body = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return JSON.parse(body + decoder.decode());
    size += value.byteLength;
    if (size > maxRequestBytes) {
      await reader.cancel();
      throw Error('Request too large.');
    }
    body += decoder.decode(value, { stream: true });
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method === 'GET' && pathname === '/') {
      return new Response('Métis\n\nUse the private Métis plugin in ChatGPT to work with your tasks and repositories.\n', {
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
    if (request.method !== 'POST' || pathname !== '/mcp') return new Response('Not found', { status: 404 });

    let message;
    try { message = await readMessage(request); }
    catch { return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid or oversized JSON request.' } }); }
    if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request.' } });
    }

    const { id, method } = message;
    if (id === undefined) return new Response(null, { status: 202 });
    if (method === 'server/discover') return reply(id, { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } });
    if (method !== 'tools/list' && method !== 'tools/call') {
      return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method.' } });
    }

    if (method === 'tools/call') {
      // Sites supplies these headers after verifying the private Site user.
      const owner = env.METIS_CHATGPT_OWNER_EMAIL?.trim().toLowerCase();
      if (!owner || !request.headers.get(identityHeader) || request.headers.get(emailHeader)?.trim().toLowerCase() !== owner) {
        return unavailable(id, 'Only the configured Métis operator can run these tools.');
      }
    }
    if (!env.METIS_CHATGPT_TOKEN) return unavailable(id, 'The private Métis connection is not configured.');

    try {
      const response = await fetch(upstream, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.METIS_CHATGPT_TOKEN },
        body: JSON.stringify(message),
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) return unavailable(id, 'The private Métis connection is unavailable.');
      return new Response(response.body, {
        status: response.status,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      });
    } catch {
      return unavailable(id, 'The private Métis connection is unavailable.');
    }
  },
};
