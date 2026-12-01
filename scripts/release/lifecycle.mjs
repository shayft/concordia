import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { text } from 'node:stream/consumers';

import { existingDirectory } from './paths.mjs';

const [oldPath, newPath, ...extra] = process.argv.slice(2);
if (!oldPath || !newPath || extra.length) throw new Error('用法：node scripts/release/lifecycle.mjs <已安装旧源码> <已安装候选源码>');
const previous = existingDirectory(oldPath), candidate = existingDirectory(newPath);
const { privateTemporaryDirectory } = await import(pathToFileURL(join(candidate, 'packages/store/src/paths.ts')).href);
const scratch = privateTemporaryDirectory(tmpdir(), 'concordia-rc-');
const environment = {};
for (const name of ['PATH', 'SystemRoot', 'SystemDrive', 'WINDIR', 'ComSpec', 'ProgramFiles'])
  if (process.env[name]) environment[name] = process.env[name];
Object.assign(environment, { TMP: scratch, TEMP: scratch, TMPDIR: scratch, HOME: scratch, USERPROFILE: scratch });

async function withService(source, data, action) {
  const child = fork(fileURLToPath(new URL('./service.mjs', import.meta.url)), [source, data], {
    cwd: source, env: environment, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const exited = once(child, 'exit');
  try {
    const url = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(40_000) }).then(([value]) => new URL(value)),
      exited.then(() => { throw new Error('验收服务在完成启动前退出。'); }),
    ]);
    const origin = url.origin;
    const exchange = await fetch(origin + '/session', { method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ token: url.hash.slice(1) }) });
    const cookie = exchange.headers.get('set-cookie')?.split(';')[0];
    assert.ok(exchange.status === 204 && cookie, '本机服务会话兑换失败');
    const headers = { origin, cookie };
    const proof = exchange.headers.get('x-concordia-session');
    if (proof) headers['x-concordia-session'] = proof;
    const request = async (path, body, extra = {}) => {
      const scoped = { ...headers, ...extra };
      if (body !== undefined && proof) {
        const current = await request('/api/workspaces');
        scoped['x-concordia-workspace'] = current.active;
        scoped['x-concordia-generation'] = current.generation;
      }
      const resp = await fetch(origin + path, body === undefined ? { headers } : {
        method: 'POST', headers: { ...scoped, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!resp.ok) throw new Error('演练接口返回 ' + resp.status + '：' + path + ' ' + (await resp.text()).slice(0, 300));
      return resp.json();
    };
    const home = await fetch(origin + '/', { headers });
    assert.ok(home.ok && (await home.text()).includes('id="root"'), '已安装的 Vite 首页不可用');
    return await action(request);
  } finally {
    if (child.connected) child.send('stop');
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    try { const [code] = await exited; assert.equal(code, 0, '验收服务未正常退出'); }
    finally { clearTimeout(timer); }
  }
}

async function snapshot(request) {
  const board = await request('/api/board');
  assert.ok(board.acceptance?.integration && board.executions.length > 0, '主卡尚未验收');
  const artifact = await request('/api/versions/' + board.acceptance.integration);
  assert.ok(artifact.content.length > 0, '交付正文丢失');
  const approvals = [];
  let after = 0;
  while (true) {
    const page = await request('/api/history?after=' + after);
    if (page.length === 0) break;
    for (const event of page) {
      assert.ok(Number.isSafeInteger(event.seq) && event.seq > after, '历史游标未前进');
      after = event.seq;
      if (event.type === 'plan.accepted' || (event.type === 'task.control' && event.data.operation === 'accept'))
        approvals.push([event.seq, event.type]);
    }
  }
  assert.ok(approvals.some(([, type]) => type === 'task.control') &&
    approvals.some(([, type]) => type === 'plan.accepted'), '缺少已记录的任务和主卡验收决定');
  return {
    approvals, acceptance: board.acceptance, versions: board.versions.map(({ id, contentRef }) => [id, contentRef]),
    executions: board.executions.map(({ id, status }) => [id, status]), integration: artifact.content,
  };
}
/**
 * A loopback Chat Completions endpoint standing in for a paid model. Each task request is
 * answered with JSON actions that publish every slot the task produces, then submit the result.
 */
async function loopbackGateway() {
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    let produces = [];
    for (const message of JSON.parse(await text(req)).messages) {
      if (typeof message.content !== 'string') continue;
      try {
        const prompt = JSON.parse(message.content);
        if (Array.isArray(prompt.produces)) produces = prompt.produces.map(String);
      } catch { /* Instructions and tool results are not task prompts. */ }
    }
    const actions = [
      ...produces.map(slotId => ({ type: 'publish_artifact', slotId, content: '交付 · ' + slotId })),
      { type: 'submit_result', summary: '已完成' },
    ];
    const chunk = { choices: [{ index: 0, delta: { content: JSON.stringify({ actions }) }, finish_reason: 'stop' }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}

/**
 * The candidate has no simulated run. Register a loopback connection and two members, then run
 * a writer → reviewer delivery through the real dispatch path and accept both tasks and the plan.
 */
async function deliver(request, baseUrl) {
  await request('/api/connections', { id: 'rehearsal', name: '回环网关', kind: 'chat-completions', baseUrl, maxConcurrent: 4 });
  await request('/api/models', { id: 'rehearsal-model', connectionId: 'rehearsal', name: '演练模型', modelId: 'local-rehearsal', toolMode: 'json' });
  for (const id of ['writer', 'reviewer'])
    await request('/api/members', { id, name: id, role: '演练岗位', connectionId: 'rehearsal', modelId: 'rehearsal-model' });
  const spec = {
    id: 'delivery', title: '交付', goal: '完成一次交付', acceptance: ['交付物可读'],
    agents: [{ id: 'writer', name: '撰写', connection: 'rehearsal' }, { id: 'reviewer', name: '审查', connection: 'rehearsal' }],
    slots: [{ id: 'draft', title: '草稿' }, { id: 'integration', title: '联调结果' }],
    tasks: [
      { id: 'write', title: '撰写草稿', owner: 'writer', produces: ['draft'] },
      { id: 'review', title: '审查联调', owner: 'reviewer', consumes: [{ slotId: 'draft' }], produces: ['integration'] },
    ],
    requiredSlots: ['integration'],
  };
  await request('/api/spec/apply', { spec, expectedRevision: (await request('/api/board')).revision, approved: true });
  // A paid dispatch carries the stamp of the call route the page showed for approval.
  const { stamp } = await request('/api/approval-route?purpose=dispatch&maxCalls=4');
  await request('/api/dispatch', { approved: true, maxCalls: 4 }, { 'x-concordia-approval': stamp });
  const deadline = Date.now() + 60_000;
  for (;;) {
    for (const task of (await request('/api/board')).tasks.filter(t => t.status === 'review'))
      await request('/api/tasks/' + task.id + '/control', { action: 'accept', expectedExecutionId: task.reviewExecutionId });
    const board = await request('/api/board');
    if (board.tasks.every(t => t.status === 'done') && board.acceptanceCandidate)
      return request('/api/accept', { expected: board.acceptanceCandidate });
    assert.ok(Date.now() < deadline, '交付未在时限内完成：' + board.tasks.map(t => t.id + '=' + t.status).join(', '));
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function copyState(source, mode, from, to) {
  try {
    // Invoke the installed backup CLI directly. A separate tsx CLI launcher opens
    // an extra Unix IPC socket in TMPDIR, which may exceed macOS's pathname limit.
    await promisify(execFile)(process.execPath, ['--import', 'tsx', join(source, 'apps/server/src/backup.ts'), mode, from, to],
      { cwd: source, env: environment, shell: false, timeout: 90_000, windowsHide: true });
  } catch (error) {
    const code = String(error.stderr ?? '').match(/\b(?:ENAMETOOLONG|ECONNREFUSED|EADDRINUSE|EACCES|ENOENT|EPERM|ERR_MODULE_NOT_FOUND)\b/u)?.[0];
    const reason = code ?? (String(error.stderr).includes('操作未完成') ? '应用完整性或路径检查' : '进程启动或退出');
    throw new Error('离线 ' + mode + ' 失败：' + reason);
  }
}
function versions(data) {
  return ['catalog.sqlite', 'worktrees.sqlite', 'boards/default/workspace.sqlite'].map(file => {
    const db = new DatabaseSync(join(data, file), { readOnly: true });
    try { return Number(db.prepare('PRAGMA user_version').get().user_version); }
    finally { db.close(); }
  });
}

try {
  const data = join(scratch, 'upgrade'), before = join(scratch, 'old-backup');
  const after = join(scratch, 'candidate-backup'), restored = join(scratch, 'candidate-restored'), rollback = join(scratch, 'rollback');
  const legacy = await withService(previous, data, async request => { await request('/api/demo/run', {}); return snapshot(request); });
  const originalVersions = versions(data);
  assert.deepEqual(originalVersions, [7, 3, 7], '旧版基线与预期不匹配');
  await copyState(previous, 'create', data, before);
  const imported = join(scratch, 'old-backup-opened-by-candidate');
  await copyState(candidate, 'restore', before, imported);
  await withService(candidate, imported, async request => {
    assert.deepEqual(await snapshot(request), legacy, '候选直接恢复旧版备份后未保留验收或交付正文');
    assert.equal((await request('/api/workspaces')).workspaces.length, 1);
  });
  let addedWorkspace, current;
  const gateway = await loopbackGateway();
  try {
    current = await withService(candidate, data, async request => {
      assert.deepEqual(await snapshot(request), legacy, '升级未保留旧版验收和正文');
      addedWorkspace = (await request('/api/workspaces', { name: '候选验收' })).active;
      await deliver(request, gateway.baseUrl);
      return snapshot(request);
    });
  } finally { await gateway.close(); }
  const migrated = versions(data);
  assert.deepEqual(versions(imported), migrated, '旧备份转换与原位升级得到不同数据库版本');
  assert.ok(migrated.every((v, i) => v > originalVersions[i]), '候选未升级所有已知旧库');
  await copyState(candidate, 'create', data, after);
  await copyState(candidate, 'restore', after, restored);
  await withService(candidate, restored, async request => {
    assert.equal((await request('/api/workspaces')).active, addedWorkspace);
    assert.deepEqual(await snapshot(request), current, '恢复后候选验收不一致');
    await request('/api/workspaces/default/select', {});
    assert.deepEqual(await snapshot(request), legacy, '恢复后旧版验收不一致');
  });
  await copyState(previous, 'restore', before, rollback);
  await withService(previous, rollback, async request => {
    assert.deepEqual(await snapshot(request), legacy, '旧软件回退后验收不一致');
    assert.equal((await request('/api/workspaces')).workspaces.length, 1);
  });
  assert.deepEqual(versions(rollback), originalVersions);
  console.log('旧版模拟交付、候选经回环网关的真实调度交付、旧备份由候选直接恢复、原位升级、候选备份恢复和旧版回退均通过。SQLite 版本 ' +
    originalVersions.join('/') + ' → ' + migrated.join('/') + ' → ' + versions(rollback).join('/') + '。');
} finally { await rm(scratch, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }); }
