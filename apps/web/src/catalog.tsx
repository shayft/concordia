import { ApprovalDetails, useApproval } from './approval.tsx';
import { useRef, useEffect, useState, type FormEvent } from 'react';
import type { Catalog, CatalogModel, Connection, Member, QuotaPool } from '@concordia/protocol/connections';
import { modelPricingSchema } from '@concordia/protocol/pricing';
import { MemberPermissions } from './member-permissions.tsx';
import { api, useAction, useResource } from './api.ts';
import { InspectionPanel, type Inspection } from './inspection.tsx';
import { Avatar, Empty, Field, Modal, Notice, PageHeader } from './ui.tsx';
import { Icon, type IconName } from './icons.tsx';

const protocols = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  'chat-completions': 'Chat Completions',
  responses: 'OpenAI Responses',
  gemini: 'Gemini Native',
  anthropic: 'Anthropic Messages',
};
type Tab = 'connections' | 'models' | 'members' | 'pools';
type Row = Connection | CatalogModel | Member | QuotaPool;
function isConnection(row: Row): row is Connection {
  return 'kind' in row;
}
function isMember(row: Row): row is Member {
  return 'role' in row;
}
const tabs = { connections: '连接', models: '模型', members: '岗位', pools: '额度池' };
/** Official API roots. The protocol adapters append their own path and never add /v1 themselves. */
const presets: Partial<Record<Connection['kind'], string>> = {
  anthropic: 'https://api.anthropic.com/v1',
  responses: 'https://api.openai.com/v1',
  'chat-completions': 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
};
const modelHints: Partial<Record<Connection['kind'], string>> = {
  anthropic: '例如 claude-sonnet-5-5, claude-opus-5-5',
  responses: '例如 gpt-5',
  'chat-completions': '网关支持的模型名，如 deepseek-chat',
  gemini: '例如 gemini-2.5-pro',
};
const modelRecordId = (connection: string, model: string) =>
  (connection + '-' + model).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 120);
export type SecretHints = Record<string, { hint: string; updated: number }>;
const cli = (kind: Connection['kind']) => kind === 'claude' || kind === 'codex';
const text = (form: FormData, field: string) => String(form.get(field) ?? '').trim();
function readPricing(form: FormData) {
  const currency = text(form, 'currency');
  const input = text(form, 'inputPerMillion');
  const output = text(form, 'outputPerMillion');
  if (!input && !output && !currency) return undefined;
  const parsed = modelPricingSchema.safeParse({
    currency,
    inputPerMillion: input ? Number(input) : undefined,
    outputPerMillion: output ? Number(output) : undefined,
  });
  if (!parsed.success) throw new Error('定价需要三位币种代码和至少一项非负单价。');
  return parsed.data;
}

type FormProps = {
  tab: Tab;
  catalog: Catalog;
  id?: string;
  onClose: () => void;
  refresh: () => Promise<void>;
  fixedConnection?: string;
  saved?: (id: string) => void;
  secrets?: SecretHints;
};

function Editor({ tab, catalog, id, onClose, refresh, fixedConnection, saved, secrets }: FormProps) {
  const connection = catalog.connections.find((c) => c.id === id);
  const cliConnection = connection && !('baseUrl' in connection) ? connection : undefined;
  const apiConnection = connection && 'baseUrl' in connection ? connection : undefined;
  const model = catalog.models.find((m) => m.id === id);
  const member = catalog.members.find((m) => m.id === id);
  const pool = catalog.pools.find((p) => p.id === id);
  const item = { connections: connection, models: model, members: member, pools: pool }[tab];
  const [kind, setKind] = useState<Connection['kind']>(connection?.kind ?? 'chat-completions');
  const [baseUrl, setBaseUrl] = useState(apiConnection?.baseUrl ?? presets['chat-completions'] ?? '');
  const storedKey = id ? secrets?.[id] : undefined;
  const [connectionId, setConnectionId] = useState(
    fixedConnection ?? (tab === 'members' ? member : model)?.connectionId ?? catalog.connections[0]?.id ?? '',
  );
  const feedback = useAction();
  const selectable = catalog.models.filter((m) => m.connectionId === connectionId);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const recordId = id ?? text(fields, 'id');
    const base = { id: recordId, name: text(fields, 'name') };
    const enabled = !item || !('enabled' in item) || item.enabled;
    const apiKey = text(fields, 'apiKey');
    const ref = apiKey ? 'secret:' + recordId : text(fields, 'credentialRef');
    const modelIds = text(fields, 'modelIds').split(/[,，\s]+/).filter(Boolean);
    void feedback.run(async () => {
      const json = (field: string) => {
        const value = text(fields, field);
        if (!value) return undefined;
        try {
          return JSON.parse(value) as unknown;
        } catch {
          throw new Error('请输入合法的 JSON 对象。');
        }
      };
      const data =
        tab === 'connections'
          ? {
              ...base,
              enabled,
              kind,
              poolId: text(fields, 'poolId') || undefined,
              maxConcurrent: Number(text(fields, 'maxConcurrent') || 1),
              ...(cli(kind)
                ? {
                    executable: text(fields, 'executable') || undefined,
                    cwd: text(fields, 'cwd') || undefined,
                    actionChannel: text(fields, 'actionChannel') || undefined,
                    ...(kind === 'claude' && fields.has('unmanagedConfirmed') && { unmanagedConfirmed: true }),
                  }
                : {
                    baseUrl: text(fields, 'baseUrl'),
                    stream: text(fields, 'stream') !== 'off',
                    credentialRef: ref || undefined,
                    endpoint: text(fields, 'endpoint') || undefined,
                    headerRefs: json('headerRefs'),
                    params: json('params'),
                    timeoutMs: Number(text(fields, 'timeoutMs')) || undefined,
                    maxOutputTokens: Number(text(fields, 'maxOutputTokens')) || undefined,
                    ...(kind === 'chat-completions' && {outputTokenField: text(fields, 'outputTokenField')}),
                  }),
            }
          : tab === 'models'
            ? {
                ...base,
                enabled,
                connectionId,
                modelId: text(fields, 'modelId'),
                pricing: readPricing(fields),
                params: json('params'),
                toolMode: text(fields, 'toolMode') || undefined,
              }
            : tab === 'members'
              ? {
                  ...base,
                  enabled,
                  connectionId,
                  role: text(fields, 'role'),
                  reportsTo: text(fields, 'reportsTo') || undefined,
                  allowedActions: fields.has('customActions')
                    ? fields.getAll('allowedActions').map(String)
                    : undefined,
                  systemPrompt: text(fields, 'systemPrompt') || undefined,
                  modelId: text(fields, 'modelId') || undefined,
                }
              : { ...base, maxConcurrent: Number(text(fields, 'maxConcurrent')) };
      await api(tab + (id ? '/' + encodeURIComponent(id) : ''), id ? 'PUT' : 'POST', data);
      if (tab === 'connections' && !cli(kind)) {
        if (apiKey) await api('connections/' + encodeURIComponent(recordId) + '/secret', 'PUT', { value: apiKey });
        for (const modelId of modelIds) {
          if (catalog.models.some((m) => m.connectionId === recordId && m.modelId === modelId)) continue;
          await api('models', 'POST', {
            id: modelRecordId(recordId, modelId), name: modelId, connectionId: recordId, modelId, enabled: true,
          });
        }
      }
      await refresh();
      saved?.(recordId);
      onClose();
    });
  }
  return (
    <Modal
      title={(id ? '编辑' : '添加') + tabs[tab]}
      onClose={() => {
        if (!feedback.busy) onClose();
      }}
    >
      <form onSubmit={submit}>
        <fieldset disabled={feedback.busy}>
          <div className="form-grid">
            <Field name="name" label="显示名称">
              <input id="name" name="name" required defaultValue={item?.name} autoFocus />
            </Field>
            <Field name="id" label="标识（英文、数字或连字符）">
              <input
                id="id"
                name="id"
                required
                readOnly={Boolean(id)}
                defaultValue={id}
                pattern="[A-Za-z0-9][A-Za-z0-9._\-]*"
                placeholder="my-connection"
              />
            </Field>
            {tab === 'connections' && (
              <>
                <Field name="kind" label="协议或 CLI">
                  <select
                    id="kind"
                    value={kind}
                    onChange={(e) => {
                      const next = e.target.value as Connection['kind'];
                      setKind(next);
                      if (!baseUrl || Object.values(presets).includes(baseUrl)) setBaseUrl(presets[next] ?? '');
                    }}
                  >
                    {Object.entries(protocols).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field name="poolId" label="共享额度池">
                  <select id="poolId" name="poolId" defaultValue={connection?.poolId ?? ''}>
                    <option value="">此连接独享</option>
                    {catalog.pools.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </Field>
                {cli(kind) ? (
                  <>
                    <Field name="executable" label="可执行文件绝对路径">
                      <input
                        id="executable"
                        name="executable"
                        defaultValue={cliConnection?.executable}
                        placeholder="留空则从 PATH 查找"
                      />
                    </Field>
                    <Field name="actionChannel" label="调度动作通道">
                      <select
                        id="actionChannel"
                        name="actionChannel"
                        defaultValue={
                          cliConnection && 'actionChannel' in cliConnection
                            ? String(cliConnection.actionChannel ?? '')
                            : ''
                        }
                      >
                        <option value="">自动检测</option>
                        <option value="mcp">本机 MCP</option>
                        <option value="json">受限 JSON 文本</option>
                      </select>
                    </Field>
                    <Field name="cwd" label="工作目录">
                      <input
                        id="cwd"
                        name="cwd"
                        defaultValue={cliConnection?.cwd}
                        placeholder="留空则使用临时目录"
                      />
                    </Field>
                    {kind === 'claude' && (
                      <label className="check wide-field">
                        <input
                          type="checkbox"
                          name="unmanagedConfirmed"
                          defaultChecked={cliConnection?.unmanagedConfirmed === true}
                        />
                        已在 Claude Code 的 /status 核对没有受管设置，允许自动执行时直接启动
                      </label>
                    )}
                  </>
                ) : (
                  <>
                    <Field name="baseUrl" label="API 地址">
                      <input
                        id="baseUrl"
                        name="baseUrl"
                        type="url"
                        required
                        value={baseUrl}
                        onChange={(e) => setBaseUrl(e.target.value)}
                        placeholder="https://gateway.example/v1"
                      />
                    </Field>
                    <Field
                      name="apiKey"
                      label="API Key"
                      hint={storedKey ? '已保存 ' + storedKey.hint + '，留空则保持不变' : '加密保存在服务器，不会再显示'}
                    >
                      <input
                        id="apiKey"
                        name="apiKey"
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={storedKey ? '••••••••' : 'sk-…'}
                      />
                    </Field>
                    <Field
                      name="modelIds"
                      label={id ? '追加模型 ID' : '模型 ID'}
                      hint={(modelHints[kind] ?? '') + '；多个用逗号分隔'}
                    >
                      <input id="modelIds" name="modelIds" autoComplete="off" spellCheck={false} />
                    </Field>
                    <Field name="stream" label="任务与规划响应模式">
                      <select id="stream" name="stream" defaultValue={apiConnection?.stream === false ? 'off' : 'on'}>
                        <option value="on">流式（SSE）</option>
                        <option value="off">非流式（JSON）</option>
                      </select>
                    </Field>

                  </>
                )}
              </>
            )}
            {(tab === 'pools' || tab === 'connections') && (
              <Field name="maxConcurrent" label="最大并发数">
                <input
                  id="maxConcurrent"
                  name="maxConcurrent"
                  type="number"
                  min="1"
                  required
                  defaultValue={(tab === 'pools' ? pool : connection)?.maxConcurrent ?? (tab === 'connections' && !cli(kind) ? 3 : 1)}
                />
              </Field>
            )}
            {(tab === 'models' || tab === 'members') && (
              <Field name="connectionId" label="连接">
                <select
                  id="connectionId"
                  disabled={Boolean(fixedConnection)}
                  value={connectionId}
                  required
                  onChange={(e) => setConnectionId(e.target.value)}
                >
                  <option value="">选择连接</option>
                  {catalog.connections.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                      {c.enabled ? '' : '（已禁用）'}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            {tab === 'models' && (
              <Field name="modelId" label="供应方模型 ID">
                <input
                  id="modelId"
                  name="modelId"
                  required
                  defaultValue={model?.modelId}
                  placeholder="输入网关或 CLI 的模型名"
                />
              </Field>
            )}
            {tab === 'members' && (
              <>
                <Field name="role" label="岗位职责">
                  <input
                    id="role"
                    name="role"
                    required
                    defaultValue={member?.role}
                    placeholder="如：后端开发"
                  />
                </Field>
                <Field name="modelId" label="模型">
                  <select
                    id="modelId"
                    key={connectionId}
                    name="modelId"
                    defaultValue={member?.connectionId === connectionId ? member.modelId : ''}
                    required={
                      !cli(
                        catalog.connections.find((c) => c.id === connectionId)?.kind ?? 'chat-completions',
                      )
                    }
                  >
                    <option value="">使用 CLI 默认模型</option>
                    {selectable.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name} · {m.modelId}
                      </option>
                    ))}
                  </select>
                </Field>
              </>
            )}
          </div>
          {tab === 'models' && (
            <details className="advanced">
              <summary>模型价格（可选）</summary>
              <div className="form-grid">
                <Field name="currency" label="币种代码">
                  <input
                    id="currency"
                    name="currency"
                    pattern="[A-Za-z]{3}"
                    maxLength={3}
                    defaultValue={model?.pricing?.currency}
                    placeholder="如 CNY 或 USD"
                  />
                </Field>
                <Field name="inputPerMillion" label="每百万输入 token 单价">
                  <input
                    id="inputPerMillion"
                    name="inputPerMillion"
                    type="number"
                    step="any"
                    min="0"
                    defaultValue={model?.pricing?.inputPerMillion}
                  />
                </Field>
                <Field name="outputPerMillion" label="每百万输出 token 单价">
                  <input
                    id="outputPerMillion"
                    name="outputPerMillion"
                    type="number"
                    step="any"
                    min="0"
                    defaultValue={model?.pricing?.outputPerMillion}
                  />
                </Field>
              </div>
            </details>
          )}
          {((tab === 'connections' && !cli(kind)) || tab === 'models') && (
            <details className="advanced">
              <summary>高级调用参数</summary>
              <div className="form-grid">
                {tab === 'connections' && (
                  <>
                    <Field name="credentialRef" label="改用外部凭据引用" hint="keychain:名称 读系统钥匙串；env:变量名 读服务进程环境变量">
                      <input
                        id="credentialRef"
                        name="credentialRef"
                        pattern="(keychain:[A-Za-z0-9._\-]+|env:[A-Za-z_][A-Za-z0-9_]*|secret:[A-Za-z0-9._\-]+)"
                        defaultValue={apiConnection?.credentialRef}
                        placeholder="env:ANTHROPIC_API_KEY"
                        autoComplete="off"
                      />
                    </Field>
                    <Field name="endpoint" label="自定义端点">
                      <input id="endpoint" name="endpoint" defaultValue={apiConnection?.endpoint} />
                    </Field>
                    <Field name="headerRefs" label="请求头凭据引用（JSON）">
                      <textarea
                        id="headerRefs"
                        name="headerRefs"
                        defaultValue={apiConnection?.headerRefs && JSON.stringify(apiConnection.headerRefs)}
                        placeholder='{"X-Custom-Key":"keychain:header"}'
                      />
                    </Field>
                    <Field name="timeoutMs" label="超时（毫秒）">
                      <input
                        id="timeoutMs"
                        type="number"
                        min="1"
                        name="timeoutMs"
                        defaultValue={apiConnection?.timeoutMs}
                      />
                    </Field>
                    {kind === 'chat-completions' && (
                      <Field name="outputTokenField" label="输出上限字段">
                        <select id="outputTokenField" name="outputTokenField"
                          defaultValue={apiConnection?.outputTokenField ?? 'max_completion_tokens'}>
                          <option value="max_completion_tokens">max_completion_tokens</option>
                          <option value="max_tokens">max_tokens</option>
                        </select>
                      </Field>
                    )}
                    <Field name="maxOutputTokens" label="最大输出 tokens">
                      <input
                        id="maxOutputTokens"
                        type="number"
                        min="1"
                        name="maxOutputTokens"
                        defaultValue={apiConnection?.maxOutputTokens}
                      />
                    </Field>
                  </>
                )}
                {tab === 'models' && (
                  <Field name="toolMode" label="动作通道">
                    <select
                      id="toolMode"
                      name="toolMode"
                      defaultValue={model && 'toolMode' in model ? String(model.toolMode) : 'native'}
                    >
                      <option value="native">原生工具</option>
                      <option value="json">结构化 JSON 文本</option>
                    </select>
                  </Field>
                )}
                <Field name="params" label="模型参数（JSON）">
                  <textarea
                    id="params"
                    name="params"
                    defaultValue={JSON.stringify(tab === 'models' ? model?.params : apiConnection?.params)}
                    placeholder='{"temperature":0.2}'
                  />
                </Field>
              </div>
            </details>
          )}
          {tab === 'members' && (
            <Field name="systemPrompt" label="岗位系统提示词">
              <textarea id="systemPrompt" name="systemPrompt" defaultValue={member?.systemPrompt} />
            </Field>
          )}
          {tab === 'members' && <MemberPermissions member={member} members={catalog.members} />}
          <Notice error={feedback.error} />
          <div className="modal-actions">
            <button type="button" onClick={onClose}>
              取消
            </button>
            <button className="primary">保存{tabs[tab]}</button>
          </div>
        </fieldset>
      </form>
    </Modal>
  );
}

interface TestResult {
  ok: boolean;
  text?: string;
  httpStatus?: number;
  elapsedMs?: number;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  error?: string;
}
function TestConnection({
  connection,
  models,
  member,
  initialModelId,
  addModel,
  close,
}: {
  connection: Connection;
  models: CatalogModel[];
  member?: Member;
  initialModelId?: string;
  addModel: () => void;
  close: () => void;
}) {
  const isCli = cli(connection.kind);
  const [modelId, setModel] = useState(
    member ? (member.modelId ?? '') : isCli ? '' : (models.find((model) => model.id === initialModelId)?.id ?? models[0]?.id ?? ''),
  );
  const [unmanaged, setUnmanaged] = useState(false);
  const [inspection, setInspection] = useState<Inspection>();
  const [result, setResult] = useState<TestResult>();
  const feedback = useAction();
  const path = member
    ? 'members/' + encodeURIComponent(member.id)
    : 'connections/' + encodeURIComponent(connection.id);
  const approval = useApproval(isCli || modelId ? {
    purpose: member ? 'member-test' : 'connection-test', id: member?.id ?? connection.id,
    modelId: member ? undefined : modelId || undefined,
  } : undefined);
  const controller = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => controller.current?.abort(), []);
  async function probe<T>(mode: 'inspect' | 'test', data: object) {
    const current = new AbortController();
    controller.current = current;
    try {
      return await api<T>(path + '/' + mode, 'POST', data, current.signal, mode === 'test' ? approval.preview?.stamp : undefined);
    } finally {
      controller.current = undefined;
    }
  }
  const model = member || !modelId ? {} : { modelId };
  return (
    <Modal
      title={'验证 · ' + (member?.name ?? connection.name)}
      onClose={() => {
        controller.current?.abort();
        close();
      }}
    >
      <fieldset disabled={feedback.busy}>
        {isCli ? (
          <>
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
                已在 Claude Code 的 /status 核对无受管设置
              </label>
            )}
            <button
              className="block-button"
              onClick={() =>
                void feedback.run(async () => {
                  setResult(undefined);
                  setInspection(
                    await probe<Inspection>('inspect', {
                      confirmUnmanaged: unmanaged,
                      ...model,
                    }),
                  );
                })
              }
            >
              预检路径、版本和登录状态
            </button>
            {inspection && <InspectionPanel result={inspection} />}
          </>
        ) : null}
        <Field name="testModel" label="测试模型">
          <select
            id="testModel"
            disabled={Boolean(member)}
            value={modelId}
            onChange={(e) => {
              setModel(e.target.value);
              setResult(undefined);
              setInspection(undefined);
            }}
          >
            <option value="">{isCli ? 'CLI 默认' : '选择已启用模型'}</option>
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name} · {m.modelId}
              </option>
            ))}
          </select>
        </Field>
        {!isCli && !member && !models.length && (
          <div className="inline-callout">
            <p>此连接还没有已启用的模型。</p>
            <button type="button" onClick={addModel}>为此连接添加模型</button>
          </div>
        )}
        <p className="help cost-hint">
          <Icon name="info" />
          此操作向所选连接发送一次只读请求，可能产生费用或消耗订阅额度。
        </p>
        <Notice error={feedback.error || result?.error} message={result?.ok ? result.text : undefined} />
        {result && (
          <div className={'result-strip ' + (result.ok ? 'ok' : 'fail')}>
            <p>
              {!isCli && ('HTTP ' + (result.httpStatus ?? '状态未知') + ' · ')}
              耗时 {result.elapsedMs == null ? '未知' : result.elapsedMs + ' ms'}
            </p>
            {!isCli && (
              <p>
                Token 用量 · {result.usage
                  ? '输入 ' + (result.usage.inputTokens ?? '未知') + ' · 输出 ' +
                    (result.usage.outputTokens ?? '未知') + ' · 合计 ' + (result.usage.totalTokens ?? '未知')
                  : '未知'}
              </p>
            )}
          </div>
        )}
        <ApprovalDetails approval={approval}/>
        <div className="modal-actions">
          <button onClick={close}>关闭</button>
          <button
            className="primary"
            disabled={!approval.preview || (isCli ? !inspection || (connection.kind === 'claude' && !unmanaged) : !modelId)}
            onClick={() =>
              void feedback.run(async () => {
                setResult(undefined);
                setResult(
                  await probe<TestResult>('test', {
                    approved: true,
                    ...model,
                    ...(isCli && { inspectionId: inspection?.inspectionId, confirmUnmanaged: unmanaged }),
                  }),
                );
              })
            }
          >
            批准一次真实调用
          </button>
        </div>
      </fieldset>
      {feedback.busy && (
        <div className="busy-row">
          <span className="spinner" aria-hidden="true" />
          <button className="danger" onClick={() => controller.current?.abort()}>
            取消连接验证
          </button>
        </div>
      )}
    </Modal>
  );
}

const tabIcons: Record<Tab, IconName> = { connections: 'plug', models: 'cpu', members: 'users', pools: 'layers' };
const tabHints: Record<Tab, string> = {
  connections: 'API 填写地址、Key 和模型即可使用；CLI 使用其原生登录。Key 加密保存在服务器。',
  models: '为连接绑定供应方模型 ID、动作通道和可选单价。',
  members: '岗位决定职责、系统提示词、连接与模型，以及可发出的动作。',
  pools: '同一订阅或网关账户下的连接共享并发上限。',
};

function RecordMark({ item, tab }: { item: Row; tab: Tab }) {
  if (isMember(item)) return <Avatar id={item.id} name={item.name} size="lg" />;
  const icon: IconName = isConnection(item) ? (cli(item.kind) ? 'terminal' : 'globe') : tabIcons[tab];
  return (
    <div className={'mark ' + (isConnection(item) ? (cli(item.kind) ? 'cli' : 'api') : tab)} aria-hidden="true">
      <Icon name={icon} />
    </div>
  );
}

function keySource(connection: Connection, secrets?: SecretHints) {
  if (!('baseUrl' in connection)) return undefined;
  const ref = connection.credentialRef;
  if (!ref) return '未设置 Key';
  if (ref.startsWith('secret:')) return secrets?.[ref.slice(7)] ? 'Key ' + secrets[ref.slice(7)].hint : 'Key 未保存';
  if (ref.startsWith('env:')) return '环境变量 ' + ref.slice(4);
  return '系统钥匙串';
}

export function CatalogPage() {
  const resource = useResource<Catalog>('catalog');
  const secrets = useResource<SecretHints>('secrets');
  const feedback = useAction();
  const [tab, setTab] = useState<Tab>('connections');
  const [editor, setEditor] = useState<{ id?: string; forConnection?: string }>();
  const [test, setTest] = useState<{ connection: Connection; member?: Member; modelId?: string }>();
  const [remove, setRemove] = useState<{ id: string; name: string }>();
  const catalog = resource.data;
  // Members a prompt-first plan created are listed apart, so hand-made roles stay easy to find.
  const generated = catalog?.members.filter((m) => m.generatedFor) ?? [];
  const rows: Row[] = (tab === 'members' ? catalog?.members.filter((m) => !m.generatedFor) : catalog?.[tab]) ?? [];
  function detail(item: Connection | CatalogModel | Member | QuotaPool) {
    if (isConnection(item))
      return (
        <>
          <span className="chip">{protocols[item.kind]}</span>
          <code>{'baseUrl' in item ? item.baseUrl : item.executable || '自动探测程序路径'}</code>
          {'baseUrl' in item && (
            <span className={'chip' + (item.credentialRef ? '' : ' warn')}>{keySource(item, secrets.data)}</span>
          )}
          {'baseUrl' in item && (
            <span className="via">
              <Icon name="cpu" />
              {catalog?.models.filter((m) => m.connectionId === item.id).map((m) => m.modelId).join('、') || '尚无模型'}
            </span>
          )}
        </>
      );
    if ('connectionId' in item)
      return (
        <>
          <span className="chip">{'role' in item ? item.role : item.modelId}</span>
          <span className="via">
            <Icon name="plug" />
            {catalog?.connections.find((c) => c.id === item.connectionId)?.name ?? item.connectionId}
          </span>
        </>
      );
    return <span className="chip">最大并发 {item.maxConcurrent}</span>;
  }
  return (
    <>
      <PageHeader title="连接与成员" eyebrow="团队配置" description="为团队设置模型来源、岗位和共享调用额度。">
        <button className="primary" onClick={() => setEditor({})} disabled={!catalog}>
          <span className="glyph">＋</span> 添加{tabs[tab]}
        </button>
      </PageHeader>
      <nav className="tabs" aria-label="配置类型">
        {(Object.keys(tabs) as Tab[]).map((key) => (
          <button key={key} aria-current={tab === key ? 'page' : undefined} onClick={() => setTab(key)}>
            <Icon name={tabIcons[key]} />
            {tabs[key]} <small>{catalog ? (key === 'members' ? catalog.members.length - generated.length : catalog[key].length) : '—'}</small>
          </button>
        ))}
      </nav>
      <Notice error={resource.error || feedback.error} message={feedback.message} />
      {catalog && (
        <section className="surface">
          <div className="section-head">
            <div>
              <h2>{tabs[tab]}列表</h2>
              <p className="section-hint">{tabHints[tab]}</p>
            </div>
            <span className="count">{rows.length} 项</span>
          </div>
          {rows.length ? (
            rows.map((item) => (
              <article className={'record' + ('enabled' in item && !item.enabled ? ' is-disabled' : '')} key={item.id}>
                <RecordMark item={item} tab={tab} />
                <div className="record-info">
                  <h3>
                    {item.name}{' '}
                    {'enabled' in item && (
                      <span className={'tag ' + (item.enabled ? 'on' : 'off')}>
                        {item.enabled ? '已启用' : '已禁用'}
                      </span>
                    )}
                    <span className="record-id">{item.id}</span>
                  </h3>
                  <p className="record-detail">{detail(item)}</p>
                </div>
                <div className="actions">
                  {isConnection(item) && (
                    <button disabled={!item.enabled} onClick={() => setTest({ connection: item })}>
                      验证
                    </button>
                  )}
                  {isMember(item) && (
                    <button
                      disabled={
                        !item.enabled ||
                        !catalog.connections.some((c) => c.id === item.connectionId && c.enabled)
                      }
                      onClick={() => {
                        const connection = catalog.connections.find((c) => c.id === item.connectionId);
                        if (connection) setTest({ connection, member: item });
                      }}
                    >
                      验证
                    </button>
                  )}
                  <button onClick={() => setEditor({ id: item.id })}>编辑</button>
                  {'enabled' in item && (
                    <button
                      disabled={feedback.busy}
                      onClick={() =>
                        void feedback.run(async () => {
                          await api(tab + '/' + encodeURIComponent(item.id), 'PUT', {
                            ...item,
                            enabled: !item.enabled,
                          });
                          await resource.reload();
                        })
                      }
                    >
                      {item.enabled ? '禁用' : '启用'}
                    </button>
                  )}
                  <button className="text-button danger" onClick={() => setRemove(item)}>
                    删除
                  </button>
                </div>
              </article>
            ))
          ) : (
            <Empty icon={tabIcons[tab]}>
              <strong>尚无{tabs[tab]}</strong>
              <p>
                {tab === 'connections'
                  ? '添加一个 API（Anthropic、OpenAI、Gemini 或兼容网关），填好地址、Key 和模型 ID 就能用。'
                  : tab === 'pools'
                    ? '使用同一订阅或网关账户的连接可以共享并发上限。'
                    : '先添加连接，再设置模型和负责该岗位的成员。'}
              </p>

            </Empty>
          )}
          {tab === 'members' && generated.length > 0 && (
            <details className="generated-members">
              <summary>AI 方案生成的成员（{generated.length}）</summary>
              <p className="help">每次在「新需求」开始执行时创建。删除它们所用的连接或模型时会一并删除。</p>
              {generated.map((m) => (
                <div className="history" key={m.id}>
                  <div>
                    <strong>{m.name}</strong>
                    <p>
                      {m.role} · {catalog.connections.find((c) => c.id === m.connectionId)?.name ?? m.connectionId}
                    </p>
                  </div>
                  <button className="text-button danger" onClick={() => setRemove(m)}>
                    删除
                  </button>
                </div>
              ))}
            </details>
          )}
        </section>
      )}
      {catalog && tab === 'connections' && !catalog.members.length && (
        <ol className="steps-guide" aria-label="接入顺序">
          <li>
            <strong>添加连接</strong>
            <span>选协议，填 API 地址、Key 和模型 ID；可以添加多个。</span>
          </li>
          <li>
            <strong>验证（可选）</strong>
            <span>发一次很小的测试请求，确认 Key 和模型可用。</span>
          </li>
          <li>
            <strong>描述需求</strong>
            <span>到「新需求」写下目标，AI 生成团队与任务方案。</span>
          </li>
          <li>
            <strong>开始执行</strong>
            <span>确认方案后点一次，任务会自动派发和交付。</span>
          </li>
        </ol>
      )}
      {catalog && editor && (
        <Editor
          tab={editor.forConnection ? 'models' : tab}
          fixedConnection={editor.forConnection}
          saved={editor.forConnection ? (modelId) => setTest((current) => current && { ...current, modelId }) : undefined}
          catalog={catalog}
          id={editor.id}
          onClose={() => setEditor(undefined)}
          refresh={async () => {
            await Promise.all([resource.reload(), secrets.reload()]);
          }}
          secrets={secrets.data}
        />
      )}
      {catalog && test && !editor && (
        <TestConnection
          connection={test.connection}
          member={test.member}
          initialModelId={test.modelId}
          addModel={() => setEditor({ forConnection: test.connection.id })}
          models={catalog.models.filter((m) => m.connectionId === test.connection.id && m.enabled)}
          close={() => setTest(undefined)}
        />
      )}
      {remove && (
        <Modal title={'删除' + tabs[tab]} onClose={() => setRemove(undefined)}>
          <div className="confirm">
            <span className="confirm-icon danger">
              <Icon name="alert" />
            </span>
            <p>确定删除「{remove.name}」？</p>
          </div>
          <Notice error={feedback.error} />
          <div className="modal-actions">
            <button onClick={() => setRemove(undefined)}>取消</button>
            <button
              className="danger"
              disabled={feedback.busy}
              onClick={() =>
                void feedback.run(async () => {
                  await api(tab + '/' + encodeURIComponent(remove.id), 'DELETE');
                  setRemove(undefined);
                  await resource.reload();
                })
              }
            >
              确认删除
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
