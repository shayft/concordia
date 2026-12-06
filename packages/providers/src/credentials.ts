import type { CredentialReader } from './model-types.ts';

const service = 'Concordia';
const namespace = 'keychain:';

const keychainPattern = /^keychain:[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const environmentPattern = /^env:[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const secretPattern = /^secret:[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;

/**
 * Three reference forms, none of which embeds the secret itself:
 * - `keychain:<id>`: the OS credential store of the account running the server;
 * - `env:<NAME>`: an environment variable of the server process (containers);
 * - `secret:<id>`: a key entered in the web UI, encrypted in the data directory.
 */
export function isCredentialReference(value: string): boolean {
  return keychainPattern.test(value) || environmentPattern.test(value) || secretPattern.test(value);
}

/** Only these messages may leave the backend. Native errors can contain private data. */
export class CredentialError extends Error {}

/** Decrypts a key entered in the web UI, from the data directory of one server. */
export type SecretResolver = (id: string) => string | undefined;

function account(reference: string): string {
  if (!keychainPattern.test(reference)) {
    throw new CredentialError('凭据引用格式无效。请使用 keychain:连接标识。');
  }
  return reference.slice(namespace.length);
}

async function openEntry(id: string) {
  const { AsyncEntry } = await import('@napi-rs/keyring');
  // This option is ignored on Windows and macOS. On Linux it disables keyutils fallback.
  return new AsyncEntry(service, id, { linux: { store: 'secret-service' } });
}

function storeError(): CredentialError {
  return new CredentialError('无法访问系统凭据存储。请检查当前登录会话和钥匙串解锁状态。');
}

function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CredentialError('凭据读取已取消。');
}

/**
 * Reads `keychain:` and `env:` references. A `secret:` reference belongs to the data directory
 * of one server; read it with that server's `credentialReader`.
 */
export function readCredential(reference: string, signal?: AbortSignal): Promise<string> {
  return read(reference, signal);
}

/**
 * A reader bound to one server's encrypted store. Each server in a process keeps its own,
 * so a server never decrypts web-entered keys with another server's master key.
 */
export function credentialReader(resolveSecret: SecretResolver): CredentialReader {
  return (reference, signal) => read(reference, signal, resolveSecret);
}

async function read(reference: string, signal?: AbortSignal, resolveSecret?: SecretResolver): Promise<string> {
  checkCancelled(signal);
  if (environmentPattern.test(reference)) {
    const value = process.env[reference.slice('env:'.length)];
    if (!value) throw new CredentialError('服务进程的环境变量中没有这个密钥。');
    return value;
  }
  if (secretPattern.test(reference)) {
    let value: string | undefined;
    try { value = resolveSecret?.(reference.slice('secret:'.length)); }
    catch { throw new CredentialError('无法解密已保存的密钥。请检查数据目录的主密钥。'); }
    if (!value) throw new CredentialError('此连接还没有保存密钥。请在连接设置中填写。');
    return value;
  }
  const id = account(reference);
  let value: string | null;
  try {
    const entry = await openEntry(id);
    checkCancelled(signal);
    value = await entry.getPassword(signal);
  } catch {
    checkCancelled(signal);
    throw storeError();
  }
  // A native unlock prompt can outlive cancellation. Discard its late result.
  checkCancelled(signal);
  if (!value) throw new CredentialError('系统凭据存储中没有这个条目。请先运行 pnpm credential:set。');
  return value;
}

export async function storeCredential(reference: string, value: string): Promise<void> {
  const id = account(reference);
  if (!/^[!-~]+$/u.test(value)) {
    throw new CredentialError('网关密钥须为非空可见 ASCII 字符，且不含空格或换行。');
  }
  try {
    const entry = await openEntry(id);
    await entry.setPassword(value);
  } catch {
    throw storeError();
  }
}
