import { nativeTasksForIdentity } from './native-tasks.mjs';
import { repositoryAdministration } from './repository-admin.mjs';
import { bindingPattern } from './repository-registration.mjs';
import { emailAllowed } from './ui/auth.mjs';

export const chatgptMcpPath = '/v1/chatgpt/mcp';
const metisOrigin = 'https://metis.from-trees.com';
const protocolVersion = '2026-07-28';
const maxRequestBytes = 40_000;
const encoder = new TextEncoder();
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const uuid = { type: 'string', pattern: '^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' };
const text = maxLength => ({ type: 'string', minLength: 1, maxLength });
const integer = (minimum, maximum = Number.MAX_SAFE_INTEGER) => ({ type: 'integer', minimum, maximum });
const choice = (...values) => ({ type: 'string', enum: values });
const strings = { type: 'array', maxItems: 20, items: text(128) };
const binding = { type: 'string', pattern: bindingPattern.source };
const task = { task_id: uuid };
const edit = { ...task, version: integer(1) };
const fields = { title: text(200), instructions: text(10_000), data: { type: 'object', description: 'Task data, including an optional repositoryBinding selected from list_task_repositories.' } };
const attempt = { ...edit, request_id: uuid };
const publication = { ...attempt, attempt_id: uuid };
const repository = { repository: text(201), credentialBinding: text(80), ref: text(200) };
const registrations = { ...repository, binding, executionTimeoutMs: integer(1_000, 600_000), requiredChecks: strings, requiredDeploymentWorkflows: strings, version: integer(0) };

const tools = new Map();
function define(name, description, properties, required, run, annotations = {}) {
  tools.set(name, {
    descriptor: {
      name, description,
      inputSchema: { type: 'object', properties, required, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, ...annotations },
    },
    run,
  });
}

const write = { readOnlyHint: false };
const externalWrite = { ...write, destructiveHint: true, openWorldHint: true };
const tasks = '/api/tasks';
const taskPath = id => tasks + '/' + id;
const taskUrl = id => metisOrigin + '/tasks/' + id;
const taskRead = (ctx, id) => nativeTasksForIdentity(ctx.email, 'GET', id ? taskPath(id) : tasks, null, ctx.env);

function summarizeTask(row) {
  return {
    id: row.id, title: row.title, phase: row.phase, state: row.state, version: row.version,
    repositoryBinding: row.data.repositoryBinding ?? null, url: taskUrl(row.id),
  };
}

function summarizeAttempt(row) {
  const publication = row.result?.repository?.publication;
  const observation = publication?.observation;
  return {
    id: row.id, state: row.state, queuedAt: row.queued_at, startedAt: row.execution_started_at,
    threadId: row.thread_id, url: metisOrigin + row.url, error: row.error,
    publication: publication && {
      state: publication.state, reason: publication.reason, retryable: publication.retryable,
      reviewUrl: publication.receipt?.review?.url, reviewState: observation?.review?.state,
      checksState: observation?.checks?.state, deploymentState: observation?.deployment?.state,
      jobState: row.publication_job_state,
    },
  };
}

async function mapResponse(response, transform) {
  const body = await response.json();
  return response.ok ? Response.json(transform(body), { status: response.status }) : Response.json(body, { status: response.status });
}

async function changeTask(ctx, { task_id, ...fields }, action) {
  return mapResponse(await nativeTasksForIdentity(ctx.email, 'POST', taskPath(task_id) + '/' + action, fields, ctx.env), body => ({
    ...body, url: taskUrl(task_id),
    ...(body.attempt_id && { attemptUrl: taskUrl(task_id) + '/attempts/' + body.attempt_id }),
  }));
}

define('get_status', 'Check whether the Métis operator API is available.', {}, [],
  () => Response.json({ service: 'metis', status: 'operational' }));
define('list_tasks', 'List recent Métis tasks with IDs, status, versions and links. Optionally filter by repository binding or use "-" for standalone work.',
  { repository_binding: { type: 'string', pattern: '^(?:-|[a-z][a-z0-9_-]{0,63})$' }, limit: integer(1, 100) }, [],
  async (ctx, args) => mapResponse(await nativeTasksForIdentity(ctx.email, 'GET', tasks, null, ctx.env, args.repository_binding ?? null),
    ({ tasks, limit, bindings }) => ({ tasks: tasks.slice(0, args.limit ?? 25).map(summarizeTask), bindings, searchLimit: limit, hasMore: tasks.length > (args.limit ?? 25) })));
define('get_task', 'Read a task’s instructions, data, dependencies and attempt summaries. Fetch this before changing an existing task.', task, ['task_id'],
  async (ctx, { task_id }) => mapResponse(await taskRead(ctx, task_id), ({ task, dependencies, attempts }) => ({
    task: { ...summarizeTask(task), instructions: task.instructions, data: task.data }, dependencies,
    attempts: attempts.slice(0, 30).map(summarizeAttempt), attemptCount: attempts.length,
  })));
define('get_execution_attempt', 'Read one attempt’s latest progress, blockers, state history and review status.',
  { ...task, attempt_id: uuid }, ['task_id', 'attempt_id'], async (ctx, args) => {
    const response = await taskRead(ctx, args.task_id);
    if (!response.ok) return response;
    const { attempts, events } = await response.json();
    const row = attempts.find(item => item.id === args.attempt_id);
    if (!row) return fail('Execution attempt not found for this task.', 404);
    const progress = row.result?.executionProgress ?? row.observed_progress?.executionProgress;
    return Response.json({
      ...summarizeAttempt(row), containerStopped: row.result?.containerStopped,
      blockers: row.result?.blockers, observedAt: row.observed_progress?.updated_at,
      progress: progress && { elapsedMs: progress.elapsedMs, lastEvent: progress.lastEvent, commandCount: progress.commands?.length },
      events: events.filter(event => event.task_id === row.id).slice(-50).map(event => ({ state: event.state, at: event.created_at })),
    });
  });
define('get_operations_board', 'Read the current Operations board, including Ready, in progress, needs attention and completed lanes.',
  { limit_per_lane: integer(1, 50) }, [], async (ctx, args) => mapResponse(
    await nativeTasksForIdentity(ctx.email, 'GET', '/api/tasks/board', null, ctx.env), ({ cards }) => {
      const lanes = { ready: [], in_progress: [], attention: [], completed: [] };
      const counts = { ready: 0, in_progress: 0, attention: 0, completed: 0 };
      for (const { lane, ...card } of cards) {
        if (++counts[lane] <= (args.limit_per_lane ?? 20)) lanes[lane].push({ ...card, url: taskUrl(card.id) });
      }
      return { lanes, counts, link: metisOrigin };
    }));
define('list_task_repositories', 'List configured repository bindings that can be selected when creating or editing tasks.', {}, [],
  ctx => repositoryAdministration(ctx.email, 'GET', null, ctx.env, true));
define('list_repository_registrations', 'List repository configuration, credential aliases and the current operator’s administration access.', {}, [],
  ctx => repositoryAdministration(ctx.email, 'GET', null, ctx.env));
define('discover_repository_tracking', 'Look up available checks and deployment workflows for an eligible GitHub repository and branch. Requires repository administrator access.',
  repository, Object.keys(repository), (ctx, args) => repositoryAdministration(ctx.email, 'POST', args, ctx.env, false, true),
  { openWorldHint: true });
define('save_repository_registration', 'Register a repository or update its tracking settings. Requires repository administrator access. Use version 0 for new registrations and the observed version for updates.',
  registrations, ['binding', 'repository', 'credentialBinding', 'ref', 'executionTimeoutMs', 'version'],
  (ctx, args) => repositoryAdministration(ctx.email, 'POST', args, ctx.env), externalWrite);
define('create_task', 'Create a Draft or Ready task. Choose Ready only when explicitly requested and the brief is complete. This action never starts execution. Generate a unique request_id once and reuse it on retry.',
  { ...fields, initial_state: choice('draft', 'ready'), request_id: uuid }, ['title', 'instructions', 'initial_state', 'request_id'],
  async (ctx, { request_id, initial_state, data = {}, ...fields }) => mapResponse(
    await nativeTasksForIdentity(ctx.email, 'POST', tasks, { id: request_id, data, ...fields }, ctx.env, null, { initialPhase: initial_state, includeCreationState: true }),
    body => ({ ...body, url: taskUrl(body.id) })), { ...write, idempotentHint: true });
define('edit_task_draft', 'Replace a draft’s title, instructions and data at its observed version. Preserve existing data fields unless asked to change them.',
  { ...edit, ...fields }, ['task_id', 'version', 'title', 'instructions', 'data'], (ctx, args) => changeTask(ctx, args, 'edit'),
  { ...write, destructiveHint: true });
define('set_task_dependencies', 'Replace the full dependency list for a draft at its observed version. An empty list clears it.',
  { ...edit, dependencies: { type: 'array', maxItems: 40, items: uuid } }, ['task_id', 'version', 'dependencies'],
  (ctx, args) => changeTask(ctx, args, 'dependencies'), { ...write, destructiveHint: true });
define('mark_task_ready', 'Mark a draft Ready at its observed version. This freezes the brief and dependencies and does not start execution.',
  edit, ['task_id', 'version'], (ctx, args) => changeTask(ctx, args, 'ready'), { ...write, destructiveHint: true });
define('cancel_unexecuted_task', 'Cancel a task before its first execution at its observed version. Use only when explicitly requested.',
  edit, ['task_id', 'version'], (ctx, args) => changeTask(ctx, args, 'cancel'), { ...write, destructiveHint: true });
define('start_task_execution', 'Start a Ready task or retry a failed or blocked attempt whose runner has stopped. Use only when explicitly requested. Repository work may submit a review. Generate a unique request_id once per attempt and reuse it on retry.',
  attempt, ['task_id', 'version', 'request_id'], (ctx, { request_id, ...args }) => changeTask(ctx, { ...args, attempt_id: request_id }, 'start'),
  { ...externalWrite, idempotentHint: true });
define('rework_submitted_change', 'Start a rework attempt against an updateable submitted review. Use only when explicitly requested. Generate a unique request_id and reuse it on retry.',
  { ...attempt, reason: choice('fix_issues', 'resolve_conflicts', 'refresh_base'), instructions: text(8_000) },
  ['task_id', 'version', 'request_id', 'reason', 'instructions'],
  (ctx, { request_id, ...args }) => changeTask(ctx, { ...args, attempt_id: request_id }, 'rework'),
  { ...externalWrite, idempotentHint: true });
define('retry_review_publication', 'Queue a retry for blocked review publication. Use only when explicitly requested. Generate a unique request_id and reuse it on retry.',
  publication, ['task_id', 'version', 'request_id', 'attempt_id'],
  (ctx, { request_id, ...args }) => changeTask(ctx, { ...args, publication_id: request_id }, 'publish'), externalWrite);
define('refresh_review_status', 'Queue a refresh of an already submitted review, its checks and deployment status. Generate a unique request_id and reuse it on retry.',
  publication, ['task_id', 'version', 'request_id', 'attempt_id'],
  (ctx, { request_id, ...args }) => changeTask(ctx, { ...args, publication_id: request_id }, 'observe'), { ...write, openWorldHint: true });

function matches(value, schema) {
  if (schema.type === 'object') return object(value);
  if (schema.type === 'integer') return Number.isSafeInteger(value) && value >= schema.minimum && value <= schema.maximum;
  if (schema.type === 'array') return Array.isArray(value) && value.length <= schema.maxItems && value.every(item => matches(item, schema.items));
  return typeof value === 'string' && value.length >= (schema.minLength ?? 0) && value.length <= (schema.maxLength ?? 256)
    && (!schema.enum || schema.enum.includes(value)) && (!schema.pattern || new RegExp(schema.pattern).test(value));
}

function validArgs(args, schema) {
  return object(args) && schema.required.every(name => Object.hasOwn(args, name))
    && Object.entries(args).every(([name, value]) => Object.hasOwn(schema.properties, name) && matches(value, schema.properties[name]));
}

function rpc(id, payload) {
  return Response.json({ jsonrpc: '2.0', id, ...payload }, { headers: { 'cache-control': 'no-store' } });
}
function fail(message, status) {
  return Response.json({ error: { message } }, { status, headers: { 'cache-control': 'no-store' } });
}

async function authorized(token, candidate) {
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(token ?? '') || !/^Bearer [A-Za-z0-9_-]{43,128}$/.test(candidate ?? '')) return false;
  const key = secret => crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const challenge = encoder.encode('metis-chatgpt-mcp');
  const proof = await crypto.subtle.sign('HMAC', await key(candidate.slice(7)), challenge);
  return crypto.subtle.verify('HMAC', await key(token), proof, challenge);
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

export async function chatgptMcp(request, env) {
  const email = env.METIS_CHATGPT_OPERATOR_EMAIL?.trim().toLowerCase();
  if (!emailAllowed(email) || !await authorized(env.METIS_CHATGPT_TOKEN, request.headers.get('authorization'))) {
    return fail('Unauthorized.', 401);
  }
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return fail('Expected application/json.', 415);

  let message;
  try { message = await readJson(request); }
  catch { return rpc(null, { error: { code: -32700, message: 'Invalid or oversized JSON request.' } }); }
  if (!object(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return rpc(null, { error: { code: -32600, message: 'Invalid JSON-RPC request.' } });
  }
  const { id, method, params } = message;
  if (id === undefined) return new Response(null, { status: 202 });
  if (method === 'server/discover') return rpc(id, { result: { supportedVersions: [protocolVersion], capabilities: { tools: {} } } });
  if (method === 'tools/list') return rpc(id, { result: { tools: Array.from(tools.values(), tool => tool.descriptor) } });
  if (method !== 'tools/call' || !tools.has(params?.name)) return rpc(id, { error: { code: -32601, message: 'Unknown method or tool.' } });

  const { descriptor, run } = tools.get(params.name);
  const args = params.arguments === undefined ? {} : params.arguments;
  if (!validArgs(args, descriptor.inputSchema)) return rpc(id, { error: { code: -32602, message: 'Arguments do not match the tool schema.' } });
  try {
    const response = await run({ env, email }, args);
    const data = await response.json();
    return rpc(id, { result: {
      ...(response.ok ? {} : { isError: true }),
      structuredContent: data,
      content: [{ type: 'text', text: JSON.stringify(data) }],
    } });
  } catch {
    return rpc(id, { result: { isError: true, content: [{ type: 'text', text: 'Métis could not complete the action.' }] } });
  }
}
