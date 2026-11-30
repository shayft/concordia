import { ApprovalDetails, useApproval } from './approval.tsx';
import { PlanningHistory } from './planning-history.tsx';
import { usePlanDraft } from './plan-draft.ts';
import { useRef, useState } from 'react';
import type { Catalog } from '@concordia/protocol/connections';
import type { PlanPreview, WorkflowSpec } from '@concordia/protocol/workflow';
import { api, useAction, useResource } from './api.ts';
import { InspectionPanel, type Inspection } from './inspection.tsx';
import { Field, Notice, PageHeader } from './ui.tsx';
import { Icon } from './icons.tsx';

const sourceHints: Record<string, string> = {
  demo: '载入固定示范工作流，用于熟悉流程，不调用模型。',
  meeting: '按发言顺序组织成员会议，首位成员负责总结。',
  parallel: '多名成员并行处理同一目标，首位成员比较结果。',
  review: '首位成员产出成果，其余成员负责审查。',
  lead: '由所选负责人岗位调用模型生成计划草案，需单独批准。',
  manual: '直接在下方编写或粘贴工作流 JSON。',
  revise: '载入当前或归档计划的 spec，修改后作为新修订批准。',
};

const planLabels: Partial<Record<keyof WorkflowSpec, string>> = {
  id: '工作流标识',
  title: '标题',
  goal: '目标',
  acceptance: '验收条件',
  requiredSlots: '必需交付物',
  requiredTasks: '必需审查任务',
  agents: '岗位、连接与权限',
  slots: '交付物槽位',
  maxCalls: '调用上限',
  maxConcurrent: '并发上限',
  maxTokens: '总 token 上限',
  maxContextTokens: '上下文上限',
  estimatedTokensPerCall: '每次预计 token',
  maxHops: '提问跳数',
  poolLimits: '额度池并发',
};
function displayValue(value: unknown) {
  if (value == null) return '未设置';
  return typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
}
function ShowChange({ title, before, after }: { title: string; before: unknown; after: unknown }) {
  return (
    <details className="change">
      <summary>{title}</summary>
      <div className="diff-grid compare">
        <div>
          <strong>当前</strong>
          <pre>{displayValue(before)}</pre>
        </div>
        <div>
          <strong>草案</strong>
          <pre>{displayValue(after)}</pre>
        </div>
      </div>
    </details>
  );
}
export function PlansPage({ openBoard, workspace }: { openBoard: () => void; workspace?: string }) {
  const catalog = useResource<Catalog>('catalog');
  const [source, setSource] = useState('demo');
  const plans = useResource<{id:string; title:string; active:boolean}[]>('plans');
  const [revisionOf, setRevisionOf] = useState('');
  const saved = usePlanDraft(workspace);
  const draft = saved.view.text;
  const [goal, setGoal] = useState('');
  const [agent, setAgent] = useState('');
  const [roster, setRoster] = useState<string[]>([]);
  const [members, setMembers] = useState<string[]>([]);
  const [unmanaged, setUnmanaged] = useState(false);
  const [inspection, setInspection] = useState<Inspection>();
  const [preview, setPreview] = useState<PlanPreview>();
  const action = useAction();
  const draftRevision = useRef(0);
  const [planningRefresh, setPlanningRefresh] = useState(0);
  const submission = useRef<{ signature: string; key: string } | undefined>(undefined);
  function invalidatePreview() {
    draftRevision.current++;
    setPreview(undefined);
  }
  function edit(value: string) {
    saved.edit(value);
    invalidatePreview();
  }
  const enabled = catalog.data?.members.filter((m) => m.enabled) ?? [];
  const member = enabled.find((m) => m.id === agent);
  const connection = catalog.data?.connections.find((c) => c.id === member?.connectionId);
  const cli = connection && !('baseUrl' in connection);
  const approval = useApproval(source === 'lead' && member && roster.length ? { purpose: 'plan', id: member.id, roster: roster.join(',') } : undefined);
  const group = ['meeting', 'review', 'parallel'].includes(source);
  async function load() {
    const revision = draftRevision.current;
    if (source === 'lead') {
      const input = {
        goal, agentId: agent, members: roster, approved: true, background: true,
        ...(cli && { inspectionId: inspection?.inspectionId, confirmUnmanaged: unmanaged }),
      };
      const signature = JSON.stringify([input, approval.preview?.stamp]);
      if (submission.current?.signature !== signature)
        submission.current = { signature, key: crypto.randomUUID() };
      try {
        await api('plans/generate', 'POST', { ...input, requestKey: submission.current.key }, undefined, approval.preview?.stamp);
        submission.current = undefined;
      } finally {
        setPlanningRefresh((value) => value + 1);
      }
    } else {
      const spec =
        source === 'revise'
          ? await api<WorkflowSpec>('plans/' + encodeURIComponent(revisionOf) + '/spec')
          : source === 'demo'
          ? await api<WorkflowSpec>('templates/demo')
          : await api<WorkflowSpec>('templates/' + source, 'POST', { goal, members });
      if (revision !== draftRevision.current) return;
      edit(JSON.stringify(spec, null, 2));
    }
  }
  const draftState = saved.view.status;
  return (
    <>
      <PageHeader title="计划与审批" eyebrow="协作" description="检查目标、输入依赖和调用预算，再把计划应用到任务板。" />
      <ol className="stepper" aria-label="计划流程">
        <li className={draft.trim() ? 'done' : 'active'}>
          <span aria-hidden="true">1</span>生成草案
        </li>
        <li className={preview ? 'done' : draft.trim() ? 'active' : ''}>
          <span aria-hidden="true">2</span>编辑 spec
        </li>
        <li className={preview ? 'active' : ''}>
          <span aria-hidden="true">3</span>预览差异并批准
        </li>
      </ol>
      <Notice error={action.error || catalog.error} message={action.message} />
      <section className="panel">
        <div className="panel-head">
          <span className="step-badge" aria-hidden="true">1</span>
          <div>
            <h2>生成计划草案</h2>
            <p className="section-hint">{sourceHints[source]}</p>
          </div>
        </div>
        <div className="source-row">
          <div className="field">
            <span aria-hidden="true">草案来源</span>
            <select
              aria-label="草案来源"
              disabled={saved.view.status === 'loading'}
              value={source}
              onChange={(e) => {
                setSource(e.target.value);
                invalidatePreview();
              }}
            >
              <option value="demo">固定示范 · 按负责人筛选</option>
              <option value="meeting">成员会议</option>
              <option value="parallel">并行比较</option>
              <option value="review">成员审查</option>
              <option value="lead">负责人生成计划</option>
              <option value="manual">手工编写</option>
              <option value="revise">修订已有计划</option>
            </select>
          </div>
          {source === 'revise' && <Field name="revisionPlan" label="要修订的计划">
            <select id="revisionPlan" value={revisionOf} onChange={e => { setRevisionOf(e.target.value); edit(''); }}>
              <option value="">选择当前或归档计划</option>
              {Array.isArray(plans.data) && plans.data.map(plan => <option key={plan.id} value={plan.id}>
                {plan.title} · {plan.id}{plan.active ? '（当前）' : ''}
              </option>)}
            </select>
          </Field>}
          {source === 'lead' && (
            <Field name="lead" label="生成计划的岗位">
              <select
                id="lead"
                value={agent}
                onChange={(e) => {
                  setAgent(e.target.value);
                  invalidatePreview();
                  setInspection(undefined);
                  setUnmanaged(false);
                }}
              >
                <option value="">选择已启用成员</option>
                {enabled.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} · {m.role}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
        {(source === 'lead' || group) && (
          <Field name="goal" label="工作目标">
            <textarea
              id="goal"
              value={goal}
              placeholder="描述要交付的成果、约束和验收方式"
              onChange={(e) => {
                setGoal(e.target.value);
                invalidatePreview();
              }}
            />
          </Field>
        )}
        {group && (
          <div className="member-picker">
            <p className="help">
              {source === 'meeting'
                ? '按发言顺序选择成员，首位成员负责总结。'
                : source === 'parallel'
                  ? '首位成员比较各方结果，随后选择并行执行的成员。'
                  : '首位成员产出成果，随后至少选择一名审查人。'}
            </p>
            {!enabled.length && <p className="muted">尚无已启用的岗位，请先在「连接与成员」中添加。</p>}
            <div className="choice-grid">
              {enabled.map((m) => (
                <label key={m.id} className={'check choice' + (members.includes(m.id) ? ' selected' : '')}>
                  <input
                    type="checkbox"
                    checked={members.includes(m.id)}
                    onChange={(e) => {
                      setMembers(e.target.checked ? [...members, m.id] : members.filter((id) => id !== m.id));
                      invalidatePreview();
                    }}
                  />
                  {m.name} {members.includes(m.id) && '· 第 ' + (members.indexOf(m.id) + 1) + ' 位'}
                </label>
              ))}
            </div>
          </div>
        )}
        {source === 'lead' && (
          <p className="help cost-hint">
            <Icon name="info" />
            {cli
              ? '启动一次负责人 CLI，内部可能多次调用模型并计费。'
              : '生成草案会调用所选岗位的模型，可能产生费用。'}
          </p>
        )}
        {source === 'lead' && <fieldset className="member-picker">
          <legend>允许规划的岗位</legend>
          <p className="help">所选岗位的标识、名称、职责和连接标识将随目标发送给负责人。最多可选择 30 项。</p>
          <div className="choice-grid">
            {enabled.map((m) => <label key={m.id} className={'check choice' + (roster.includes(m.id) ? ' selected' : '')}>
              <input type="checkbox" checked={roster.includes(m.id)} disabled={!roster.includes(m.id) && roster.length >= 30}
                onChange={(event) => { setRoster(event.target.checked ? [...roster, m.id].sort() : roster.filter((id) => id !== m.id)); invalidatePreview(); }}/>
              {m.name}
            </label>)}
          </div>
        </fieldset>}
        {source === 'lead' && cli && (
          <div className="cli-check">
            <p className="help">
              {connection.name} · {member?.name}
            </p>
            {connection.kind === 'claude' && (
              <label className="check">
                <input
                  type="checkbox"
                  checked={unmanaged}
                  onChange={(e) => {
                    setUnmanaged(e.target.checked);
                    setInspection(undefined);
                  }}
                />
                已核对 Claude /status 没有受管设置
              </label>
            )}
            <button
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  setInspection(
                    await api('plans/inspect', 'POST', { agentId: agent,
                      confirmUnmanaged: unmanaged,
                    }),
                  );
                })
              }
            >
              预检负责人 CLI
            </button>
            {inspection && <InspectionPanel result={inspection} />}
          </div>
        )}
        {source === 'lead' && member && roster.length > 0 && <ApprovalDetails approval={approval}/>}
        {source !== 'manual' && (
          <div className="toolbar">
            <button
              className={source === 'lead' ? 'primary' : undefined}
              disabled={
                action.busy || saved.view.status === 'loading' ||
                (source === 'lead' &&
                  (!agent || !roster.length || !approval.preview ||
                    !goal.trim() ||
                    (cli && !inspection) ||
                    (connection?.kind === 'claude' && !unmanaged))) ||
                (source === 'revise' && !revisionOf) ||
                (group && (members.length < (source === 'meeting' ? 1 : 2) || !goal.trim()))
              }
              onClick={() => void action.run(load)}
            >
              {source === 'lead' ? '批准模型调用并生成草案' : source === 'revise' ? '载入修订版本' : '载入模板'}
            </button>
          </div>
        )}
      </section>
      {workspace && <PlanningHistory workspace={workspace} refreshKey={planningRefresh} onLoad={({ spec, preview }) => {
        setSource('manual');
        edit(JSON.stringify(spec, null, 2));
        setPreview(preview ?? undefined);
      }}/>}
      <section className="panel">
        <div className="panel-head">
          <span className="step-badge" aria-hidden="true">2</span>
          <div>
            <h2>工作流 spec</h2>
            <p className="section-hint">JSON 草案定义成员、任务、交付物槽位、验收条件与调用上限。</p>
          </div>
          {workspace && <div className="help draft-status" data-state={draftState} role="status">
            {draftState === 'loading' ? '正在读取工作区草稿' : draftState === 'saving' ? '正在保存草稿' : draftState === 'saved' ? '草稿已与当前工作区同步，批准前须预览。' : '草稿尚未保存。'}
          </div>}
        </div>
        {saved.view.error && <div className="draft-error"><Notice error={saved.view.error}/><div className="toolbar"><button onClick={()=>void saved.retry()}>重试保存</button> <button onClick={()=>{invalidatePreview();void saved.restore();}}>舍弃本页草稿并载入服务端版本</button></div></div>}
        <label className="sr-only" htmlFor="draft">
          工作流 JSON 草案
        </label>
        <textarea
          disabled={saved.view.status === 'loading'}
          maxLength={120000}
          id="draft"
          className="code-input"
          rows={16}
          value={draft}
          onChange={(e) => edit(e.target.value)}
          placeholder="载入模板或粘贴工作流 JSON"
          spellCheck={false}
        />
        <div className="toolbar">
          <button
            className={preview ? undefined : 'primary'}
            disabled={action.busy || !draft.trim()}
            onClick={() =>
              void action.run(async () => {
                setPreview(undefined);
                let spec: unknown;
                try {
                  spec = JSON.parse(draft);
                } catch {
                  throw new Error('草案 JSON 语法有误。');
                }
                const revision = draftRevision.current;
                const result = await api<PlanPreview>('spec/preview', 'POST', { spec, ...(source === 'revise' && { revisionOf }) });
                if (revision === draftRevision.current) setPreview(result);
              })
            }
          >
            校验并预览差异
          </button>
          <span className="muted small">{draft.length.toLocaleString()} / 120,000 字符</span>
        </div>
      </section>
      {preview && (
        <section className="panel preview-panel">
          <div className="panel-head">
            <span className="step-badge" aria-hidden="true">3</span>
            <div>
              <h2>{preview.spec.title}</h2>
              <p className="section-hint">{preview.baselineId ? '修订计划 ' + preview.baselineId : '新计划 ' + preview.spec.id}</p>
            </div>
            <span className="chip">基于修订 {preview.revision}</span>
          </div>
          <p className="lead">{preview.spec.goal}</p>
          <p className="muted stat-line">
            调用上限 {preview.spec.maxCalls} · {preview.spec.tasks.length} 项任务 ·{' '}
            {preview.spec.agents.length} 位成员
          </p>
          {preview.spec.acceptance.length > 0 && (
            <ul className="checklist">
              {preview.spec.acceptance.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          )}
          <div className="diff-grid">
            {(['added', 'changed', 'removed'] as const).map((key) => (
              <div key={key} className={'diff-' + key}>
                <strong>
                  {{ added: '新增', changed: '改动', removed: '移除' }[key]} {preview[key].length}
                </strong>
                <ul>
                  {preview[key].map((id) => (
                    <li key={id}>{preview.spec.tasks.find((t) => t.id === id)?.title ?? id}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          {preview.settings.length > 0 && (
            <section className="changes">
              <h3>计划设置变更</h3>
              {preview.settings.map((change) => (
                <ShowChange
                  key={change.field}
                  title={planLabels[change.field] ?? change.field}
                  before={change.before}
                  after={change.after}
                />
              ))}
            </section>
          )}
          {preview.taskChanges.length > 0 && (
            <section className="changes">
              <h3>任务变更</h3>
              {preview.taskChanges.map((change) => (
                <ShowChange
                  key={change.id}
                  title={'任务变更 · ' + change.after.title}
                  before={change.before}
                  after={change.after}
                />
              ))}
            </section>
          )}
          <div className="approve-bar">
            <p>
              <Icon name="shield" />
              批准后此版本会应用到当前工作区的任务板。
            </p>
            <button
              className="primary"
              disabled={action.busy || saved.view.status !== 'saved'}
              onClick={() =>
                void action.run(async () => {
                  await api('spec/apply', 'POST', {
                    spec: preview.spec,
                    ...(source === 'revise' && { revisionOf }),
                    expectedRevision: preview.revision,
                    approved: true,
                  });
                  openBoard();
                })
              }
            >
              批准并应用此版本
            </button>
          </div>
        </section>
      )}
    </>
  );
}
