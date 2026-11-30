import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startLocalServer } from '../src/local-server.ts';

const password = 'correct horse battery';

describe('服务器模式：密码登录、可重启的会话和反向代理', () => {
  let root: string, web: string, data: string;
  let server: Awaited<ReturnType<typeof startLocalServer>> | undefined;
  let origin: string;

  async function start(options: Partial<Parameters<typeof startLocalServer>[2]> = {}) {
    server = await startLocalServer(web, data, { password, host: '127.0.0.1', port: 0, ...options });
    origin = server.url;
    return server;
  }
  async function login(secret = password, headers: Record<string, string> = {}) {
    return fetch(origin + '/session', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ password: secret }),
    });
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'concordia-server-mode-'));
    web = join(root, 'web');
    data = join(root, 'data');
    await mkdir(join(web, 'assets'), { recursive: true });
    await writeFile(join(web, 'index.html'), '<title>Concordia</title>');
    await writeFile(join(web, 'assets', 'index-test.css'), 'body{}');
  });
  afterEach(async () => {
    await server?.close();
    server = undefined;
    await rm(root, { recursive: true, force: true });
  });

  it('拒绝过短的密码或缺少数据目录', async () => {
    await expect(startLocalServer(web, data, { password: 'short' })).rejects.toThrow('至少 8 个字符');
    await expect(startLocalServer(web, undefined, { password })).rejects.toThrow('数据目录');
  });

  it('未登录时首页跳到登录页、接口返回登录地址；健康检查和静态资源公开', async () => {
    await start();
    const home = await fetch(origin + '/', { redirect: 'manual' });
    expect(home.status).toBe(302);
    expect(home.headers.get('location')).toBe('/login');
    const page = await fetch(origin + '/login');
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('访问密码');
    expect(html).toContain('/assets/index-test.css');
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self' 'sha256-");
    expect(await (await fetch(origin + '/api/board')).json()).toEqual({ error: '请先登录。', login: '/login' });
    expect((await fetch(origin + '/healthz')).status).toBe(200);
    expect((await fetch(origin + '/assets/index-test.css')).status).toBe(200);
  });

  it('密码正确后用 Cookie 和证明访问接口；会话在重启后仍有效，换密码后失效', async () => {
    await start();
    expect((await login('wrong password')).status).toBe(401);
    const ok = await login();
    expect(ok.status).toBe(204);
    const cookie = ok.headers.get('set-cookie')!;
    expect(cookie).toMatch(/^concordia_session=[\w-]+\.[\w-]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
    const proof = ok.headers.get('x-concordia-session')!;
    const headers = { cookie: cookie.split(';')[0], 'x-concordia-session': proof };
    expect((await fetch(origin + '/api/server', { headers })).status).toBe(200);
    expect(await (await fetch(origin + '/api/server', { headers })).json()).toEqual({ mode: 'server' });
    expect((await fetch(origin + '/api/server', { headers: { cookie: headers.cookie } })).status).toBe(401);
    expect((await fetch(origin + '/', { headers: { cookie: headers.cookie } })).status).toBe(200);

    await server!.close();
    await start();
    expect((await fetch(origin + '/api/workspaces', { headers })).status).toBe(200);
    await server!.close();
    server = await startLocalServer(web, data, { password: 'another long password', host: '127.0.0.1', port: 0 });
    origin = server.url;
    expect((await fetch(origin + '/api/workspaces', { headers })).status).toBe(401);
  });

  it('连续输错后暂时锁定，即使随后输入正确密码', async () => {
    await start();
    for (let i = 0; i < 5; i++) expect((await login('nope nope nope')).status).toBe(401);
    expect((await login()).status).toBe(429);
  });

  it('接受 HTTPS 反向代理的同源请求，拒绝其他来源；HTTPS 下 Cookie 带 Secure', async () => {
    await start({ publicOrigin: 'https://concordia.example.test' });
    expect(server!.launchUrl).toBe('https://concordia.example.test/login');
    const proxied = await fetch(origin + '/session', {
      method: 'POST',
      headers: { origin: 'https://concordia.example.test', 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    expect(proxied.status).toBe(204);
    expect(proxied.headers.get('set-cookie')).toContain('; Secure');
    const foreign = await fetch(origin + '/session', {
      method: 'POST',
      headers: { origin: 'https://evil.example.test', 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    expect(foreign.status).toBe(403);
  });
});
