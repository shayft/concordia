import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { healthResponseSchema } from '@concordia/protocol';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { registerApplication } from './application.ts';

const webDirectory = fileURLToPath(new URL('../../web/dist/', import.meta.url));
const proofHeader = 'x-concordia-session';

const bootstrapScript = `
const token = location.hash.slice(1);
history.replaceState(null, '', '/launch');
const message = document.querySelector('p');
const key = 'concordia.session';
const reopen = '请回到已经打开的 Concordia 窗口。如需新会话，先在原窗口结束正在运行的任务，再在服务终端按 Ctrl+C，运行 pnpm serve 并打开新链接。';
async function verify(proof) {
  const response = await fetch('/api/health', {
    headers: { 'x-concordia-session': proof },
    credentials: 'same-origin', cache: 'no-store', redirect: 'error',
  });
  if (response.ok) { location.replace('/'); return true; }
  if (response.status !== 401 && response.status !== 403) throw new Error('health');
  return false;
}
async function openConcordia() {
  let previous;
  try { previous = localStorage.getItem(key); }
  catch {
    message.textContent = '浏览器阻止了本机站点读取存储。请允许本机站点存储，然后重新打开终端中的完整链接。';
    return;
  }
  if (previous && await verify(previous)) return;
  if (!token) {
    message.textContent = '此页缺少有效会话。首次使用时，请打开终端显示的完整启动链接。' + reopen;
    return;
  }
  // Detect a storage restriction before exchanging the one-use token.
  try {
    localStorage.setItem('concordia.storage-check', '1');
    localStorage.removeItem('concordia.storage-check');
  } catch {
    message.textContent = '浏览器阻止了本机站点写入存储。请允许本机站点存储，然后重新打开终端中的完整链接。';
    return;
  }
  const response = await fetch('/session', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    body: JSON.stringify({ token }),
  });
  if (response.status === 401) {
    // Another tab can finish the same exchange while this page loads.
    const current = localStorage.getItem(key);
    if (current && current !== previous && await verify(current)) return;
    message.textContent = '该一次性链接已使用或已失效。' + reopen;
    return;
  }
  const proof = response.headers.get('x-concordia-session');
  if (!response.ok || !proof) throw new Error('session');
  try { localStorage.setItem(key, proof); }
  catch {
    message.textContent = '链接已兑换，但浏览器未能保存会话。请允许本机站点存储并检查剩余空间。' + reopen;
    return;
  }
  if (!await verify(proof)) message.textContent = '浏览器未建立会话。请允许此站点使用 Cookie 和本地存储。' + reopen;
}
openConcordia().catch(() => {
  message.textContent = '无法访问本地服务。请检查启动服务的终端，使用仍在运行的实例地址。';
});
`;
const bootstrapHtml = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>打开 Concordia</title>
<p role="status">正在打开 Concordia…</p><script>${bootstrapScript}</script></html>`;
const loginScript = `
const form = document.querySelector('form');
const input = document.querySelector('input');
const message = document.querySelector('[role=status]');
const button = document.querySelector('button');
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  button.disabled = true;
  message.textContent = '正在登录…';
  try {
    const response = await fetch('/session', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      body: JSON.stringify({ password: input.value }),
    });
    const proof = response.headers.get('x-concordia-session');
    if (response.ok && proof) {
      localStorage.setItem('concordia.session', proof);
      location.replace('/');
      return;
    }
    message.textContent = response.status === 429 ? '尝试次数过多，请稍后再试。' : '密码不正确。';
  } catch {
    message.textContent = '无法连接服务，请检查网络后重试。';
  }
  button.disabled = false;
  input.select();
});
`;
const loginHtml = (stylesheet: string | undefined) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>登录 · Concordia</title>
${stylesheet ? `<link rel="stylesheet" href="${stylesheet}">` : ''}</head><body>
<main class="fatal"><form class="fatal-card login-card">
<svg class="logo" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="9" class="logo-tile"/><circle cx="12.5" cy="16" r="6.2" class="logo-ring"/><circle cx="19.5" cy="16" r="6.2" class="logo-ring alt"/></svg>
<h1>登录 Concordia</h1>
<label class="field" for="password"><span>访问密码</span><input id="password" name="password" type="password" autocomplete="current-password" required autofocus></label>
<p role="status" class="help"></p>
<button class="primary" type="submit">登录</button>
</form></main><script>${loginScript}</script></body></html>`;
const scriptHash = (script: string) => "'sha256-" + createHash('sha256').update(script).digest('base64') + "'";
const policy = `default-src 'none'; script-src 'self' ${scriptHash(bootstrapScript)} ${scriptHash(loginScript)}; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

function matches(received: unknown, expected: string | undefined): boolean {
  if (typeof received !== 'string' || expected === undefined ||
    received.length !== expected.length || !/^[A-Za-z0-9_-]+$/.test(received)) return false;
  return timingSafeEqual(Buffer.from(received), Buffer.from(expected));
}

function sessionCookie(header: string | undefined, cookieName: string): string | undefined {
  const prefix = cookieName + '=';
  const entries = header?.split(';').map(part => part.trim()).filter(part => part.startsWith(prefix));
  if (entries?.length === 1) return entries[0].slice(prefix.length);
}

async function loadWebFiles(directory: string) {
  const index = join(directory, 'index.html');
  const assets = join(directory, 'assets');
  if (!(await lstat(directory)).isDirectory() || !(await lstat(index)).isFile() ||
      !(await lstat(assets)).isDirectory()) throw new Error('缺少 Web 构建产物。');
  const files = new Map<string, { type: string; content: Buffer }>();
  files.set('/', { type: 'text/html; charset=utf-8', content: await readFile(index) });
  for (const entry of await readdir(assets, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[\w.-]+\.(css|js)$/.test(entry.name)) continue;
    const type = entry.name.endsWith('.css') ? 'text/css' : 'text/javascript';
    files.set('/assets/' + entry.name, { type, content: await readFile(join(assets, entry.name)) });
  }
  return files;
}

export interface ServerOptions {
  /** Address to listen on. Local mode always uses the loopback interface. */
  host?: string;
  port?: number;
  /** Enables server mode: a password login instead of a one-time launch link. */
  password?: string;
  /** The address users type, e.g. https://concordia.example.com, when behind a reverse proxy. */
  publicOrigin?: string;
}

const serverCookie = 'concordia_session';
const sessionDays = 30;

/** Signed, stateless sessions: they survive restarts and end when the password or master key changes. */
function sessionSigner(masterKey: Buffer, password: string) {
  const key = createHmac('sha256', masterKey).update('session:').update(createHash('sha256').update(password).digest()).digest();
  const sign = (value: string) => createHmac('sha256', key).update(value).digest('base64url');
  return {
    issue() {
      const payload = Buffer.from(JSON.stringify({ exp: Date.now() + sessionDays * 86_400_000, n: randomBytes(12).toString('base64url') })).toString('base64url');
      const token = payload + '.' + sign(payload);
      return { token, proof: sign('proof:' + token) };
    },
    verify(token: string | undefined, proof?: unknown) {
      if (!token || token.length > 512 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return false;
      const [payload, signature] = token.split('.');
      if (!matches(signature, sign(payload))) return false;
      try {
        const { exp } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: unknown };
        if (typeof exp !== 'number' || exp < Date.now()) return false;
      } catch { return false; }
      return proof === undefined || matches(proof, sign('proof:' + token));
    },
  };
}

/** Exponential lockout per client address after repeated wrong passwords. */
function loginThrottle() {
  const failures = new Map<string, { count: number; until: number }>();
  return {
    blocked(address: string) { return (failures.get(address)?.until ?? 0) > Date.now(); },
    failed(address: string) {
      const entry = failures.get(address) ?? { count: 0, until: 0 };
      entry.count++;
      if (entry.count >= 5) entry.until = Date.now() + Math.min(300_000, 1000 * 2 ** (entry.count - 5));
      failures.set(address, entry);
      if (failures.size > 10_000) failures.delete(failures.keys().next().value!);
    },
    succeeded(address: string) { failures.delete(address); },
  };
}

/**
 * Browsers and fetch clients open spare connections before they need them. Node counts a
 * connection that has not sent its first request as busy, and `server.close()` stops the
 * header timeout that would end it, so shutdown would wait until the client gives it up.
 * Drop such connections once closing starts; requests already in progress still finish.
 */
function dropUnusedConnectionsOnClose(app: FastifyInstance) {
  const unused = new Set<Socket>();
  let closing = false;
  app.server.on('connection', (socket: Socket) => {
    if (closing) return void socket.destroy();
    unused.add(socket);
    socket.once('close', () => unused.delete(socket));
  });
  app.server.on('request', (request: IncomingMessage) => unused.delete(request.socket));
  app.addHook('preClose', async () => {
    closing = true;
    for (const socket of unused) socket.destroy();
  });
}

export async function startLocalServer(directory = webDirectory, dataDirectory?: string, options: ServerOptions = {}) {
  const files = await loadWebFiles(directory);
  const serverMode = options.password !== undefined;
  if (serverMode && (!dataDirectory || options.password!.length < 8)) throw new Error('服务器模式需要数据目录和至少 8 个字符的访问密码。');
  const publicOrigin = options.publicOrigin ? new URL(options.publicOrigin).origin : undefined;
  // Forwarded headers count only from proxies on this host or a private network (Docker, LAN).
  const app = Fastify({ logger: false, bodyLimit: 256 * 1024, trustProxy: serverMode ? 'loopback, linklocal, uniquelocal' : false });
  dropUnusedConnectionsOnClose(app);
  let launchToken: string | undefined = randomBytes(32).toString('base64url');
  const session = randomBytes(32).toString('base64url');
  // Cookies on loopback are shared across ports. Static assets use an instance-specific
  // cookie; application data additionally requires a proof held by this browser origin.
  const cookieName = serverMode ? serverCookie : 'concordia_' + randomBytes(12).toString('hex');
  const proof = randomBytes(32).toString('base64url');
  let sessionHost: string | undefined;
  let signer: ReturnType<typeof sessionSigner> | undefined;
  const throttle = loginThrottle();
  const stylesheet = [...files.keys()].find(name => name.endsWith('.css'));
  const sameOrigin = (origin: string | undefined, host: string | undefined) =>
    origin === 'http://' + host || (serverMode && (origin === 'https://' + host || (publicOrigin !== undefined && origin === publicOrigin)));
  const secure = (request: FastifyRequest) => serverMode && (request.protocol === 'https' || publicOrigin?.startsWith('https:') === true);

  app.addHook('onRequest', async (request, reply) => {
    reply.headers({
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'content-security-policy': policy,
      'x-content-type-options': 'nosniff',
    });
    const address = app.server.address();
    const host = request.headers.host;
    if (request.raw.headersDistinct.host?.length !== 1 || !address || typeof address === 'string' ||
        (!serverMode && host !== '127.0.0.1:' + address.port && host !== 'localhost:' + address.port)) {
      return reply.code(403).send();
    }

    const isRead = request.method === 'GET' || request.method === 'HEAD';
    const origin = request.headers.origin;
    const mcp = request.method === 'POST' && /^\/mcp\/[A-Za-z0-9_-]{1,96}$/.test(request.url);
    if (mcp) {
      if (origin !== undefined && !sameOrigin(origin, host)) return reply.code(403).send();
      // The handler verifies the bearer bound to this specific execution.
      return;
    }
    if ((!isRead || origin !== undefined) && !sameOrigin(origin, host)) {
      return reply.code(403).send();
    }
    if (serverMode) {
      const path = request.url.split('?')[0];
      if ((isRead && (path === '/login' || path === '/healthz' || path.startsWith('/assets/'))) ||
          (request.method === 'POST' && (path === '/session' || path === '/logout'))) return;
      const token = sessionCookie(request.headers.cookie, cookieName);
      const api = request.routeOptions.url?.startsWith('/api/');
      if (!signer?.verify(token, api ? request.headers[proofHeader] ?? '' : undefined)) {
        if (isRead && path === '/') return reply.redirect('/login');
        return reply.code(401).send({ error: '请先登录。', login: '/login' });
      }
      return;
    }
    if ((isRead && request.url === '/launch') ||
        (request.method === 'POST' && request.url === '/session')) return;
    if (host !== sessionHost || !matches(sessionCookie(request.headers.cookie, cookieName), session))
      return reply.code(401).send();
    if (request.routeOptions.url?.startsWith('/api/') && !matches(request.headers[proofHeader], proof))
      return reply.code(401).send();
  });

  app.setErrorHandler((error, _request, reply) => {
    const status = error instanceof Error && 'statusCode' in error ? error.statusCode : 500;
    return reply.code(typeof status === 'number' && status >= 400 && status < 600 ? status : 500).send();
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send());

  if (serverMode) {
    const expected = createHash('sha256').update(options.password!).digest();
    app.get('/login', async (_request, reply) => reply.type('text/html; charset=utf-8').send(loginHtml(stylesheet)));
    app.get('/healthz', async () => healthResponseSchema.parse({ status: 'ok' }));
    app.post<{ Body: { password?: unknown } | null }>('/session', async (request, reply) => {
      if (throttle.blocked(request.ip)) return reply.code(429).send();
      const given = request.body?.password;
      const ok = typeof given === 'string' && given.length <= 1024 &&
        timingSafeEqual(createHash('sha256').update(given).digest(), expected);
      if (!ok || !signer) {
        throttle.failed(request.ip);
        return reply.code(401).send();
      }
      throttle.succeeded(request.ip);
      const issued = signer.issue();
      return reply.header(proofHeader, issued.proof)
        .header('set-cookie', cookieName + '=' + issued.token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + sessionDays * 86_400 +
          (secure(request) ? '; Secure' : ''))
        .code(204).send();
    });
    app.post('/logout', async (request, reply) => reply
      .header('set-cookie', cookieName + '=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' + (secure(request) ? '; Secure' : ''))
      .code(204).send());
  } else {
    app.get('/launch', async (_request, reply) => reply.type('text/html; charset=utf-8').send(bootstrapHtml));
    app.post<{ Body: { token?: unknown } | null }>('/session', async (request, reply) => {
      if (!matches(request.body?.token, launchToken)) return reply.code(401).send();
      launchToken = undefined;
      sessionHost = request.headers.host;
      return reply.header(proofHeader, proof).header('set-cookie', cookieName + '=' + session + '; Path=/; HttpOnly; SameSite=Strict')
        .code(204).send();
    });
  }

  app.get('/api/health', async () => healthResponseSchema.parse({ status: 'ok' }));
  app.get('/api/server', async () => ({ mode: serverMode ? 'server' : 'local' }));
  for (const [route, file] of files) {
    app.get(route, async (_request, reply) => reply.type(file.type).send(file.content));
  }
  try {
    if (dataDirectory) {
      const registered = await registerApplication(app, dataDirectory);
      if (serverMode) signer = sessionSigner(registered.masterKey, options.password!);
    }
    const url = await app.listen({ host: serverMode ? options.host ?? '0.0.0.0' : '127.0.0.1', port: options.port ?? 0 });
    const address = app.server.address();
    const port = address && typeof address !== 'string' ? address.port : 0;
    return {
      launchUrl: serverMode ? (publicOrigin ?? 'http://localhost:' + port) + '/login' : url + '/launch#' + launchToken,
      /** Where this process actually listens, for clients on the same machine. */
      url: 'http://127.0.0.1:' + port,
      close: () => app.close(),
    };
  } catch (error) {
    await app.close();
    throw error;
  }
}
