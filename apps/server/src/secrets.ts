import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { credentialReader, type CredentialReader } from '@concordia/providers';

const keyFile = 'secret.key';

/**
 * The 32-byte key that encrypts web-entered API keys and signs login sessions.
 * `CONCORDIA_SECRET_KEY` takes precedence (any string, hashed); otherwise the key is
 * generated once into the private data directory with owner-only permissions.
 */
export function loadMasterKey(directory: string, env: NodeJS.ProcessEnv = process.env): Buffer {
  const configured = env.CONCORDIA_SECRET_KEY;
  if (configured) {
    if (configured.length < 16) throw new Error('CONCORDIA_SECRET_KEY 至少需要 16 个字符。');
    return createHash('sha256').update(configured).digest();
  }
  const path = join(directory, keyFile);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    try { writeSync(fd, randomBytes(32)); }
    finally { closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size !== 32) throw new Error('数据目录中的主密钥文件无效。');
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) throw new Error('主密钥文件权限过宽，应仅限所有者读写。');
    const key = Buffer.alloc(32);
    if (readSync(fd, key, 0, 32, 0) !== 32) throw new Error('数据目录中的主密钥文件无效。');
    return key;
  } finally { closeSync(fd); }
}

const visible = /^[!-~]{1,4096}$/u;

/** API keys entered in the browser. Values never leave the server once stored. */
export class SecretStore {
  constructor(private db: DatabaseSync, private key: Buffer) {}

  set(id: string, value: string) {
    if (!visible.test(value)) throw new Error('密钥须为非空可见 ASCII 字符，且不含空格或换行。');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from('concordia-secret:' + id));
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    const hint = value.length > 8 ? '…' + value.slice(-4) : '已保存';
    this.db.prepare(`INSERT INTO secrets(id,iv,data,tag,hint,updated) VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET iv=excluded.iv,data=excluded.data,tag=excluded.tag,hint=excluded.hint,updated=excluded.updated`)
      .run(id, iv, data, cipher.getAuthTag(), hint, Date.now());
  }

  get(id: string): string | undefined {
    const row = this.db.prepare('SELECT iv,data,tag FROM secrets WHERE id=?').get(id) as
      { iv: Uint8Array; data: Uint8Array; tag: Uint8Array } | undefined;
    if (!row) return undefined;
    const decipher = createDecipheriv('aes-256-gcm', this.key, row.iv);
    decipher.setAAD(Buffer.from('concordia-secret:' + id));
    decipher.setAuthTag(row.tag);
    return Buffer.concat([decipher.update(row.data), decipher.final()]).toString('utf8');
  }

  delete(id: string) {
    this.db.prepare('DELETE FROM secrets WHERE id=?').run(id);
  }

  /** Non-secret summary for the UI: which connections have a stored key, and its last characters. */
  hints(): Record<string, { hint: string; updated: number }> {
    return Object.fromEntries(this.db.prepare('SELECT id,hint,updated FROM secrets ORDER BY id').all()
      .map(row => [String(row.id), { hint: String(row.hint), updated: Number(row.updated) }]));
  }

  /** Reads credential references for this data directory only. Pass it to whatever calls a model. */
  reader(): CredentialReader {
    return credentialReader(id => this.get(id));
  }
}
