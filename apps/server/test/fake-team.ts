import { once } from 'node:events';
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';

type Client = { post(path: string, body: unknown): Promise<Response> };

/**
 * A loopback Chat Completions gateway standing in for a model. Each request is answered with
 * JSON actions that publish every slot the task produces and then submit the result.
 */
export async function fakeGateway(options: { plan?: string; failTasks?: number } = {}) {
  const requests: string[] = [];
  /** The Authorization header of every request, so a test can tell which key a server sent. */
  const authorizations: (string | undefined)[] = [];
  let failures = options.failTasks ?? 0;
  const server = createServer(async (req, res) => {
    authorizations.push(req.headers.authorization);
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    const body = await text(req);
    requests.push(body);
    let produces: string[] = [];
    let planning = false;
    for (const message of (JSON.parse(body) as { messages: { content: unknown }[] }).messages) {
      if (typeof message.content !== 'string') continue;
      try {
        const prompt = JSON.parse(message.content) as { produces?: unknown; outputSchema?: unknown };
        if (Array.isArray(prompt.produces)) produces = prompt.produces.map(String);
        if (prompt.outputSchema) planning = true;
      } catch { /* Instructions and tool results are not task prompts. */ }
    }
    if (planning) {
      const chunk = { choices: [{ index: 0, delta: { content: options.plan ?? '{}' }, finish_reason: 'stop' }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
      return;
    }
    if (failures > 0) {
      failures--;
      res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"message":"rejected"}}');
      return;
    }
    const actions = [
      ...produces.map(slotId => ({ type: 'publish_artifact', slotId, content: '交付 · ' + slotId })),
      { type: 'submit_result', summary: '已完成' },
    ];
    const chunk = { choices: [{ index: 0, delta: { content: JSON.stringify({ actions }) }, finish_reason: 'stop' }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试端口未绑定');
  return {
    baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
    requests,
    authorizations,
    /** Reject the next `count` task requests with HTTP 400. Planning requests are never rejected. */
    failNext(count: number) { failures = count; },
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

/** Register one loopback connection, a JSON-action model and the given members in the catalog. */
export async function seedTeam(client: Client, baseUrl: string, members: string[], connection = 'gw') {
  const post = async (path: string, body: unknown) => {
    const response = await client.post(path, body);
    if (!response.ok) throw new Error(path + ' HTTP ' + response.status);
  };
  await post('/api/connections', { id: connection, name: '回环网关', kind: 'chat-completions', baseUrl, maxConcurrent: 4 });
  await post('/api/models', { id: connection + '-model', connectionId: connection, name: '测试模型', modelId: 'local-test', toolMode: 'json' });
  for (const id of members)
    await post('/api/members', { id, name: id, role: '测试岗位', connectionId: connection, modelId: connection + '-model' });
}

type Http = { get(path: string): Promise<Response>; post(path: string, body: unknown): Promise<Response> };

/**
 * A complete, accepted two-step delivery through the real dispatch path: a writer drafts,
 * a reviewer turns the draft into the `integration` slot, both results and the plan are accepted.
 */
export async function acceptedDelivery(client: Http, baseUrl: string) {
  const ok = async (response: Promise<Response>, label: string) => {
    const reply = await response;
    if (!reply.ok) throw new Error(label + ' HTTP ' + reply.status + ' ' + await reply.text());
    return reply.json();
  };
  type Board = {
    revision: number;
    tasks: { id: string; status: string; reviewExecutionId?: string }[];
    acceptanceCandidate: unknown;
  };
  const board = () => ok(client.get('/api/board'), 'board') as Promise<Board>;
  await seedTeam(client, baseUrl, ['writer', 'reviewer']);
  const spec = {
    id: 'delivery', title: '交付', goal: '完成一次交付', acceptance: ['交付物可读'],
    agents: [{ id: 'writer', name: '撰写', connection: 'gw' }, { id: 'reviewer', name: '审查', connection: 'gw' }],
    slots: [{ id: 'draft', title: '草稿' }, { id: 'integration', title: '联调结果' }],
    tasks: [
      { id: 'write', title: '撰写草稿', owner: 'writer', produces: ['draft'] },
      { id: 'review', title: '审查联调', owner: 'reviewer', consumes: [{ slotId: 'draft' }], produces: ['integration'] },
    ],
    requiredSlots: ['integration'],
  };
  await ok(client.post('/api/spec/apply', { spec, expectedRevision: (await board()).revision, approved: true }), 'apply');
  await ok(client.post('/api/dispatch', { approved: true, maxCalls: 4 }), 'dispatch');
  const deadline = Date.now() + 10_000;
  for (;;) {
    const state = await board();
    for (const task of state.tasks.filter(t => t.status === 'review'))
      await ok(client.post('/api/tasks/' + task.id + '/control', { action: 'accept', expectedExecutionId: task.reviewExecutionId }), 'accept ' + task.id);
    const after = await board();
    if (after.tasks.every(t => t.status === 'done') && after.acceptanceCandidate)
      return ok(client.post('/api/accept', { expected: after.acceptanceCandidate }), 'accept plan') as Promise<{ snapshot: unknown }>;
    if (Date.now() > deadline) throw new Error('交付未在时限内完成：' + JSON.stringify(state.tasks));
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
