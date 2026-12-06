import { useEffect, useMemo, useState } from 'react';
import type { Catalog, Member } from '@concordia/protocol/connections';
import type { PlanningRequest } from '@concordia/protocol/planning';
import type { WorkflowSpec } from '@concordia/protocol/workflow';
import { api, useAction, useResource } from './api.ts';
import { Icon } from './icons.tsx';
import { Avatar, Empty, Notice, PageHeader } from './ui.tsx';

interface Resource {
  connection: string;
  name: string;
  kind: string;
  type: 'api' | 'cli';
  models?: { id: string; modelId: string; name: string }[];
}
interface Resources {
  resources: Resource[];
  excluded: { connection: string; name: string; reason: string }[];
}
interface Draft {
  goal: string;
  summary?: string;
  planner: { connection: string; model: string | null };
  team: Member[];
  spec: WorkflowSpec;
}
interface Status {
  request: PlanningRequest;
  draft: Draft | null;
}
interface Readiness {
  connection: string;
  name: string;
  ok: boolean;
  message: string;
}

const examples = [
  '为一家社区咖啡馆写开业三周的营销方案：目标客群分析、社媒内容日历和预算表。',
  '调研国内三款主流笔记应用的定价与功能差异，输出一份对比报告和选型建议。',
  '把我们的产品需求整理成 PRD：用户故事、功能清单、验收标准和里程碑。',
];

/** Every connection-and-model pair a member can run on, as `connection|model`. */
function runOptions(resources: Resource[]) {
  return resources.flatMap((r) =>
    r.type === 'cli'
      ? [{ value: r.connection + '|', label: r.name + '（CLI）' }]
      : (r.models ?? []).map((m) => ({ value: r.connection + '|' + m.id, label: r.name + ' · ' + m.modelId })),
  );
}

function storageKey(workspace?: string) {
  return 'concordia.autoplan.' + (workspace ?? 'default');
}

/** Drop a task nobody depends on, with its deliverables, and keep the final deliverables meaningful. */
function withoutTask(spec: WorkflowSpec, taskId: string): WorkflowSpec {
  const task = spec.tasks.find((t) => t.id === taskId);
  if (!task) return spec;
  const slots = spec.slots.filter((s) => !task.produces.includes(s.id));
  const tasks = spec.tasks.filter((t) => t.id !== taskId);
  const consumed = new Set(tasks.flatMap((t) => t.consumes.map((c) => c.slotId)));
  const kept = (spec.requiredSlots ?? []).filter((id) => slots.some((s) => s.id === id));
  return {
    ...spec,
    slots,
    tasks,
    requiredSlots: kept.length ? kept : slots.filter((s) => !consumed.has(s.id)).map((s) => s.id),
  };
}

export function AutoplanPage({ workspace, openBoard, openConnections }: {
  workspace?: string;
  openBoard: () => void;
  openConnections: () => void;
}) {
  const resources = useResource<Resources>('autoplan/resources');
  const catalog = useResource<Catalog>('catalog');
  const plans = useResource<{ id: string; title: string; active: boolean }[]>('plans');
  const options = useMemo(() => runOptions(resources.data?.resources ?? []), [resources.data]);
  const [goal, setGoal] = useState('');
  const [planner, setPlanner] = useState('');
  const [requestId, setRequestId] = useState<string | null>(() => {
    try { return window.localStorage.getItem(storageKey(workspace)); } catch { return null; }
  });
  const [status, setStatus] = useState<Status>();
  const [edited, setEdited] = useState<{ team: Member[]; spec: WorkflowSpec }>();
  const [editing, setEditing] = useState('');
  const [readiness, setReadiness] = useState<Readiness[]>();
  const [checking, setChecking] = useState(false);
  const action = useAction();
  const chosen = planner || options[0]?.value || '';

  function remember(id: string | null) {
    setRequestId(id);
    setStatus(undefined);
    setEdited(undefined);
    setReadiness(undefined);
    try {
      if (id) window.localStorage.setItem(storageKey(workspace), id);
      else window.localStorage.removeItem(storageKey(workspace));
    } catch { /* Storage is optional here. */ }
  }

  useEffect(() => {
    if (!requestId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      try {
        const next = await api<Status>('autoplan/' + encodeURIComponent(requestId!));
        if (stopped) return;
        setStatus(next);
        if (next.request.status === 'running') timer = setTimeout(() => void poll(), 1500);
      } catch {
        if (!stopped) {
          setRequestId(null);
          setStatus(undefined);
        }
      }
    }
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [requestId]);

  const draftGoal = status?.draft?.goal;
  useEffect(() => {
    if (draftGoal) setGoal((current) => current || draftGoal);
  }, [draftGoal]);

  const running = status?.request.status === 'running';
  const original = status?.draft ?? undefined;
  const plan = edited ?? (original && { team: original.team, spec: original.spec });
  const failed = status && ['failed', 'cancelled', 'interrupted'].includes(status.request.status);

  // Re-check the connections the plan will use whenever the set changes; nothing is sent to a model.
  const usedConnections = [...new Set(plan?.team.map((m) => m.connectionId) ?? [])].sort().join(',');
  useEffect(() => {
    if (!requestId || !usedConnections) return;
    let stopped = false;
    setChecking(true);
    api<Readiness[]>('autoplan/' + encodeURIComponent(requestId) + '/readiness', 'POST', { connections: usedConnections.split(',') })
      .then((result) => { if (!stopped) setReadiness(result); })
      .catch((error: unknown) => {
        if (!stopped) setReadiness([{ connection: '', name: '就绪检查', ok: false, message: error instanceof Error ? error.message : '检查失败' }]);
      })
      .finally(() => { if (!stopped) setChecking(false); });
    return () => { stopped = true; };
  }, [requestId, usedConnections]);

  function generate() {
    const [connectionId, modelId] = chosen.split('|');
    void action.run(async () => {
      const request = await api<PlanningRequest>('autoplan', 'POST', {
        goal: goal.trim(), connectionId, ...(modelId && { modelId }),
      });
      remember(request.id);
    });
  }

  function update(change: (current: { team: Member[]; spec: WorkflowSpec }) => { team: Member[]; spec: WorkflowSpec }) {
    if (plan) setEdited(change(plan));
  }
  function setMemberRun(memberId: string, value: string) {
    const [connectionId, modelId] = value.split('|');
    update(({ team, spec }) => ({
      team: team.map((m) => (m.id === memberId ? { ...m, connectionId, modelId: modelId || undefined } : m)),
      spec: { ...spec, agents: spec.agents.map((a) => (a.id === memberId ? { ...a, connection: connectionId } : a)) },
    }));
  }
  function setTask(taskId: string, change: Partial<WorkflowSpec['tasks'][number]>) {
    update(({ team, spec }) => ({ team, spec: { ...spec, tasks: spec.tasks.map((t) => (t.id === taskId ? { ...t, ...change } : t)) } }));
  }

  const connectionName = (id: string) => catalog.data?.connections.find((c) => c.id === id)?.name ?? id;
  const memberName = (id: string) => plan?.team.find((m) => m.id === id)?.name ?? id;
  const slotTitle = (id: string) => plan?.spec.slots.find((s) => s.id === id)?.title ?? id;
  const ready = !checking && readiness !== undefined && readiness.every((r) => r.ok);
  const planList = Array.isArray(plans.data) ? plans.data : [];
  const archived = planList.filter((p) => !p.active);
  const current = planList.find((p) => p.active);

  return (
    <>
      <PageHeader
        title="新需求"
        eyebrow="协作"
        description="用一段话说清楚你要什么。AI 会设计团队、拆分任务并安排先后顺序；你可以修改方案，确认后一键开始，任务自动执行。"
      />
      <Notice error={action.error || resources.error} message={action.message} />
      {resources.data && !options.length && (
        <section className="surface">
          <Empty icon="plug">
            <strong>还没有可用的模型</strong>
            <p>先添加一个 API 连接（填好地址、Key 和模型 ID），或一个已登录的 CLI。</p>
            <button className="primary" onClick={openConnections}>
              <Icon name="plus" />
              添加连接
            </button>
          </Empty>
        </section>
      )}
      {!!resources.data?.excluded.length && (
        <div className="notice warn">
          <Icon name="info" />
          <div>
            <strong>这些连接暂时不会分配给成员</strong>
            {resources.data.excluded.map((e) => (
              <p key={e.connection}>{e.name}：{e.reason}</p>
            ))}
          </div>
          <button onClick={openConnections}>去补全</button>
        </div>
      )}
      {!!options.length && (
        <section className="panel composer">
          <label className="sr-only" htmlFor="goal">需求描述</label>
          <textarea
            id="goal"
            rows={5}
            value={goal}
            maxLength={8000}
            disabled={running || action.busy}
            placeholder={'描述你的目标、背景和希望得到的成果，越具体越好。\n例如：' + examples[0]}
            onChange={(e) => setGoal(e.target.value)}
          />
          {!goal && !original && (
            <div className="examples" aria-label="示例需求">
              {examples.map((example) => (
                <button key={example} type="button" className="example" onClick={() => setGoal(example)}>
                  {example}
                </button>
              ))}
            </div>
          )}
          <div className="composer-bar">
            <label className="filter">
              <Icon name="sparkle" />
              规划模型
              <select value={chosen} disabled={running} onChange={(e) => setPlanner(e.target.value)}>
                {options.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </label>
            <span className="spacer" />
            <small className="muted">{goal.trim().length} / 8000</small>
            <button className="primary" disabled={!goal.trim() || running || action.busy} onClick={generate}>
              <Icon name="sparkle" />
              {original ? '重新生成方案' : '生成方案'}
            </button>
          </div>
        </section>
      )}
      {running && status && (
        <section className="panel planning-live" role="status">
          <span className="spinner" aria-hidden="true" />
          <div>
            <strong>AI 正在设计团队和任务…</strong>
            <p className="muted">
              {status.request.phase === 'receiving'
                ? '已接收 ' + Math.ceil(status.request.progressBytes / 1024) + ' KB'
                : status.request.phase === 'sent' ? '请求已发送，等待模型回复' : '正在准备请求'}
              。离开此页也会继续生成。
            </p>
          </div>
          <button
            disabled={action.busy}
            onClick={() => void action.run(async () => {
              await api('autoplan/' + encodeURIComponent(status.request.id) + '/cancel', 'POST', {});
              remember(null);
            })}
          >
            取消
          </button>
        </section>
      )}
      {failed && status && (
        <div className="notice error" role="alert">
          <Icon name="alert" />
          <p>
            {status.request.status === 'failed'
              ? status.request.error ?? '规划失败，请重试或换一个模型。'
              : '这次规划已取消或被中断。'}
          </p>
          <button className="text-button" onClick={() => remember(null)}>关闭</button>
        </div>
      )}
      {original && plan && (
        <section className="panel plan-draft">
          <div className="panel-head">
            <span className="panel-icon"><Icon name="target" /></span>
            <div>
              <h2>{plan.spec.title}</h2>
              {original.summary && <p className="section-hint">{original.summary}</p>}
            </div>
            {edited && (
              <button className="text-button" onClick={() => setEdited(undefined)}>
                恢复 AI 原方案
              </button>
            )}
          </div>

          <h3 className="draft-heading"><Icon name="users" />团队（{plan.team.length} 人）</h3>
          <div className="team-grid">
            {plan.team.map((m) => {
              const lead = plan.spec.agents.find((a) => a.id === m.id)?.role === 'lead';
              const run = m.connectionId + '|' + (m.modelId ?? '');
              return (
                <article className="team-card" key={m.id}>
                  <Avatar id={m.id} name={m.name} size="lg" />
                  <div>
                    <strong>{m.name}{lead && <span className="tag">负责人</span>}</strong>
                    <p>{m.role}</p>
                  </div>
                  <select
                    aria-label={m.name + ' 使用的模型'}
                    title={options.find((o) => o.value === run)?.label}
                    value={options.some((o) => o.value === run) ? run : ''}
                    onChange={(e) => setMemberRun(m.id, e.target.value)}
                  >
                    {!options.some((o) => o.value === run) && (
                      <option value="">{connectionName(m.connectionId)}（不可用，请换一个）</option>
                    )}
                    {options.map((o) => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                </article>
              );
            })}
          </div>

          <h3 className="draft-heading"><Icon name="board" />任务（{plan.spec.tasks.length} 项）</h3>
          <ol className="task-plan">
            {plan.spec.tasks.map((t) => {
              const needed = plan.spec.tasks.some((other) => other.consumes.some((c) => t.produces.includes(c.slotId)));
              return (
                <li key={t.id}>
                  <div className="task-plan-head">
                    <strong>{t.title}</strong>
                    <span className="task-plan-tools">
                      <select aria-label={t.title + ' 的负责人'} value={t.owner} onChange={(e) => setTask(t.id, { owner: e.target.value })}>
                        {plan.team.map((m) => (
                          <option key={m.id} value={m.id}>{m.name}</option>
                        ))}
                      </select>
                      <button className="text-button" onClick={() => setEditing(editing === t.id ? '' : t.id)}>
                        {editing === t.id ? '完成' : '改说明'}
                      </button>
                      <button
                        className="text-button danger"
                        disabled={needed || plan.spec.tasks.length < 2}
                        title={needed ? '其他任务依赖它的交付物，不能删除' : undefined}
                        onClick={() => update(({ team, spec }) => ({ team, spec: withoutTask(spec, t.id) }))}
                      >
                        删除
                      </button>
                    </span>
                  </div>
                  {editing === t.id ? (
                    <textarea
                      aria-label={t.title + ' 的说明'}
                      rows={4}
                      value={t.description ?? ''}
                      maxLength={32768}
                      onChange={(e) => setTask(t.id, { description: e.target.value || undefined })}
                    />
                  ) : (
                    t.description && <p>{t.description}</p>
                  )}
                  <p className="flow">
                    {t.consumes.length ? (
                      <span><Icon name="download" />需要 {t.consumes.map((c) => slotTitle(c.slotId)).join('、')}</span>
                    ) : (
                      <span className="start"><Icon name="play" />立即开始</span>
                    )}
                    {t.produces.length > 0 && (
                      <span><Icon name="box" />交付 {t.produces.map(slotTitle).join('、')}</span>
                    )}
                    <span><Icon name="users" />{memberName(t.owner)}</span>
                  </p>
                </li>
              );
            })}
          </ol>

          <h3 className="draft-heading"><Icon name="checkCircle" />验收标准</h3>
          <ul className="checklist">
            {plan.spec.acceptance.map((a) => <li key={a}>{a}</li>)}
          </ul>

          <h3 className="draft-heading"><Icon name="shield" />开始前检查</h3>
          <ul className="readiness">
            {checking && <li className="muted"><span className="spinner" aria-hidden="true" />正在检查连接、Key 和 CLI 登录…</li>}
            {!checking && readiness?.map((r) => (
              <li key={r.connection || r.name} className={r.ok ? 'ok' : 'bad'}>
                <Icon name={r.ok ? 'checkCircle' : 'alert'} />
                <strong>{r.name}</strong>
                <span>{r.message}</span>
              </li>
            ))}
          </ul>

          <div className="approve-bar">
            <label className="budget-input">
              <Icon name="gauge" />
              最多
              <input
                type="number"
                min={1}
                max={1000}
                value={plan.spec.maxCalls}
                aria-label="最多模型调用次数"
                onChange={(e) => update(({ team, spec }) => ({ team, spec: { ...spec, maxCalls: Math.max(1, Math.min(1000, Number(e.target.value) || 1)) } }))}
              />
              次模型调用，开始后自动派发全部任务；可随时在任务板全局停止。
            </label>
            <button
              className="primary"
              disabled={action.busy || !ready}
              title={ready ? undefined : '开始前检查还没有通过'}
              onClick={() => void action.run(async () => {
                await api('autoplan/' + encodeURIComponent(status!.request.id) + '/start', 'POST', edited ? { draft: edited } : {});
                remember(null);
                setGoal('');
                openBoard();
              })}
            >
              <Icon name="play" />
              开始执行
            </button>
          </div>
        </section>
      )}
      {(archived.length > 0 || current) && (
        <section className="surface history-requests">
          <div className="section-head">
            <div>
              <h2>历史需求</h2>
              <p className="section-hint">每个需求的任务和交付成果都保留着，打开后在任务板查看。</p>
            </div>
          </div>
          {current && (
            <div className="history">
              <div>
                <strong>{current.title}</strong>
                <p>当前任务板上的需求</p>
              </div>
              <button onClick={openBoard}>查看</button>
            </div>
          )}
          {archived.map((p) => (
            <div className="history" key={p.id}>
              <div>
                <strong>{p.title}</strong>
                <p>已归档</p>
              </div>
              <button
                disabled={action.busy}
                onClick={() => void action.run(async () => {
                  await api('plans/' + encodeURIComponent(p.id) + '/activate', 'POST', {});
                  openBoard();
                })}
              >
                打开
              </button>
            </div>
          ))}
        </section>
      )}
    </>
  );
}
