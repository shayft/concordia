import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, setActiveWorkspace, useAction, useResource } from './api.ts';
import { subscribeEvents } from './events.ts';
import { CatalogPage } from './catalog.tsx';
import { BoardPage } from './board.tsx';
import { PlansPage } from './plans.tsx';
import { BudgetsPage } from './budgets.tsx';
import { HistoryPage } from './history.tsx';
import { WorktreesPage } from './worktrees.tsx';
import { AutoplanPage } from './autoplan.tsx';
import { Icon, Logo, type IconName } from './icons.tsx';
import { Field, Modal, Notice } from './ui.tsx';
import './style.css';

const pages: Record<string, [IconName, string, string]> = {
  start: ['sparkle', '新需求', '协作'],
  connections: ['plug', '连接与成员', '配置'],
  board: ['board', '协作任务板', '协作'],
  plans: ['plan', '计划与审批', '协作'],
  worktrees: ['branch', '代码与联调', '协作'],
  budgets: ['gauge', '调用预算', '治理'],
  history: ['activity', '活动记录', '治理'],
};
type Page = keyof typeof pages;
const groups = ['协作', '配置', '治理'];
function current(): Page {
  const key = location.hash.slice(1);
  return Object.hasOwn(pages, key) ? (key as Page) : 'start';
}
function Workspace({ data, refresh }: { data?: WorkspaceList; refresh: () => Promise<void> }) {
  const [page, setPage] = useState<Page>(current);
  const [online, setOnline] = useState(false);
  const [events, setEvents] = useState(0);
  const [server, setServer] = useState(false);
  const recovery = useResource<{ unresolved: unknown[] }>('recovery');
  const recheck = useAction();
  const reloadRecovery = recovery.reload;
  useEffect(() => {
    if (events) void reloadRecovery();
  }, [events, reloadRecovery]);
  const unresolved = recovery.data?.unresolved.length ?? 0;
  useEffect(() => {
    api<{ mode: string }>('server').then((info) => setServer(info.mode === 'server'), () => setServer(false));
  }, []);
  const content = useRef<HTMLElement>(null);
  const previousPage = useRef(page);
  function focusContent() {
    const target = content.current?.querySelector('h1') ?? content.current;
    if (target) {
      target.tabIndex = -1;
      target.focus();
    }
  }
  useEffect(() => {
    document.title = pages[page][1] + ' · Concordia';
    if (previousPage.current !== page) focusContent();
    previousPage.current = page;
  }, [page]);
  useEffect(() => {
    const onHash = () => setPage(current());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  useEffect(() => {
    if (!data?.active) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const notify = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        setEvents((n) => n + 1);
      }, 90);
    };
    const close = subscribeEvents(
      () => {
        setOnline(true);
        void refresh();
        notify();
      },
      notify,
      () => setOnline(false),
    );
    return () => {
      close();
      clearTimeout(timer);
    };
  }, [data?.active, refresh]);
  const workspace = data?.workspaces.find((w) => w.id === data.active);
  return (
    <div className="shell">
      <a
        className="skip-navigation"
        href="#workspace-content"
        onClick={(event) => {
          event.preventDefault();
          focusContent();
        }}
      >
        跳到当前页面内容
      </a>
      <aside className="sidebar">
        <a className="brand" href="#start">
          <Logo />
          <span className="brand-name">Concordia</span>
        </a>
        <WorkspaceMenu data={data} refresh={refresh} />
        <nav aria-label="工作区导航" className="nav">
          {groups.map((group) => (
            <div className="nav-group" key={group}>
              <span className="nav-label" aria-hidden="true">
                {group}
              </span>
              {(Object.keys(pages) as Page[])
                .filter((key) => pages[key][2] === group)
                .map((key) => (
                  <a key={key} href={'#' + key} aria-current={page === key ? 'page' : undefined}>
                    <Icon name={pages[key][0]} />
                    {pages[key][1]}
                  </a>
                ))}
            </div>
          ))}
        </nav>
        <div className={'rail-foot' + (online ? ' online' : '')} aria-live="polite">
          <i className={'dot ' + (online ? 'connected' : '')} />
          <span>{online ? '实时更新已连接' : '正在连接实时更新'}</span>
        </div>
      </aside>
      <main className="main">
        <div className="topbar">
          <div className="crumb">
            <Icon name="folder" />
            <span>{workspace?.name ?? '工作区'}</span>
            <span className="crumb-sep" aria-hidden="true">
              /
            </span>
            <strong>{pages[page][1]}</strong>
          </div>
          {server ? (
            <span className="topbar-meta">
              <Icon name="shield" />
              服务器模式
              <button
                className="text-button"
                onClick={() => {
                  void fetch('/logout', { method: 'POST', credentials: 'same-origin' }).finally(() => {
                    try { window.localStorage.removeItem('concordia.session'); } catch { /* ignore */ }
                    window.location.assign('/login');
                  });
                }}
              >
                退出登录
              </button>
            </span>
          ) : (
            <span className="topbar-meta">
              <Icon name="shield" />
              仅限本机访问
            </span>
          )}
        </div>
        {unresolved > 0 && (
          <div className="recovery-bar" role="alert">
            <Icon name="alert" />
            <p>
              上次运行留下 {unresolved} 个进程待核对。确认它们已经结束之前，不能执行新任务。
              {recheck.error && <span className="recovery-error"> {recheck.error}</span>}
            </p>
            <button
              className="primary"
              disabled={recheck.busy}
              onClick={() =>
                void recheck.run(async () => {
                  await api('recovery/recheck', 'POST', {});
                  await recovery.reload();
                })
              }
            >
              <Icon name="refresh" />
              重新核对
            </button>
            <a href="#history">查看详情</a>
          </div>
        )}
        <section ref={content} id="workspace-content" className="content" aria-label={pages[page][1]}>
          {page === 'start' ? (
            <AutoplanPage
              workspace={data?.active}
              openBoard={() => {
                location.hash = 'board';
              }}
              openConnections={() => {
                location.hash = 'connections';
              }}
            />
          ) : page === 'connections' ? (
            <CatalogPage />
          ) : page === 'board' ? (
            <BoardPage
              events={events}
              openPlans={() => {
                location.hash = 'plans';
              }}
              openStart={() => {
                location.hash = 'start';
              }}
            />
          ) : page === 'plans' ? (
            data ? (
              <PlansPage
                workspace={data.active}
                openBoard={() => {
                  location.hash = 'board';
                }}
              />
            ) : (
              <p role="status" className="loading">
                正在打开工作区…
              </p>
            )
          ) : page === 'worktrees' ? (
            <WorktreesPage />
          ) : page === 'budgets' ? (
            <BudgetsPage workspace={workspace} events={events} />
          ) : (
            <HistoryPage events={events} />
          )}
        </section>
      </main>
    </div>
  );
}
type WorkspaceList = { active: string; generation: string; workspaces: { id: string; name: string }[] };
function WorkspaceMenu({ data, refresh }: { data?: WorkspaceList; refresh: () => Promise<void> }) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const action = useAction();
  return (
    <div className="workspace-menu">
      <label className="nav-label" htmlFor="workspace">
        当前工作区
      </label>
      <div className="workspace-row">
        <div className="workspace-select">
          <Icon name="folder" />
          <select
            id="workspace"
            disabled={action.busy || !data}
            value={data?.active ?? ''}
            onChange={(e) => {
              const id = e.target.value;
              void action.run(async () => {
                const now = await api<WorkspaceList>('workspaces');
                if (now.active !== data?.active) {
                  await refresh();
                  throw new Error('其他窗口已切换工作区，请重新选择。');
                }
                await api('workspaces/' + encodeURIComponent(id) + '/select', 'POST', {});
                await refresh();
              });
            }}
          >
            {data?.workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </div>
        <button className="icon-button bordered" title="新工作区" onClick={() => setAdding(true)}>
          <Icon name="plus" />
          <span className="sr-only">新工作区</span>
        </button>
      </div>
      <Notice error={!adding ? action.error : ''} />
      {adding && (
        <Modal title="创建工作区" onClose={() => setAdding(false)}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void action.run(async () => {
                await api('workspaces', 'POST', { name: name.trim() });
                await refresh();
                setAdding(false);
              });
            }}
          >
            <p className="help">每个工作区各自保存任务、投递记录和交付版本；连接目录在工作区之间共享。</p>
            <Field name="workspaceName" label="工作区名称">
              <input
                id="workspaceName"
                required
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Notice error={action.error} />
            <div className="modal-actions">
              <button type="button" onClick={() => setAdding(false)}>
                取消
              </button>
              <button className="primary" disabled={action.busy || !name.trim()}>
                创建并切换
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
function App() {
  const { data, error, reload } = useResource<WorkspaceList>('workspaces');
  useEffect(() => {
    setActiveWorkspace(data?.active, data?.generation);
  }, [data?.active, data?.generation]);
  if (!data && error)
    return (
      <main className="fatal">
        <div className="fatal-card">
          <Logo />
          <h1>工作区暂时无法打开</h1>
          <Notice error={error} />
          <button className="primary" onClick={() => void reload()}>
            重试打开工作区
          </button>
        </div>
      </main>
    );
  return <Workspace key={data?.generation ?? 'loading'} data={data} refresh={reload} />;
}
const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
