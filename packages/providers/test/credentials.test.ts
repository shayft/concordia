import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { credentialReader, isCredentialReference, readCredential, storeCredential } from '../src/credentials.js';

const store = vi.hoisted(() => ({
  open: vi.fn(),
  read: vi.fn<(signal?: AbortSignal) => Promise<string | null>>(),
  write: vi.fn<(value: string) => Promise<void>>(),
}));

vi.mock('@napi-rs/keyring', () => ({
  AsyncEntry: class {
    constructor(...args: unknown[]) { store.open(...args); }
    getPassword = store.read;
    setPassword = store.write;
  },
}));

const reference = 'keychain:my_openai_gateway';

describe('系统凭据引用', () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it('以同一服务、条目和固定的系统存储读取和写入', async () => {
    const marker = randomUUID();
    store.read.mockResolvedValue(marker);
    await storeCredential(reference, marker);
    expect(store.write).toHaveBeenCalledWith(marker);
    expect(await readCredential(reference)).toBe(marker);
    expect(store.open.mock.calls).toEqual(Array(2).fill([
      'Concordia', 'my_openai_gateway', { linux: { store: 'secret-service' } },
    ]));
  });

  it('在打开系统存储前拒绝无效引用和非法输入', async () => {
    expect(isCredentialReference(reference)).toBe(true);
    for (const invalid of ['keychain:', 'wrong:ref', 'keychain:a/b', 'keychain:a\nb']) {
      await expect(readCredential(invalid)).rejects.toThrow('引用格式无效');
    }
    for (const invalid of ['', 'a b', '\r\n']) {
      await expect(storeCredential(reference, invalid)).rejects.toThrow('非空可见');
    }
    expect(store.open).not.toHaveBeenCalled();
  });

  it('条目缺失或后端不可用时只给出固定诊断', async () => {
    store.read.mockResolvedValueOnce(null);
    await expect(readCredential(reference)).rejects.toThrow('没有这个条目');
    store.read.mockRejectedValueOnce(new Error(randomUUID()));
    await expect(readCredential(reference)).rejects.toThrow(/^无法访问系统凭据存储。请检查当前登录会话和钥匙串解锁状态。$/u);
    store.write.mockRejectedValueOnce(new Error(randomUUID()));
    await expect(storeCredential(reference, randomUUID())).rejects.toThrow(/^无法访问系统凭据存储。请检查当前登录会话和钥匙串解锁状态。$/u);
  });

  it('取消后忽略系统解锁返回的结果', async () => {
    const controller = new AbortController();
    store.read.mockImplementationOnce(async (signal) => {
      expect(signal).toBe(controller.signal);
      controller.abort();
      return randomUUID();
    });
    await expect(readCredential(reference, controller.signal)).rejects.toThrow('已取消');
    await expect(readCredential(reference, controller.signal)).rejects.toThrow('已取消');
    expect(store.open).toHaveBeenCalledTimes(1);
  });
});

describe('服务器部署的凭据引用', () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it('env: 从服务进程环境读取，缺失时给出固定诊断，不触碰系统钥匙串', async () => {
    const name = 'CONCORDIA_TEST_KEY_' + randomUUID().slice(0, 8).toUpperCase().replaceAll('-', '_');
    expect(isCredentialReference('env:' + name)).toBe(true);
    expect(isCredentialReference('env:1BAD')).toBe(false);
    await expect(readCredential('env:' + name)).rejects.toThrow('环境变量中没有这个密钥');
    vi.stubEnv(name, 'sk-from-env');
    try { expect(await readCredential('env:' + name)).toBe('sk-from-env'); }
    finally { vi.unstubAllEnvs(); }
    expect(store.open).not.toHaveBeenCalled();
  });

  it('secret: 只由所属服务的读取器解密，同一进程里的读取器互不影响', async () => {
    expect(isCredentialReference('secret:gateway')).toBe(true);
    await expect(readCredential('secret:gateway')).rejects.toThrow('还没有保存密钥');
    const first = credentialReader(id => (id === 'gateway' ? 'sk-from-first' : undefined));
    const second = credentialReader(id => (id === 'gateway' ? 'sk-from-second' : undefined));
    expect(await first('secret:gateway')).toBe('sk-from-first');
    expect(await second('secret:gateway')).toBe('sk-from-second');
    expect(await first('secret:gateway')).toBe('sk-from-first');
    await expect(first('secret:other')).rejects.toThrow('还没有保存密钥');
    await expect(readCredential('secret:gateway')).rejects.toThrow('还没有保存密钥');
    const damaged = credentialReader(() => { throw new Error('bad tag'); });
    await expect(damaged('secret:gateway')).rejects.toThrow(/^无法解密已保存的密钥。请检查数据目录的主密钥。$/u);
    expect(store.open).not.toHaveBeenCalled();
  });
});
