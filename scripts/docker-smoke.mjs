// Runs a built image in server mode and checks what a first-time deployer relies on:
// health, the login page, password login, the web app, a web-entered API key and the
// login session surviving a container restart, the non-root user and the bundled CLIs.
//
//   node scripts/docker-smoke.mjs <image>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const [image, ...extra] = process.argv.slice(2);
if (!image || extra.length) throw new Error('用法：node scripts/docker-smoke.mjs <镜像>');
const name = 'concordia-smoke-' + randomBytes(4).toString('hex');
// A throwaway password, passed by name so it never appears on the docker command line.
const password = 'smoke-' + randomBytes(12).toString('hex');
const docker = (...args) => execFileSync('docker', args, {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CONCORDIA_PASSWORD: password },
}).trim();

async function healthy() {
  const address = docker('port', name, '8080/tcp').split('\n')[0];
  const base = 'http://' + address;
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      const reply = await fetch(base + '/healthz');
      if (reply.ok) {
        assert.deepEqual(await reply.json(), { status: 'ok' });
        return base;
      }
    } catch { /* The server is still starting. */ }
    if (Date.now() > deadline) throw new Error('容器在 90 秒内没有通过 /healthz。');
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}

async function signIn(base, given) {
  const reply = await fetch(base + '/session', {
    method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ password: given }),
  });
  if (reply.status !== 204) return { status: reply.status };
  return { status: 204, cookie: reply.headers.get('set-cookie')?.split(';')[0], proof: reply.headers.get('x-concordia-session') };
}

function client(base, { cookie, proof }) {
  const headers = { origin: base, cookie, 'x-concordia-session': proof };
  return async function api(path, method = 'GET', body) {
    const scoped = { ...headers };
    if (method !== 'GET') {
      const workspace = await api('/api/workspaces');
      Object.assign(scoped, { 'x-concordia-workspace': workspace.active, 'x-concordia-generation': workspace.generation });
    }
    const reply = await fetch(base + path, method === 'GET' ? { headers } : {
      method, headers: { ...scoped, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!reply.ok) throw new Error(method + ' ' + path + ' 返回 ' + reply.status + ' ' + (await reply.text()).slice(0, 300));
    return reply.status === 204 ? undefined : reply.json();
  };
}

try {
  docker('run', '--detach', '--name', name, '--publish', '127.0.0.1::8080', '--env', 'CONCORDIA_PASSWORD', image);
  let base = await healthy();

  const root = await fetch(base + '/', { redirect: 'manual' });
  assert.equal(root.status, 302, '未登录访问首页应跳转到登录页');
  assert.equal(root.headers.get('location'), '/login');
  assert.ok((await (await fetch(base + '/login')).text()).includes('访问密码'), '登录页没有密码输入框');
  assert.equal((await signIn(base, 'not-the-password')).status, 401, '错误密码应被拒绝');

  const session = await signIn(base, password);
  assert.ok(session.status === 204 && session.cookie && session.proof, '正确密码没有建立会话');
  let api = client(base, session);
  assert.deepEqual(await api('/api/server'), { mode: 'server' });
  const page = await fetch(base + '/', { headers: { cookie: session.cookie } });
  assert.ok(page.ok && (await page.text()).includes('id="root"'), '登录后没有返回网页应用');

  const key = 'sk-smoke-' + randomBytes(16).toString('hex');
  await api('/api/connections', 'POST', { id: 'smoke', name: '冒烟连接', kind: 'chat-completions', baseUrl: 'https://api.example.invalid/v1' });
  await api('/api/connections/smoke/secret', 'PUT', { value: key });
  const saved = (await api('/api/secrets')).smoke?.hint;
  assert.ok(saved?.includes(key.slice(-4)) && !saved.includes(key), '网页保存的 API Key 应只显示末四位');

  // The session is signed with the master key in /data. It stays valid after a restart only
  // if the key file and database persisted in the volume.
  docker('restart', name);
  base = await healthy();
  api = client(base, session);
  assert.equal((await api('/api/secrets')).smoke?.hint, saved, '重启后保存的 API Key 丢失');
  assert.equal((await api('/api/connections/smoke')).credentialRef, 'secret:smoke');

  assert.equal(docker('exec', name, 'id', '-u'), '1000', '服务应以 node 用户运行');
  for (const cli of ['claude', 'codex'])
    assert.match(docker('exec', name, cli, '--version'), /\d+\.\d+/u, cli + ' 没有装进镜像');

  console.log('镜像冒烟通过：健康检查、登录页与密码登录、网页应用、API Key 加密保存且重启后保留、非 root 运行、内置 Claude Code 与 Codex。');
} catch (error) {
  try { console.error(docker('logs', '--tail', '80', name)); } catch { /* The container never started. */ }
  throw error;
} finally {
  try { docker('rm', '--force', '--volumes', name); } catch { /* Nothing to remove. */ }
}
