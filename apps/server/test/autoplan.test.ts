import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStore } from '@concordia/store';
import type { DatabaseSync } from 'node:sqlite';
import { buildDraft, connectionReadiness, editedDraft, extractJson, plannerResources } from '../src/autoplan.ts';
import { startLocalServer } from '../src/local-server.ts';
import { browserSession } from './browser-session.ts';
import { fakeGateway, seedTeam } from './fake-team.ts';

const plan = {
  title: '开业营销方案',
  summary: '先调研，再写方案，最后排日历',
  acceptance: ['包含目标客群', '包含三周内容日历'],
  team: [
    { id: 'Researcher', name: '调研员', duty: '分析客群', systemPrompt: '你负责调研客群并给出结论。', connection: 'gw', model: 'local-test' },
    { id: 'writer', name: '撰稿人', duty: '撰写方案', systemPrompt: '你负责把调研变成方案。', connection: 'gw', lead: true },
  ],
  deliverables: [{ id: 'insights', title: '客群洞察' }, { id: 'Plan_Doc', title: '营销方案' }],
  tasks: [
    { id: 'research', title: '客群调研', description: '调研周边客群', owner: 'researcher', produces: ['insights'] },
    { id: 'write', title: '撰写方案', description: '根据洞察写方案', owner: 'writer', consumes: ['insights'], produces: ['plan-doc'] },
  ],
};

describe('一句话生成方案', () => {
  let root: string, db: DatabaseSync;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'concordia-autoplan-'));
    db = openStore(join(root, 'catalog.sqlite'));
    db.prepare('INSERT INTO connections(id,document) VALUES(?,?)').run('gw', JSON.stringify({
      id: 'gw', name: '网关', kind: 'chat-completions', baseUrl: 'https://gw.invalid/v1', enabled: true, maxConcurrent: 2,
    }));
    db.prepare('INSERT INTO catalog_models(id,document) VALUES(?,?)').run('gw-model', JSON.stringify({
      id: 'gw-model', name: '测试模型', connectionId: 'gw', modelId: 'local-test', enabled: true, toolMode: 'json',
    }));
  });
  afterEach(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  it('容忍代码块包装，规范化标识，按连接补模型并生成可校验的计划', () => {
    expect(extractJson('好的：\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
    const draft = buildDraft(db, '写开业方案', { connection: 'gw', model: 'gw-model' }, '```json\n' + JSON.stringify(plan) + '\n```');
    const prefix = draft.spec.id.slice('auto-'.length);
    expect(draft.team.map(m => m.id)).toEqual([prefix + '-researcher', prefix + '-writer']);
    expect(draft.team.every(m => m.modelId === 'gw-model' && m.connectionId === 'gw')).toBe(true);
    expect(draft.spec.agents.find(a => a.id === prefix + '-writer')?.role).toBe('lead');
    expect(draft.spec.tasks[1]).toMatchObject({ owner: prefix + '-writer', consumes: [{ slotId: 'insights' }], produces: ['plan-doc'] });
    expect(draft.spec.requiredSlots).toEqual(['plan-doc']);
    expect(draft.spec.goal).toBe('写开业方案');
  });

  it('依赖成环或引用不存在的连接时给出可读的原因', () => {
    const cyclic = { ...plan, tasks: [
      { ...plan.tasks[0], consumes: ['plan-doc'] },
      plan.tasks[1],
    ] };
    expect(() => buildDraft(db, '目标', { connection: 'gw', model: null }, JSON.stringify(cyclic))).toThrow('任务依赖存在环');
    const unknown = { ...plan, team: [{ ...plan.team[0], connection: 'nowhere' }, plan.team[1]] };
    expect(() => buildDraft(db, '目标', { connection: 'gw', model: null }, JSON.stringify(unknown))).toThrow('不存在或已停用的连接');
  });
});

it('输入目标后生成方案，点一次开始执行即自动派发、自动验收全部任务', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'concordia-autopilot-'));
  const web = join(root, 'web');
  await mkdir(join(web, 'assets'), { recursive: true });
  await writeFile(join(web, 'index.html'), '<title>Concordia</title>');
  const gateway = await fakeGateway({ plan: JSON.stringify(plan) });
  let server: Awaited<ReturnType<typeof startLocalServer>> | undefined;
  try {
    server = await startLocalServer(web, join(root, 'data'));
    const ui = await browserSession(new URL(server.launchUrl));
    await seedTeam(ui, gateway.baseUrl, []);
    const json = async (response: Promise<Response>) => {
      const reply = await response;
      expect(reply.status, await reply.clone().text()).toBe(200);
      return reply.json();
    };
    expect(await json(ui.get('/api/autoplan/resources'))).toEqual({
      resources: [{ connection: 'gw', name: '回环网关', kind: 'chat-completions', type: 'api', models: [{ id: 'gw-model', modelId: 'local-test', name: '测试模型' }] }],
      excluded: [],
    });
    const request = await json(ui.post('/api/autoplan', { goal: '为社区咖啡馆写开业营销方案', connectionId: 'gw' }));
    const status = await vi.waitFor(async () => {
      const current = await json(ui.get('/api/autoplan/' + request.id));
      expect(current.request.status, JSON.stringify(current.request)).toBe('proposed');
      return current;
    });
    expect(status.draft.team.map((m: { name: string }) => m.name)).toEqual(['调研员', '撰稿人']);
    // The 计划与审批 page hides these: they carry their own team and cannot be loaded there.
    expect(await json(ui.get('/api/workspaces/default/plan-requests'))).toMatchObject([{ id: request.id, kind: 'autoplan', memberIds: [] }]);
    // Nothing reaches the board or the catalog before the user starts the plan.
    expect((await json(ui.get('/api/board'))).spec).toBeNull();
    expect(await json(ui.get('/api/members'))).toEqual([]);

    const started = await json(ui.post('/api/autoplan/' + request.id + '/start', {}));
    expect(started.planId).toBe(status.draft.spec.id);
    const board = await vi.waitFor(async () => {
      const current = await json(ui.get('/api/board'));
      expect(current.tasks.map((t: { status: string }) => t.status)).toEqual(['done', 'done']);
      return current;
    }, { timeout: 15_000 });
    expect(board.versions.map((v: { slotId: string }) => v.slotId).sort()).toEqual(['insights', 'plan-doc']);
    await vi.waitFor(async () => expect(await json(ui.get('/api/autopilot'))).toBeNull());
    expect((await json(ui.get('/api/members'))).map((m: { name: string }) => m.name)).toEqual(['调研员', '撰稿人']);
    const audit = await json(ui.get('/api/governance'));
    const purposes = audit.items.filter((i: { action: string }) => i.action === 'approval.granted')
      .map((i: { details: { purpose: string } }) => i.details.purpose);
    expect(purposes).toEqual(['autopilot', 'autoplan']);
    expect((await ui.post('/api/autoplan/' + request.id + '/start', {})).status).toBe(409);
    // One planning call plus one call per task.
    expect(gateway.requests).toHaveLength(3);
  } finally {
    await server?.close();
    await gateway.close();
    await rm(root, { recursive: true, force: true });
  }
});

describe('开始前修改方案与就绪检查', () => {
  let root: string, db: DatabaseSync;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'concordia-autoplan-edit-'));
    db = openStore(join(root, 'catalog.sqlite'));
    const insert = (table: string, document: { id: string } & Record<string, unknown>) =>
      db.prepare('INSERT INTO ' + table + '(id,document) VALUES(?,?)').run(document.id, JSON.stringify(document));
    insert('connections', { id: 'gw', name: '网关', kind: 'chat-completions', baseUrl: 'https://gw.invalid/v1', enabled: true, maxConcurrent: 2, credentialRef: 'secret:gw' });
    insert('connections', { id: 'other', name: '另一网关', kind: 'anthropic', baseUrl: 'https://other.invalid/v1', enabled: true, maxConcurrent: 1 });
    insert('connections', { id: 'cc', name: 'Claude Code', kind: 'claude', enabled: true, maxConcurrent: 1 });
    insert('catalog_models', { id: 'gw-model', name: '测试模型', connectionId: 'gw', modelId: 'local-test', enabled: true, toolMode: 'json' });
    insert('catalog_models', { id: 'other-model', name: '另一模型', connectionId: 'other', modelId: 'other-1', enabled: true, toolMode: 'native' });
  });
  afterEach(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  it('只把配置完整的连接交给规划，并说明其余连接缺什么', () => {
    expect(plannerResources(db, id => id === 'gw')).toEqual({
      resources: [{ connection: 'gw', name: '网关', kind: 'chat-completions', type: 'api', models: [{ id: 'gw-model', modelId: 'local-test', name: '测试模型' }] }],
      excluded: [
        { connection: 'cc', name: 'Claude Code', reason: '需要在连接设置里勾选「已在 Claude Code 的 /status 核对没有受管设置」' },
        { connection: 'other', name: '另一网关', reason: '还没有填写 API Key' },
      ],
    });
    expect(plannerResources(db, () => false).excluded.map(e => e.connection)).toContain('gw');
  });

  it('接受换模型、删任务和调整上限，拒绝越出这份方案的修改', () => {
    const stored = buildDraft(db, '写开业方案', { connection: 'gw', model: 'gw-model' }, JSON.stringify({ ...plan, team: plan.team.map(m => ({ ...m, model: 'gw-model' })) }));
    const writer = stored.team[1];
    const team = stored.team.map(m => (m.id === writer.id ? { ...m, connectionId: 'other', modelId: 'other-model' } : m));
    const spec = { ...stored.spec, maxCalls: 5, agents: stored.spec.agents.map(a => (a.id === writer.id ? { ...a, connection: 'other' } : a)) };
    const accepted = editedDraft(db, stored, { team, spec });
    expect(accepted.team[1]).toMatchObject({ connectionId: 'other', modelId: 'other-model', generatedFor: stored.spec.id });
    expect(accepted.spec.maxCalls).toBe(5);
    expect(() => editedDraft(db, stored, { team: team.map(m => ({ ...m, modelId: 'gw-model' })), spec }))
      .toThrow('需要选择该连接下的一个模型');
    expect(() => editedDraft(db, stored, { team: [...team, { ...writer, id: 'someone-else' }], spec }))
      .toThrow('成员不属于这份方案');
    expect(() => editedDraft(db, stored, { team, spec: { ...spec, id: 'auto-other' } })).toThrow('方案编号不一致');
    expect(() => editedDraft(db, stored, { team, spec: { ...spec, agents: stored.spec.agents } })).toThrow('团队与任务负责人不一致');
  });

  it('开始前检查读出缺失的 Key 和未确认的 Claude Code', async () => {
    const checks = await connectionReadiness(db, ['gw', 'cc', 'gone'], () => false, async () => { throw new Error('不应读取密钥'); });
    expect(checks).toEqual([
      { connection: 'gw', name: '网关', ok: false, message: '还没有填写 API Key' },
      { connection: 'cc', name: 'Claude Code', ok: false, message: '需要在连接设置里勾选「已在 Claude Code 的 /status 核对没有受管设置」' },
      { connection: 'gone', name: 'gone', ok: false, message: '连接已被删除' },
    ]);
  });
});

it('自动执行失败后横幅可重试并继续；历史需求可重新打开；删除连接会带走 AI 成员', { timeout: 40_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'concordia-autopilot-continue-'));
  const web = join(root, 'web');
  await mkdir(join(web, 'assets'), { recursive: true });
  await writeFile(join(web, 'index.html'), '<title>Concordia</title>');
  const gateway = await fakeGateway({ plan: JSON.stringify(plan) });
  let server: Awaited<ReturnType<typeof startLocalServer>> | undefined;
  try {
    server = await startLocalServer(web, join(root, 'data'));
    const ui = await browserSession(new URL(server.launchUrl));
    await seedTeam(ui, gateway.baseUrl, []);
    const json = async (response: Promise<Response>) => {
      const reply = await response;
      expect(reply.status, await reply.clone().text()).toBe(200);
      return reply.json();
    };
    const plan1 = async () => {
      const request = await json(ui.post('/api/autoplan', { goal: '写开业方案', connectionId: 'gw' }));
      await vi.waitFor(async () => expect((await json(ui.get('/api/autoplan/' + request.id))).request.status).toBe('proposed'));
      return request.id as string;
    };
    const board = () => json(ui.get('/api/board'));

    // First request: the gateway rejects the first task, so autopilot stops with one task needing attention.
    const first = await plan1();
    gateway.failNext(1);
    await json(ui.post('/api/autoplan/' + first + '/start', {}));
    const stopped = await vi.waitFor(async () => {
      const current = await board();
      expect(current.tasks[0].status).toBe('failed');
      expect(await json(ui.get('/api/autopilot'))).toBeNull();
      return current;
    }, { timeout: 15_000 });
    expect(stopped.tasks[0].reason).toBe('fatal');
    expect(stopped.tasks[1].status).toBe('waiting');
    await json(ui.post('/api/autopilot/continue', {}));
    const finished = await vi.waitFor(async () => {
      const current = await board();
      expect(current.tasks.map((t: { status: string }) => t.status)).toEqual(['done', 'done']);
      return current;
    }, { timeout: 15_000 });
    const firstPlan = finished.spec.id;

    // A second request archives the first; it can be brought back with its results.
    const second = await plan1();
    await json(ui.post('/api/autoplan/' + second + '/start', {}));
    await vi.waitFor(async () => expect((await board()).tasks.map((t: { status: string }) => t.status)).toEqual(['done', 'done']), { timeout: 15_000 });
    await vi.waitFor(async () => expect(await json(ui.get('/api/autopilot'))).toBeNull());
    expect((await board()).spec.id).not.toBe(firstPlan);
    await json(ui.post('/api/plans/' + firstPlan + '/activate', {}));
    const reopened = await board();
    expect(reopened.spec.id).toBe(firstPlan);
    expect(reopened.versions.length).toBeGreaterThan(0);

    // Generated members are listed apart and leave with their connection; hand-made ones block it.
    const members = await json(ui.get('/api/members'));
    expect(members).toHaveLength(4);
    expect(members.every((m: { generatedFor?: string }) => m.generatedFor?.startsWith('auto-'))).toBe(true);
    expect((await ui.post('/api/members', { id: 'mine', name: '我的岗位', role: '审稿', connectionId: 'gw', modelId: 'gw-model' })).status).toBe(201);
    const blocked = await ui.post('/api/connections/gw', {}, 'DELETE');
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).error).toBe('还有岗位在使用这个连接：我的岗位。请先删除这些岗位或改绑到其他连接。');
    expect((await ui.post('/api/members/mine', {}, 'DELETE')).status).toBe(204);
    expect((await ui.post('/api/connections/gw', {}, 'DELETE')).status).toBe(204);
    expect(await json(ui.get('/api/members'))).toEqual([]);
  } finally {
    await server?.close();
    await gateway.close();
    await rm(root, { recursive: true, force: true });
  }
});
