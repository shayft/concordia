import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { startLocalServer } from '../src/local-server.ts';
import { browserSession, serverSession } from './browser-session.ts';
import { fakeGateway, seedTeam } from './fake-team.ts';

const plan = {
  title: '密钥隔离', summary: '一步写完', acceptance: ['有一份文档'],
  team: [{ id: 'writer', name: '撰稿人', duty: '撰写文档', systemPrompt: '你负责撰写文档。', connection: 'gw', lead: true }],
  deliverables: [{ id: 'doc', title: '文档' }],
  tasks: [{ id: 'write', title: '撰写', description: '写一份文档', owner: 'writer', produces: ['doc'] }],
};
type Client = Awaited<ReturnType<typeof browserSession>>;

it('同一进程里的两个服务各自解密网页填写的 API Key，关闭其中一个不影响另一个', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'concordia-secrets-'));
  const web = join(root, 'web');
  await mkdir(join(web, 'assets'), { recursive: true });
  await writeFile(join(web, 'index.html'), '<title>Concordia</title>');
  const gateway = await fakeGateway({ plan: JSON.stringify(plan) });
  let local: Awaited<ReturnType<typeof startLocalServer>> | undefined;
  let remote: Awaited<ReturnType<typeof startLocalServer>> | undefined;

  async function setKey(client: Client, value: string) {
    await seedTeam(client, gateway.baseUrl, []);
    expect((await client.post('/api/connections/gw/secret', { value }, 'PUT')).status).toBe(204);
  }
  /** The keys a call sent to the gateway. */
  async function sent(call: () => Promise<unknown>) {
    const before = gateway.authorizations.length;
    await call();
    return gateway.authorizations.slice(before);
  }
  async function generatePlan(client: Client) {
    const response = await client.post('/api/autoplan', { goal: '写一份文档', connectionId: 'gw' });
    expect(response.status, await response.clone().text()).toBe(200);
    const { id } = await response.json() as { id: string };
    await vi.waitFor(async () => {
      const { request } = await (await client.get('/api/autoplan/' + id)).json() as { request: { status: string } };
      expect(request.status, JSON.stringify(request)).toBe('proposed');
    }, { timeout: 5_000 });
    return id;
  }
  async function testConnection(client: Client) {
    const response = await client.post('/api/connections/gw/test', { approved: true, modelId: 'gw-model' });
    expect(response.status, await response.clone().text()).toBe(200);
  }

  try {
    local = await startLocalServer(web, join(root, 'local'));
    const a = await browserSession(new URL(local.launchUrl));
    await setKey(a, 'sk-local-instance-0001');
    // A second server in the same process, as tests and smoke scripts start one, with its own
    // master key and a connection of the same name.
    remote = await startLocalServer(web, join(root, 'remote'), { password: 'remote password', host: '127.0.0.1', port: 0 });
    const b = await serverSession(remote.url, 'remote password');
    await setKey(b, 'sk-remote-instance-0002');

    expect(await sent(() => generatePlan(a))).toEqual(['Bearer sk-local-instance-0001']);
    expect(await sent(() => generatePlan(b))).toEqual(['Bearer sk-remote-instance-0002']);
    expect(await sent(() => testConnection(a))).toEqual(['Bearer sk-local-instance-0001']);
    expect(await sent(() => testConnection(b))).toEqual(['Bearer sk-remote-instance-0002']);

    await remote.close();
    remote = undefined;
    const id = await generatePlan(a);
    const readiness = await a.post('/api/autoplan/' + id + '/readiness', { connections: ['gw'] });
    expect(await readiness.json()).toEqual([{ connection: 'gw', name: '回环网关', ok: true, message: '就绪' }]);
    expect(await sent(() => testConnection(a))).toEqual(['Bearer sk-local-instance-0001']);
  } finally {
    await remote?.close();
    await local?.close();
    await gateway.close();
    await rm(root, { recursive: true, force: true });
  }
});
