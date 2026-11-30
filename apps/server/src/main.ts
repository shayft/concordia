import { PrivateDirectoryError } from '@concordia/store/private-directory';
import { LedgerRecoveryError } from './ledger-presence.ts';
import { WorkspaceRecoveryError } from './workspace-storage.ts';
import { defaultDataDirectory } from './data-directory.ts';
import { startLocalServer, type ServerOptions } from './local-server.ts';

/**
 * Local mode (default): loopback only, a one-time launch link printed to this terminal.
 * Server mode (CONCORDIA_PASSWORD set): listens on CONCORDIA_HOST:CONCORDIA_PORT with a password login,
 * for a remote machine or a container. Put HTTPS in front with a reverse proxy.
 */
function serverOptions(env: NodeJS.ProcessEnv): ServerOptions | undefined {
  const password = env.CONCORDIA_PASSWORD;
  if (!password) return undefined;
  const port = Number(env.CONCORDIA_PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('CONCORDIA_PORT 须为 1 到 65535 的端口号。');
  return { password, host: env.CONCORDIA_HOST ?? '0.0.0.0', port, publicOrigin: env.CONCORDIA_PUBLIC_URL || undefined };
}

function fail(error: unknown) {
  const diagnostic = error instanceof WorkspaceRecoveryError || error instanceof LedgerRecoveryError || error instanceof PrivateDirectoryError
    || (error instanceof Error && /^[一-鿿A-Z]/u.test(error.message) && /[一-鿿]/u.test(error.message))
    ? (error as Error).message : '请检查构建产物、数据目录是否可写且未被占用，以及监听地址和端口权限。';
  process.stderr.write('Concordia 服务未启动。' + diagnostic + '\n');
  process.exitCode = 1;
}

let server: ServerOptions | undefined;
try { server = serverOptions(process.env); } catch (error) { fail(error); }
if (process.exitCode) {
  // Invalid server configuration; already reported.
} else if (!server && !process.stdout.isTTY) {
  process.stderr.write('请在交互式终端运行 pnpm serve，以接收一次性启动链接；部署到服务器时请设置 CONCORDIA_PASSWORD。\n');
  process.exitCode = 1;
} else {
  try {
    const { launchUrl, close } = await startLocalServer(undefined, defaultDataDirectory(), server);
    process.stdout.write(server
      ? 'Concordia 服务器模式已启动，监听 ' + server.host + ':' + server.port + '。登录地址：' + launchUrl + '\n'
      : '请在本机浏览器打开本次启动链接：\n' + launchUrl + '\n');
    const shutdown = () => { void close(); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (error) {
    fail(error);
  }
}
