import { useEffect } from 'react';
import type { PlanningRequest } from '@concordia/protocol/planning';
import type { PlanPreview, WorkflowSpec } from '@concordia/protocol/workflow';
import { api, useAction, useResource } from './api.ts';
import { Notice, formatTime } from './ui.tsx';
import { Icon } from './icons.tsx';

export type PlanningResult = { spec: WorkflowSpec; preview: PlanPreview | null };
const statusLabels = { running: '生成中', proposed: '草案待查看', cancelled: '已取消', failed: '生成失败', interrupted: '服务中断' };
const phaseLabels = { preparing: '准备调用', sent: '等待模型返回', receiving: '接收回复', finished: '已结束' };

export function PlanningHistory({ workspace, refreshKey, onLoad }: {
  workspace: string; refreshKey: number; onLoad(result: PlanningResult): void;
}) {
  const path = 'workspaces/' + encodeURIComponent(workspace) + '/plan-requests';
  const { data, error, reload } = useResource<PlanningRequest[]>(path);
  const action = useAction();
  useEffect(() => {
    if (refreshKey) void reload();
  }, [refreshKey, reload]);
  useEffect(() => {
    const onFocus = () => void reload();
    const timer = setInterval(() => { if (!document.hidden) void reload(); }, 2500);
    window.addEventListener('focus', onFocus);
    return () => { clearInterval(timer); window.removeEventListener('focus', onFocus); };
  }, [reload]);
  // 新需求 drafts carry their own team and are started from that page; they cannot be loaded here.
  const rows = (Array.isArray(data) ? data : []).filter((row) => row.kind !== 'autoplan');
  if (!rows.length && !error) return null;
  return <section className="panel" aria-label="规划请求">
    <div className="panel-head">
      <span className="panel-icon accent"><Icon name="sparkle" /></span>
      <div>
        <h2>规划请求</h2>
        <p className="section-hint">离开页面后仍在后台运行，可单独取消或载入生成的草案。</p>
      </div>
    </div>
    <Notice error={error || action.error}/>
    {rows.map((row) => <article key={row.id} className={'planning-row ' + row.status}>
      {row.status === 'running' && <span className="spinner" aria-hidden="true" />}
      <div className="planning-info">
        <p><strong>{row.member} · {statusLabels[row.status]}</strong> · {formatTime(row.started)}</p>
        <p className="muted">{row.status === 'running' && phaseLabels[row.phase] + ' · '}已记录回复 {row.progressBytes} 字节
          {row.memberIds.length > 0 && ' · 参与岗位 ' + row.memberIds.join('、')}</p>
      </div>
      {row.status === 'running' && <button disabled={action.busy} onClick={() => void action.run(async () => {
        await api(path + '/' + encodeURIComponent(row.id) + '/cancel', 'POST', {});
        await reload();
      })}>取消本次规划</button>}
      {row.hasResult && <button disabled={action.busy} onClick={() => void action.run(async () => {
        const result = await api<PlanningResult>(path + '/' + encodeURIComponent(row.id) + '/result');
        onLoad(result);
      })}>载入生成草案</button>}
    </article>)}
  </section>;
}
