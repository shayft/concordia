import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Scheduler } from '@concordia/core/workflow';
import { memberSchema, type Connection, type Member } from '@concordia/protocol/connections';
import type { CredentialReader } from '@concordia/providers';
import { CliDiagnosticError, inspectCli } from '@concordia/runtimes';
import { workflowSpecSchema, type WorkflowSpec } from '@concordia/protocol/workflow';
import { getCatalog } from './connections.ts';
import { resumeSharedPool } from './budget-ledger.ts';
import type { SecretStore } from './secrets.ts';
import { configSnapshot, recordDecision, withApproval } from './governance.ts';
import type { Worker } from './worker.ts';

/** Ids the model writes. Normalised rather than rejected: models drift on casing and separators. */
const slug = z.string().trim().min(1).max(60)
  .transform(value => value.toLowerCase().replace(/[^a-z0-9-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 48))
  .refine(value => /^[a-z0-9][a-z0-9-]*$/u.test(value), '标识须含字母或数字');
const line = (max: number) => z.string().trim().min(1).max(max);

/** What the planning model returns. Extra keys are ignored. */
export const autoplanOutputSchema = z.object({
  title: line(200),
  summary: z.string().trim().max(2000).optional(),
  acceptance: z.array(line(500)).min(1).max(8),
  team: z.array(z.object({
    id: slug,
    name: line(80),
    duty: line(200),
    systemPrompt: line(8000),
    connection: line(128),
    model: z.string().trim().max(512).optional(),
    lead: z.boolean().optional(),
  })).min(1).max(8),
  deliverables: z.array(z.object({ id: slug, title: line(200) })).max(40).default([]),
  tasks: z.array(z.object({
    id: slug,
    title: line(200),
    description: line(8000),
    owner: slug,
    produces: z.array(slug).max(16).default([]),
    consumes: z.array(slug).max(16).default([]),
  })).min(1).max(20),
  finalDeliverables: z.array(slug).max(40).optional(),
});
type Output = z.infer<typeof autoplanOutputSchema>;

/** Stored with the planning request; applied to the board only when the user starts it. */
export const autoplanDraftSchema = z.strictObject({
  kind: z.literal('autoplan'),
  goal: z.string(),
  summary: z.string().optional(),
  planner: z.strictObject({ connection: z.string(), model: z.string().nullable() }),
  team: z.array(memberSchema),
  spec: workflowSpecSchema,
});
export type AutoplanDraft = z.infer<typeof autoplanDraftSchema>;

interface Resource { connection: string; name: string; kind: string; type: 'api' | 'cli'; models?: { id: string; modelId: string; name: string }[] }
type SecretPresence = (id: string) => boolean;

const loopback = (url: string) => ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname);

/** Why a connection cannot take part without the user fixing it first, from configuration alone. */
function configurationProblem(connection: Connection, hasSecret: SecretPresence, models: number): string | undefined {
  if (!connection.enabled) return '连接已停用';
  if ('baseUrl' in connection) {
    const ref = connection.credentialRef;
    if (!ref && !loopback(connection.baseUrl)) return '还没有填写 API Key';
    if (ref?.startsWith('secret:') && !hasSecret(ref.slice('secret:'.length))) return '还没有填写 API Key';
    if (ref?.startsWith('env:') && !process.env[ref.slice('env:'.length)]) return '服务进程的环境变量 ' + ref.slice('env:'.length) + ' 未设置';
    if (!models) return '还没有填写模型 ID';
    return undefined;
  }
  if (connection.kind === 'claude' && !connection.unmanagedConfirmed)
    return '需要在连接设置里勾选「已在 Claude Code 的 /status 核对没有受管设置」';
}

/** Connections the planner may assign, and the ones left out with the reason, so the UI can say why. */
export function plannerResources(db: DatabaseSync, hasSecret: SecretPresence = () => false) {
  const catalog = getCatalog(db);
  const resources: Resource[] = [];
  const excluded: { connection: string; name: string; reason: string }[] = [];
  for (const c of catalog.connections) {
    const models = catalog.models.filter(m => m.connectionId === c.id && m.enabled)
      .map(m => ({ id: m.id, modelId: m.modelId, name: m.name }));
    const problem = configurationProblem(c, hasSecret, models.length);
    if (problem) {
      if (c.enabled) excluded.push({ connection: c.id, name: c.name, reason: problem });
      continue;
    }
    resources.push('baseUrl' in c
      ? { connection: c.id, name: c.name, kind: c.kind, type: 'api', models }
      : { connection: c.id, name: c.name, kind: c.kind, type: 'cli' });
  }
  return { resources, excluded };
}

/**
 * Check every connection a plan will use before anything starts: keys resolve, CLIs are installed
 * and logged in. Each problem is phrased as what the user should do.
 */
export async function connectionReadiness(db: DatabaseSync, ids: string[], hasSecret: SecretPresence, readCredential: CredentialReader, signal?: AbortSignal) {
  const catalog = getCatalog(db);
  return Promise.all([...new Set(ids)].map(async (id) => {
    const connection = catalog.connections.find(c => c.id === id);
    if (!connection) return { connection: id, name: id, ok: false, message: '连接已被删除' };
    const fail = (message: string) => ({ connection: id, name: connection.name, ok: false, message });
    const problem = configurationProblem(connection, hasSecret, catalog.models.filter(m => m.connectionId === id && m.enabled).length);
    if (problem) return fail(problem);
    if ('baseUrl' in connection) {
      const ref = connection.credentialRef;
      if (ref && !ref.startsWith('keychain:')) {
        try { await readCredential(ref, signal); }
        catch (error) { return fail(error instanceof Error ? error.message : '无法读取 API Key'); }
      }
      return { connection: id, name: connection.name, ok: true, message: '就绪' };
    }
    try {
      const result = await inspectCli(connection.kind, {
        executable: connection.executable, actionChannel: connection.actionChannel,
        confirmUnmanaged: connection.unmanagedConfirmed === true, signal,
      });
      if (result.login === '未登录')
        return fail(connection.kind === 'claude' ? '未登录：在服务器上运行 claude，并在其中执行 /login' : '未登录：在服务器上运行 codex login --device-auth');
      return { connection: id, name: connection.name, ok: true, message: '就绪 · ' + result.version };
    } catch (error) {
      return fail(error instanceof CliDiagnosticError ? error.message : '无法启动这个 CLI，请检查安装和路径');
    }
  }));
}

export function autoplanPrompt(goal: string, resources: Resource[]) {
  return JSON.stringify({
    role: '你是 Concordia 的规划负责人。用户只给出一个目标，你要为它设计一支精干的 AI 团队，拆分任务并安排依赖，系统随后会自动执行。',
    goal,
    resources,
    rules: [
      '团队 1 到 6 人。每人写清 duty（一句话职责）和 systemPrompt（可直接作为该成员系统提示词的工作说明：要做什么、质量标准、交付格式）。',
      '每人必须从 resources 中选一个 connection。type 为 api 的连接还必须填 model，取该连接 models 中某项的 id；type 为 cli 的连接不填 model。',
      '尽量按能力分配：需要长篇推理或写代码的工作交给更强的模型或 CLI；简单整理交给较快的模型。',
      'deliverables 是任务之间传递的成果。每个交付物必须恰好由一个任务在 produces 中产出。',
      'tasks 1 到 12 个。consumes 只能引用其他任务产出的交付物，不能形成环。没有 consumes 的任务会立即并行开始。',
      '每个任务的 description 写清：具体要做什么、会读到哪些输入、要发布到哪个交付物、做到什么程度算完成。',
      '成员通过平台动作发布文本交付物并提交结果，看不到互联网，也不会自动拿到用户电脑上的文件，请据此设计任务。',
      'finalDeliverables 列出最终交给用户的交付物。acceptance 写 1 到 5 条用户可以核对的验收标准。',
      '所有 id 只用小写英文字母、数字和连字符。名称和说明使用用户目标所用的语言。',
      '只返回一个 JSON 对象，符合 outputSchema；不要 Markdown 代码块，不要任何解释。',
    ],
    outputSchema: z.toJSONSchema(autoplanOutputSchema, { io: 'input', unrepresentable: 'any' }),
  });
}

/** Models sometimes wrap JSON in a code fence or add a sentence. Take the outermost object. */
export function extractJson(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '');
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) throw new SyntaxError('no object');
  return JSON.parse(trimmed.slice(start, end + 1));
}

function firstIssue(error: z.ZodError): string | undefined {
  const message = error.issues.find(issue => /^[一-鿿]/u.test(issue.message))?.message;
  return message ? '模型返回的方案不可执行：' + message + '。请重试或换一个模型。' : undefined;
}

/** Turn the model's output into catalog members and a workflow spec that the scheduler validates. */
export function buildDraft(db: DatabaseSync, goal: string, planner: AutoplanDraft['planner'], text: string): AutoplanDraft {
  const output: Output = autoplanOutputSchema.parse(extractJson(text));
  const catalog = getCatalog(db);
  const prefix = 'a' + randomBytes(3).toString('hex');
  const memberId = (id: string) => prefix + '-' + id;
  const leads = output.team.filter(person => person.lead).slice(0, 1).map(person => person.id);
  const team: Member[] = output.team.map(person => {
    const connection = catalog.connections.find(c => c.enabled && (c.id === person.connection || c.name === person.connection));
    if (!connection) throw new Error('方案选择了不存在或已停用的连接 ' + person.connection.slice(0, 60));
    let modelId: string | undefined;
    if ('baseUrl' in connection) {
      const models = catalog.models.filter(m => m.connectionId === connection.id && m.enabled);
      const model = models.find(m => m.id === person.model || m.modelId === person.model) ?? models[0];
      if (!model) throw new Error('连接 ' + connection.name + ' 没有可用的模型');
      modelId = model.id;
    }
    return memberSchema.parse({
      id: memberId(person.id), name: person.name, role: person.duty, connectionId: connection.id,
      ...(modelId && { modelId }), systemPrompt: person.systemPrompt, enabled: true, generatedFor: 'auto-' + prefix,
    });
  });
  const slots = output.deliverables.map(d => ({ id: d.id, title: d.title }));
  const consumed = new Set(output.tasks.flatMap(t => t.consumes));
  const final = (output.finalDeliverables ?? []).filter(id => slots.some(s => s.id === id));
  const requiredSlots = final.length ? final : slots.filter(s => !consumed.has(s.id)).map(s => s.id);
  try {
    const spec = workflowSpecSchema.parse({
      id: 'auto-' + prefix,
      title: output.title,
      goal: goal.slice(0, 8000),
      acceptance: output.acceptance,
      requiredSlots,
      agents: team.map(m => ({
        id: m.id, name: m.name, connection: m.connectionId,
        role: leads.includes(m.id.slice(prefix.length + 1)) ? 'lead' : 'member',
      })),
      slots,
      tasks: output.tasks.map(t => ({
        id: t.id, title: t.title, description: t.description, owner: memberId(t.owner),
        produces: t.produces, consumes: t.consumes.map(slotId => ({ slotId })), maxCalls: 8,
      })),
      maxCalls: Math.min(1000, Math.max(20, output.tasks.length * 8)),
    });
    return { kind: 'autoplan', goal, summary: output.summary, planner, team, spec };
  } catch (error) {
    if (error instanceof z.ZodError) throw new Error(firstIssue(error) ?? '模型返回的方案不可执行，请重试或换一个模型。', { cause: error });
    throw error;
  }
}

interface Context {
  db: DatabaseSync;
  current: () => { id: string; scheduler: Scheduler; worker: Worker };
  assertRecovered: () => void;
  checkedSpec: (raw: unknown) => WorkflowSpec;
  rejected: (reply: FastifyReply, error: unknown) => unknown;
  secrets?: SecretStore;
  readCredential: CredentialReader;
}

/**
 * Budget caps in force when the user approved. Reservations made under this approval are
 * refused if a cap changes afterwards, as with every other approval.
 */
function limitsSnapshot(db: DatabaseSync) {
  return db.prepare('SELECT scope,id,max_calls,max_tokens,max_concurrent FROM budget_limits ORDER BY scope,id').all();
}

const create = z.strictObject({
  goal: z.string().trim().min(1).max(8000),
  connectionId: z.string().min(1).max(128),
  modelId: z.string().min(1).max(128).optional(),
});
const startBody = z.strictObject({
  /** The draft as the user edited it: models per member, tasks, owners and the call ceiling. */
  draft: z.strictObject({ team: z.array(memberSchema).min(1).max(8), spec: workflowSpecSchema }).optional(),
});

/**
 * Accept the user's edits only within the generated plan: same plan id and goal, the same member
 * namespace, every agent backed by one of its members, and models that belong to their connections.
 */
export function editedDraft(db: DatabaseSync, stored: AutoplanDraft, edited: { team: Member[]; spec: WorkflowSpec }): AutoplanDraft {
  const prefix = stored.spec.id.slice('auto-'.length) + '-';
  if (edited.spec.id !== stored.spec.id) throw new Error('方案编号不一致，请重新生成方案');
  const catalog = getCatalog(db);
  const team = edited.team.map(member => {
    if (!member.id.startsWith(prefix) || member.generatedFor !== stored.spec.id) throw new Error('成员不属于这份方案');
    const connection = catalog.connections.find(c => c.id === member.connectionId && c.enabled);
    if (!connection) throw new Error('成员「' + member.name + '」选择的连接不存在或已停用');
    if ('baseUrl' in connection) {
      const model = catalog.models.find(m => m.id === member.modelId && m.connectionId === connection.id && m.enabled);
      if (!model) throw new Error('成员「' + member.name + '」需要选择该连接下的一个模型');
    } else if (member.modelId && !catalog.models.some(m => m.id === member.modelId && m.connectionId === connection.id)) {
      throw new Error('成员「' + member.name + '」选择的模型不属于该连接');
    }
    return member;
  });
  const agents = new Map(edited.spec.agents.map(agent => [agent.id, agent]));
  if (agents.size !== team.length || team.some(member => {
    const agent = agents.get(member.id);
    return !agent || agent.connection !== member.connectionId || agent.name !== member.name;
  })) throw new Error('团队与任务负责人不一致，请重新生成方案');
  const spec = workflowSpecSchema.parse({ ...edited.spec, goal: stored.spec.goal });
  return { ...stored, team, spec };
}

export function serveAutoplan(app: FastifyInstance, { db, current, assertRecovered, checkedSpec, rejected, secrets, readCredential }: Context) {
  const hasSecret = (id: string) => Boolean(secrets?.hints()[id]);
  function route<T>(method: 'get' | 'post', url: string, handler: (body: unknown, params: Record<string, string>) => T | Promise<T>) {
    app[method]<{ Params: Record<string, string> }>(url, async (req, reply) => {
      try { return await handler(req.body ?? {}, req.params); }
      catch (error) { return rejected(reply, error); }
    });
  }
  function storedDraft(id: string) {
    const parsed = autoplanDraftSchema.safeParse(current().worker.requests.draft(id));
    if (!parsed.success) throw new Error('这份方案已失效，请重新生成');
    return parsed.data;
  }

  route('get', '/api/autoplan/resources', () => plannerResources(db, hasSecret));

  route('post', '/api/autoplan', (body) => {
    assertRecovered();
    const input = create.parse(body);
    const catalog = getCatalog(db);
    const connection = catalog.connections.find(c => c.id === input.connectionId && c.enabled);
    if (!connection) throw new Error('请选择一个已启用的连接来生成方案');
    const models = catalog.models.filter(m => m.connectionId === connection.id && m.enabled);
    const model = input.modelId ? models.find(m => m.id === input.modelId) : 'baseUrl' in connection ? models[0] : undefined;
    if ('baseUrl' in connection && !model) throw new Error('这个 API 连接还没有模型，请先在连接设置里填写模型');
    if (input.modelId && !model) throw new Error('所选模型不属于这个连接');
    const problem = configurationProblem(connection, hasSecret, models.length);
    if (problem) throw new Error('连接「' + connection.name + '」暂时不能用：' + problem);
    const { resources } = plannerResources(db, hasSecret);
    if (!resources.length) throw new Error('还没有可以执行任务的连接，请先在「连接与成员」里补全');
    const pool = connection.poolId ? catalog.pools.find(p => p.id === connection.poolId) : undefined;
    const planner = {
      member: memberSchema.parse({ id: 'ai-planner', name: 'AI 规划', role: '规划负责人', connectionId: connection.id,
        ...(model && { modelId: model.id }), enabled: true }),
      connection, model: model ?? null,
      poolId: pool?.id ?? 'connection:' + connection.id,
      poolLimit: pool?.maxConcurrent ?? connection.maxConcurrent,
    };
    const approval = recordDecision(db, 'approval.granted', current().id, {
      purpose: 'autoplan', connection: configSnapshot(connection), model: model && configSnapshot(model), maxCalls: 1,
      policy: { limits: limitsSnapshot(db), maxCalls: 1 },
    });
    return withApproval(approval, () => current().worker.autoplan(input.goal, planner, autoplanPrompt(input.goal, resources),
      text => buildDraft(db, input.goal, { connection: connection.id, model: model?.id ?? null }, text)));
  });

  route('get', '/api/autoplan/:id', (_, params) => {
    const { worker } = current();
    const request = worker.requests.get(params.id);
    if (!request.hasResult) return { request, draft: null };
    const draft = autoplanDraftSchema.safeParse(worker.requests.draft(params.id));
    return { request, draft: draft.success ? draft.data : null };
  });

  /** Live check of every connection the (possibly edited) plan uses; nothing is sent to a model. */
  route('post', '/api/autoplan/:id/readiness', async (body) => {
    const input = z.strictObject({ connections: z.array(z.string().min(1).max(128)).min(1).max(16) }).parse(body);
    return connectionReadiness(db, input.connections, hasSecret, readCredential, AbortSignal.timeout(60_000));
  });

  route('post', '/api/autoplan/:id/cancel', (_, params) => current().worker.cancelPlanning(params.id));

  route('post', '/api/autoplan/:id/start', async (body, params) => {
    assertRecovered();
    const input = startBody.parse(body);
    const { id: workspace, scheduler, worker } = current();
    if (worker.occupied()) throw new Error('当前工作区还有任务在运行，请先等待完成或全局停止');
    const stored = storedDraft(params.id);
    const draft = input.draft ? editedDraft(db, stored, input.draft) : stored;
    if (scheduler.plans().some(plan => plan.id === draft.spec.id)) throw new Error('这份方案已经开始执行');
    const checks = await connectionReadiness(db, draft.team.map(member => member.connectionId), hasSecret, readCredential, AbortSignal.timeout(60_000));
    const blocked = checks.filter(check => !check.ok);
    if (blocked.length) throw new Error('还不能开始：' + blocked.map(check => '「' + check.name + '」' + check.message).join('；'));
    if (worker.occupied() || scheduler.plans().some(plan => plan.id === draft.spec.id))
      throw new Error('当前工作区的状态刚刚改变，请刷新后再试');
    // A retry after a failed start overwrites this plan's own members, never anyone else's.
    const upsert = db.prepare('INSERT INTO members(id, document) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET document=excluded.document');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const member of draft.team) {
        upsert.run(member.id, JSON.stringify(member));
        recordDecision(db, 'members.created', null, { after: configSnapshot(member), source: 'autoplan' });
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw new Error('无法创建方案中的成员，请检查连接和模型是否仍然可用', { cause: error });
    }
    const spec = checkedSpec(draft.spec);
    scheduler.apply(spec, scheduler.board().revision);
    const approval = recordDecision(db, 'approval.granted', workspace, {
      purpose: 'autopilot', plan: spec.id, maxCalls: spec.maxCalls,
      members: draft.team.map(member => configSnapshot(member)),
      policy: { limits: limitsSnapshot(db), maxCalls: spec.maxCalls },
    });
    const started = withApproval(approval, () => worker.startBatch(spec.maxCalls, true));
    return { planId: spec.id, ...started };
  });

  route('get', '/api/autopilot', () => current().worker.autopilot());

  /**
   * After a stop: retry failed and blocked tasks, resume paused pools this plan uses, and let the
   * autopilot finish with whatever remains of the plan's call ceiling.
   */
  route('post', '/api/autopilot/continue', (body) => {
    assertRecovered();
    z.strictObject({}).parse(body);
    const { id: workspace, scheduler, worker } = current();
    if (worker.occupied()) throw new Error('自动执行仍在进行');
    const board = scheduler.board();
    const spec = board.spec;
    if (!spec) throw new Error('当前没有需求');
    const remaining = spec.maxCalls - board.executions.reduce((sum, e) => sum + e.calls, 0);
    if (remaining < 1) throw new Error('这份方案的调用上限已经用完，请在「计划与审批」里修订方案提高上限后再继续');
    const pools = new Set(board.agents.map(agent => agent.pool ?? 'connection:' + agent.connection));
    for (const pool of board.stoppedPools.filter(pool => pools.has(pool))) {
      resumeSharedPool(db, pool);
      scheduler.resumePool(pool);
    }
    for (const task of board.tasks.filter(t => t.status === 'failed' || t.status === 'decision'))
      scheduler.control(task.id, 'retry');
    const approval = recordDecision(db, 'approval.granted', workspace, {
      purpose: 'autopilot', plan: spec.id, maxCalls: remaining, resumed: true,
      policy: { limits: limitsSnapshot(db), maxCalls: remaining },
    });
    return withApproval(approval, () => worker.startBatch(remaining, true));
  });

  /** Bring an earlier request back onto the board, results and all. */
  route('post', '/api/plans/:id/activate', (body, params) => {
    z.strictObject({}).parse(body);
    const { scheduler, worker } = current();
    if (worker.occupied()) throw new Error('当前工作区还有任务在运行，请先等待完成或全局停止');
    scheduler.switchWorkspace(params.id);
    return { active: params.id };
  });
}
