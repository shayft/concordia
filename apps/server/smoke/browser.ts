import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { BrowserContext } from 'playwright-core';
import { startLocalServer } from '../src/local-server.ts';
import { fakeGateway } from '../test/fake-team.ts';

/** What the loopback planner returns: two members and a two-step task chain. */
const smokePlan = {
  title: '开业营销方案',
  acceptance: ['包含目标客群', '包含内容日历'],
  team: [
    { id: 'researcher', name: '调研员', duty: '分析客群', systemPrompt: '你负责调研客群。', connection: 'local-gw' },
    { id: 'writer', name: '撰稿人', duty: '撰写方案', systemPrompt: '你负责撰写方案。', connection: 'local-gw' },
  ],
  deliverables: [{ id: 'insights', title: '客群洞察' }, { id: 'plan-doc', title: '营销方案' }],
  tasks: [
    { id: 'research', title: '客群调研', description: '调研周边客群', owner: 'researcher', produces: ['insights'] },
    { id: 'write', title: '撰写方案', description: '根据洞察撰写方案', owner: 'writer', consumes: ['insights'], produces: ['plan-doc'] },
  ],
};

async function browserExecutable() {
  const explicit = process.env.BROWSER_EXECUTABLE;
  if (explicit && !isAbsolute(explicit)) throw new Error('使用绝对路径');
  const candidates = explicit
    ? [explicit]
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : process.platform === 'win32'
        ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
            .filter((dir): dir is string => Boolean(dir))
            .map((dir) => join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'))
        : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // A runner can have both Chrome and Chromium installed at different paths.
    }
  }
  throw new Error('找不到 Chrome 或 Chromium');
}

let phase = '查找浏览器（可用 BROWSER_EXECUTABLE 指定绝对路径）';
async function smoke() {
  const executablePath = await browserExecutable();
  const root = await mkdtemp(join(tmpdir(), 'concordia-browser-'));
  let service: Awaited<ReturnType<typeof startLocalServer>> | undefined;
  let remote: Awaited<ReturnType<typeof startLocalServer>> | undefined;
  let context: BrowserContext | undefined;
  const gateway = await fakeGateway({ plan: JSON.stringify(smokePlan) });
  try {
    phase = '从正式构建产物启动服务（需先运行 pnpm build）';
    service = await startLocalServer(undefined, join(root, 'data'));
    // Driver debug output may include navigation URLs. This test reports fixed milestones only.
    delete process.env.DEBUG;
    delete process.env.PWDEBUG;
    const { chromium } = await import('playwright-core');
    phase = '启动启用原生沙箱的 Chrome';
    context = await chromium.launchPersistentContext(join(root, 'profile'), {
      chromiumSandbox: true,
      executablePath,
      headless: true,
      timeout: 20_000,
    });
    context.setDefaultTimeout(15_000);
    const page = context.pages()[0] ?? (await context.newPage());
    const mutations: string[] = [];
    let scriptErrors = 0,
      httpFailures = 0,
      consoleErrors = 0;
    const origin = new URL(service.launchUrl).origin;
    page.on('pageerror', () => scriptErrors++);
    page.on('response', (response) => {
      const url = new URL(response.url());
      // Chrome can request an optional site icon even when the document has no icon link.
      if (url.origin === origin && url.pathname !== '/favicon.ico' && response.status() >= 400)
        httpFailures++;
    });
    page.on('console', (message) => {
      if (message.type() === 'error' && message.location().url !== origin + '/favicon.ico') consoleErrors++;
    });
    page.on('request', (request) => {
      if (request.method() === 'POST') mutations.push(new URL(request.url()).pathname);
    });
    phase = '用一次性链接建立会话并连接事件流';
    await page.goto(service.launchUrl, { waitUntil: 'commit' });
    await page.getByRole('heading', { name: '新需求', exact: true }).waitFor();
    await page.getByText('实时更新已连接', { exact: true }).waitFor();
    assert.equal(new URL(page.url()).hash, '');
    phase = '同一浏览器重开启动链接，从空状态用键盘去添加连接并后退';
    await page.goto(service.launchUrl, { waitUntil: 'commit' });
    const entry = page.getByRole('button', { name: '添加连接', exact: true });
    await entry.focus();
    await entry.press('Enter');
    async function focusedPage(title: string) {
      await page.getByRole('heading', { name: title, exact: true, level: 1 }).waitFor();
      await page.waitForFunction(
        (name) =>
          document.title === name + ' · Concordia' &&
          document.activeElement?.tagName === 'H1' &&
          document.activeElement.textContent === name,
        title,
      );
    }
    await focusedPage('连接与成员');
    await page.goBack({ waitUntil: 'commit' });
    await focusedPage('新需求');
    phase = '在连接表单填写地址、API Key 和模型 ID';
    await page.getByRole('link', { name: '连接与成员', exact: true }).click();
    await page.getByRole('button', { name: '＋ 添加连接', exact: true }).click();
    const connectionForm = page.getByRole('dialog', { name: '添加连接', exact: true });
    await connectionForm.getByLabel('显示名称').fill('本机网关');
    await connectionForm.getByLabel('标识（英文、数字或连字符）').fill('local-gw');
    await connectionForm.getByLabel('API 地址').fill(gateway.baseUrl);
    await connectionForm.getByLabel('API Key').fill('sk-smoke-test-0001');
    await connectionForm.getByLabel('模型 ID').fill('local-test');
    await connectionForm.getByRole('button', { name: '保存连接' }).click();
    await page.getByText('Key …0001', { exact: true }).waitFor();
    assert.equal(await page.getByText('sk-smoke-test-0001').count(), 0);
    phase = '把回环模型切换为 JSON 动作通道';
    await page.getByRole('button', { name: /^模型/ }).click();
    await page.getByRole('button', { name: '编辑', exact: true }).click();
    const modelForm = page.getByRole('dialog', { name: '编辑模型', exact: true });
    await modelForm.locator('summary').filter({ hasText: '高级调用参数' }).click();
    await modelForm.getByLabel('动作通道').selectOption('json');
    await modelForm.getByRole('button', { name: '保存模型' }).click();
    await modelForm.waitFor({ state: 'hidden' });
    phase = '输入需求并生成方案';
    await page.getByRole('link', { name: '新需求', exact: true }).click();
    await page.getByLabel('需求描述').fill('为社区咖啡馆写一份开业营销方案');
    await page.getByRole('button', { name: '生成方案', exact: true }).click();
    await page.locator('.team-card').filter({ hasText: '调研员' }).waitFor();
    await page.getByText('需要 客群洞察', { exact: true }).waitFor();
    await page.locator('.readiness li.ok').filter({ hasText: '本机网关' }).waitFor();
    assert.ok(!mutations.some((path) => path.endsWith('/start')));
    phase = '点一次开始执行，全部任务自动派发并验收';
    await page.getByRole('button', { name: '开始执行', exact: true }).click();
    await focusedPage('协作任务板');
    await page.locator('.lane.done .card').nth(1).waitFor();
    assert.equal(await page.locator('.card').count(), 2);
    phase = '从交付成果打开最终交付物';
    const results = page.locator('.panel.results');
    await results.getByText('营销方案 · v1', { exact: true }).waitFor();
    await results.getByRole('button', { name: '查看', exact: true }).click();
    const deliverable = page.getByRole('dialog', { name: '交付物版本', exact: true });
    await deliverable.getByText('交付 · plan-doc', { exact: true }).waitFor();
    await deliverable.getByRole('button', { name: '关闭', exact: true }).click();
    phase = '切换活动页并刷新，核对持久化的提交事件';
    await page.getByRole('link', { name: '活动记录', exact: true }).click();
    const submitted = page.locator('summary').filter({ hasText: 'execution.submitted' }).first();
    await submitted.waitFor();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await submitted.waitFor();
    await page.getByText('实时更新已连接', { exact: true }).waitFor();
    phase = '检查页面异常、HTTP 状态及实际提交的操作';
    assert.equal(scriptErrors, 0);
    assert.equal(consoleErrors, 0);
    assert.equal(httpFailures, 0);
    assert.deepEqual(mutations.map((path) => path.replace(/\/api\/autoplan\/[^/]+\//, '/api/autoplan/:id/')), [
      '/session',
      '/api/connections',
      '/api/models',
      '/api/autoplan',
      '/api/autoplan/:id/readiness',
      '/api/autoplan/:id/start',
    ]);
    phase = '服务器模式：未登录跳转登录页，密码登录后进入新需求，退出后回到登录页';
    remote = await startLocalServer(undefined, join(root, 'remote'), { password: 'smoke-password-1', host: '127.0.0.1', port: 0 });
    const login = await context.newPage();
    await login.goto(remote.url + '/', { waitUntil: 'commit' });
    await login.getByRole('heading', { name: '登录 Concordia', exact: true }).waitFor();
    await login.getByLabel('访问密码').fill('wrong password');
    await login.getByRole('button', { name: '登录', exact: true }).click();
    await login.getByText('密码不正确。', { exact: true }).waitFor();
    await login.getByLabel('访问密码').fill('smoke-password-1');
    await login.getByRole('button', { name: '登录', exact: true }).click();
    await login.getByRole('heading', { name: '新需求', exact: true }).waitFor();
    await login.getByText('服务器模式').waitFor();
    await login.getByRole('button', { name: '退出登录', exact: true }).click();
    await login.getByRole('heading', { name: '登录 Concordia', exact: true }).waitFor();
  } finally {
    try {
      await context?.close();
    } finally {
      try {
        await service?.close();
        await remote?.close();
        await gateway.close();
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    }
  }
}

try {
  await smoke();
  process.stdout.write(
    '浏览器冒烟通过：一次性会话和再次打开、键盘切页与后退、网页填写 API Key 与模型、一句话生成方案、一键自动执行与验收、查看交付成果、刷新后的活动记录，以及服务器模式的密码登录与退出。\n',
  );
} catch (error) {
  // Launch and navigation errors can embed arguments, URLs or DOM text.
  const sandbox =
    phase === '启动启用原生沙箱的 Chrome' &&
    error instanceof Error &&
    /sandbox|namespace|operation not permitted/i.test(error.message);
  process.stderr.write(
    '浏览器冒烟失败：' + phase + (sandbox ? '。当前主机无法按原生沙箱启动浏览器。' : '。') + '\n',
  );
  process.exitCode = 1;
}
