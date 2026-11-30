import { useEffect, useState } from 'react';
import type { PlanningMember } from '@concordia/protocol/planning';
import { api } from './api.ts';
import { Notice } from './ui.tsx';
import { Icon } from './icons.tsx';

type Route = { connection: string; protocol: string; member?: string; destination: string; model: string; credentials: string[]; permissions: string; pool: string; individual?: boolean; outputLimit?: {field: string; tokens: number} };
interface Preview { policy?: { limits: {scope:string; id:string; max_calls:number|null; max_tokens:number|null; max_concurrent:number|null}[] }; stamp: string; routes: Route[]; simulated?: string[]; roster?: PlanningMember[]; revision: number }
interface Selection { purpose: 'task' | 'dispatch' | 'plan' | 'connection-test' | 'member-test'; id?: string; maxCalls?: string; roster?: string; modelId?: string; projectId?: string; treeId?: string }

export function useApproval(selection?: Selection) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(selection ?? {})) if (value) query.set(key, value);
  const path = selection ? 'approval-route?' + query : '';
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; preview?: Preview; error?: string }>();
  const key = path + ':' + attempt;
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    void api<Preview>(path, 'GET', undefined, controller.signal).then(
      (preview) => { if (!controller.signal.aborted) setLoaded({ key, preview }); },
      (error: unknown) => { if (!controller.signal.aborted) setLoaded({ key, error: error instanceof Error ? error.message : '无法读取调用信息。' }); },
    );
    return () => controller.abort();
  }, [path, key]);
  return { ...(loaded?.key === key ? loaded : {}), reload: () => setAttempt((n) => n + 1) };
}
export function ApprovalDetails({ approval }: { approval: ReturnType<typeof useApproval> }) {
  return <section className="surface compact approval">
    <div className="approval-head">
      <Icon name="shield" />
      <strong>本次调用使用的配置</strong>
      <button type="button" className="text-button" onClick={approval.reload}>刷新调用信息</button>
    </div>
    {!approval.preview && !approval.error && <p className="muted small">正在读取调用信息…</p>}
    {approval.preview?.routes.map((route, i) => <p key={i} className="route">
      <span className="route-main">{route.member && route.member + ' · '}{route.connection} · {route.protocol} · {route.model}</span><br/>
      {route.individual && 'CLI 须逐卡批准 · '}{route.destination} · {route.permissions} · 额度池 {route.pool}
      {route.outputLimit && <><br/>输出上限 {route.outputLimit.field} = {route.outputLimit.tokens}</>}
      {route.credentials.length > 0 && <><br/>凭据引用 {route.credentials.join('、')}</>}
    </p>)}
    {approval.preview?.roster && <details open>
      <summary>发送给负责人的岗位资料（{approval.preview.roster.length}）</summary>
      <ul>{approval.preview.roster.map((m) => <li key={m.id}>{m.name}（{m.id}） · {m.role} · 连接 {m.connection}</li>)}</ul>
    </details>}
    {!!approval.preview?.simulated?.length && <p>模拟成员 {approval.preview.simulated.join('、')}</p>}
    {Boolean(approval.preview?.policy?.limits.length) && <details><summary>适用预算上限</summary>
      <ul>{approval.preview?.policy?.limits.map(l => <li key={l.scope + '/' + l.id}>{l.scope} / {l.id} · 次数 {l.max_calls ?? '未设'} · token {l.max_tokens ?? '未设'} · 并发 {l.max_concurrent ?? '未设'}</li>)}</ul>
    </details>}
    {approval.preview && <p className="muted small">计划修订 {approval.preview.revision}</p>}
    <Notice error={approval.error}/>
  </section>;
}
