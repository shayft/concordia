import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openStore } from '@concordia/store';
import type { DatabaseSync } from 'node:sqlite';
import { buildDraft, extractJson } from '../src/autoplan.ts';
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
    expect(await json(ui.get('/api/autoplan/resources'))).toEqual([
      { connection: 'gw', name: '回环网关', kind: 'chat-completions', type: 'api', models: [{ id: 'gw-model', modelId: 'local-test', name: '测试模型' }] },
    ]);
    const request = await json(ui.post('/api/autoplan', { goal: '为社区咖啡馆写开业营销方案', connectionId: 'gw' }));
    const status = await vi.waitFor(async () => {
      const current = await json(ui.get('/api/autoplan/' + request.id));
      expect(current.request.status, JSON.stringify(current.request)).toBe('proposed');
      return current;
    });
    expect(status.draft.team.map((m: { name: string }) => m.name)).toEqual(['调研员', '撰稿人']);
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
