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

const examples = [
  '为一家社区咖啡馆写开业三周的营销方案：目标客群分析、社媒内容日历和预算表。',
  '调研国内三款主流笔记应用的定价与功能差异，输出一份对比报告和选型建议。',
  '把我们的产品需求整理成 PRD：用户故事、功能清单、验收标准和里程碑。',
];

function plannerOptions(resources: Resource[]) {
  return resources.flatMap((r) =>
    r.type === 'cli'
      ? [{ value: r.connection + '|', label: r.name + '（CLI）' }]
      : (r.models ?? []).map((m) => ({ value: r.connection + '|' + m.id, label: r.name + ' · ' + m.modelId })),
  );
}

function storageKey(workspace?: string) {
  return 'concordia.autoplan.' + (workspace ?? 'default');
}

export function AutoplanPage({ workspace, openBoard, openConnections }: {
  workspace?: string;
  openBoard: () => void;
  openConnections: () => void;
}) {
  const resources = useResource<Resource[]>('autoplan/resources');
  const catalog = useResource<Catalog>('catalog');
  const options = useMemo(() => plannerOptions(resources.data ?? []), [resources.data]);
  const [goal, setGoal] = useState('');
  const [planner, setPlanner] = useState('');
  const [requestId, setRequestId] = useState<string | null>(() => {
    try { return window.localStorage.getItem(storageKey(workspace)); } catch { return null; }
  });
  const [status, setStatus] = useState<Status>();
  const action = useAction();
  const chosen = planner || options[0]?.value || '';

  function remember(id: string | null) {
    setRequestId(id);
    setStatus(undefined);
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
  const draft = status?.draft;
  const failed = status && ['failed', 'cancelled', 'interrupted'].includes(status.request.status);

  function generate() {
    const [connectionId, modelId] = chosen.split('|');
    void action.run(async () => {
      const request = await api<PlanningRequest>('autoplan', 'POST', {
        goal: goal.trim(), connectionId, ...(modelId && { modelId }),
      });
      remember(request.id);
    });
  }

  const connectionName = (id: string) => catalog.data?.connections.find((c) => c.id === id)?.name ?? id;
  const modelName = (id?: string) => (id ? catalog.data?.models.find((m) => m.id === id)?.modelId ?? id : 'CLI 默认模型');
  const memberName = (id: string) => draft?.team.find((m) => m.id === id)?.name ?? id;
  const slotTitle = (id: string) => draft?.spec.slots.find((s) => s.id === id)?.title ?? id;

  return (
    <>
      <PageHeader
        title="新需求"
        eyebrow="协作"
        description="用一段话说清楚你要什么。AI 会设计团队、拆分任务并安排先后顺序；你确认后一键开始，任务自动执行。"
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
          {!goal && !draft && (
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
              {draft ? '重新生成方案' : '生成方案'}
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
      {draft && (
        <section className="panel plan-draft">
          <div className="panel-head">
            <span className="panel-icon"><Icon name="target" /></span>
            <div>
              <h2>{draft.spec.title}</h2>
              {draft.summary && <p className="section-hint">{draft.summary}</p>}
            </div>
          </div>

          <h3 className="draft-heading"><Icon name="users" />团队（{draft.team.length} 人）</h3>
          <div className="team-grid">
            {draft.team.map((m) => {
              const lead = draft.spec.agents.find((a) => a.id === m.id)?.role === 'lead';
              return (
                <article className="team-card" key={m.id}>
                  <Avatar id={m.id} name={m.name} size="lg" />
                  <div>
                    <strong>{m.name}{lead && <span className="tag">负责人</span>}</strong>
                    <p>{m.role}</p>
                    <span className="chip">{connectionName(m.connectionId)} · {modelName(m.modelId)}</span>
                  </div>
                </article>
              );
            })}
          </div>

          <h3 className="draft-heading"><Icon name="board" />任务（{draft.spec.tasks.length} 项）</h3>
          <ol className="task-plan">
            {draft.spec.tasks.map((t) => (
              <li key={t.id}>
                <div className="task-plan-head">
                  <strong>{t.title}</strong>
                  <span className="owner-line">
                    <Avatar id={t.owner} name={memberName(t.owner)} size="sm" />
                    {memberName(t.owner)}
                  </span>
                </div>
                {t.description && <p>{t.description}</p>}
                <p className="flow">
                  {t.consumes.length ? (
                    <span><Icon name="download" />需要 {t.consumes.map((c) => slotTitle(c.slotId)).join('、')}</span>
                  ) : (
                    <span className="start"><Icon name="play" />立即开始</span>
                  )}
                  {t.produces.length > 0 && (
                    <span><Icon name="box" />交付 {t.produces.map(slotTitle).join('、')}</span>
                  )}
                </p>
              </li>
            ))}
          </ol>

          <h3 className="draft-heading"><Icon name="checkCircle" />验收标准</h3>
          <ul className="checklist">
            {draft.spec.acceptance.map((a) => <li key={a}>{a}</li>)}
          </ul>

          <div className="approve-bar">
            <p>
              <Icon name="gauge" />
              开始后自动派发全部任务，最多 {draft.spec.maxCalls} 次模型调用；可随时在任务板全局停止。
            </p>
            <button
              className="primary"
              disabled={action.busy}
              onClick={() => void action.run(async () => {
                await api('autoplan/' + encodeURIComponent(status!.request.id) + '/start', 'POST', {});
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
    </>
  );
}
