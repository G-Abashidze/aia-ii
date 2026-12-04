import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AiaError, type SecretStore } from '../contracts';
import { SerialQueue, writeFileAtomic } from './atomicWrite';

export const SECRETS_FILE = 'secrets.json';

/** The subset of Electron's `safeStorage` the store needs (injected for tests). */
export interface SecretCrypto {
  isAvailable(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(data: Buffer): string;
}

interface SecretsFile {
  version: 1;
  /** provider id -> base64 of the OS-encrypted secret */
  secrets: Record<string, string>;
}

/**
 * API keys in `<dir>/secrets.json`, each value encrypted with the injected crypto
 * (Electron safeStorage / DPAPI) and stored as base64. When encryption is not
 * available, secrets live in memory only and the file is never written.
 * Must only be used after `app.whenReady()` (safeStorage requirement); the file
 * is read lazily on first access.
 */
export class FileSecretStore implements SecretStore {
  readonly file: string;
  private readonly crypto: SecretCrypto;
  private encrypted: Record<string, string> | null = null;
  private readonly memory = new Map<string, string>();
  private readonly queue = new SerialQueue();
  private persistent: boolean | null = null;

  constructor(dir: string, crypto: SecretCrypto) {
    this.file = join(dir, SECRETS_FILE);
    this.crypto = crypto;
  }

  isPersistent(): boolean {
    if (this.persistent === null) {
      try {
        this.persistent = this.crypto.isAvailable();
      } catch {
        this.persistent = false;
      }
    }
    return this.persistent;
  }

  private loadEncrypted(): Record<string, string> {
    if (this.encrypted) return this.encrypted;
    const result: Record<string, string> = {};
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<SecretsFile> | null;
      const secrets = parsed && typeof parsed === 'object' ? parsed.secrets : undefined;
      if (secrets && typeof secrets === 'object') {
        for (const [id, value] of Object.entries(secrets)) {
          if (typeof value === 'string' && value) result[id] = value;
        }
      }
    } catch {
      // missing or corrupt file -> no stored secrets
    }
    this.encrypted = result;
    return result;
  }

  get(id: string): string | null {
    const cached = this.memory.get(id);
    if (cached !== undefined) return cached;
    if (!this.isPersistent()) return null;
    const value = this.loadEncrypted()[id];
    if (!value) return null;
    try {
      const plain = this.crypto.decrypt(Buffer.from(value, 'base64'));
      this.memory.set(id, plain);
      return plain;
    } catch (err) {
      console.warn(`[secrets] could not decrypt secret for ${id}:`, (err as Error).message);
      return null;
    }
  }

  async set(id: string, secret: string): Promise<void> {
    this.memory.set(id, secret);
    if (!this.isPersistent()) return;
    let encoded: string;
    try {
      encoded = this.crypto.encrypt(secret).toString('base64');
    } catch (err) {
      throw new AiaError({ code: 'storage', message: `Could not encrypt the secret: ${(err as Error).message}` });
    }
    this.loadEncrypted()[id] = encoded;
    await this.persist();
  }

  async delete(id: string): Promise<void> {
    this.memory.delete(id);
    if (!this.isPersistent()) return;
    const map = this.loadEncrypted();
    if (!(id in map)) return;
    delete map[id];
    await this.persist();
  }

  private async persist(): Promise<void> {
    const data: SecretsFile = { version: 1, secrets: { ...this.loadEncrypted() } };
    const json = JSON.stringify(data, null, 2);
    try {
      await this.queue.run('secrets', () => writeFileAtomic(this.file, json));
    } catch (err) {
      throw new AiaError({ code: 'storage', message: `Could not save secrets: ${(err as Error).message}` });
    }
  }
}
