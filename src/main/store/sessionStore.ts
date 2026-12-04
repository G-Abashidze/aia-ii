import { readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChatMessage, Session, SessionMeta } from '@shared/types';
import { AiaError, type SessionStore } from '../contracts';
import { SerialQueue, writeFileAtomic } from './atomicWrite';

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function isValidSessionId(id: string): boolean {
  return ID_RE.test(id);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** Fills in missing fields of a session read from disk; null when it is unusable. */
export function normalizeSession(raw: unknown): Session | null {
  if (!isObject(raw) || typeof raw['id'] !== 'string' || !isValidSessionId(raw['id'])) return null;
  if (typeof raw['projectPath'] !== 'string') return null;
  const messages = Array.isArray(raw['messages'])
    ? (raw['messages'].filter(
        (m) => isObject(m) && typeof m['id'] === 'string' && (m['role'] === 'user' || m['role'] === 'assistant' || m['role'] === 'tool'),
      ) as ChatMessage[])
    : [];
  const usage = isObject(raw['usage']) ? raw['usage'] : {};
  const model = isObject(raw['model']) && typeof raw['model']['providerId'] === 'string' && typeof raw['model']['modelId'] === 'string'
    ? { providerId: raw['model']['providerId'], modelId: raw['model']['modelId'] }
    : null;
  const createdAt = num(raw['createdAt'], 0);
  return {
    id: raw['id'],
    title: typeof raw['title'] === 'string' ? raw['title'] : '',
    projectPath: raw['projectPath'],
    createdAt,
    updatedAt: num(raw['updatedAt'], createdAt),
    model,
    messageCount: messages.length,
    messages,
    todos: Array.isArray(raw['todos']) ? (raw['todos'] as Session['todos']) : [],
    permissionMode: raw['permissionMode'] === 'accept_edits' ? 'accept_edits' : 'ask',
    commandRules: Array.isArray(raw['commandRules']) ? (raw['commandRules'] as Session['commandRules']) : [],
    usage: {
      inputTokens: num(usage['inputTokens'], 0),
      outputTokens: num(usage['outputTokens'], 0),
      cacheReadTokens: num(usage['cacheReadTokens'], 0),
      cacheWriteTokens: num(usage['cacheWriteTokens'], 0),
    },
    contextTokens: typeof raw['contextTokens'] === 'number' ? raw['contextTokens'] : null,
  };
}

export function sessionMeta(s: Session): SessionMeta {
  return {
    id: s.id,
    title: s.title,
    projectPath: s.projectPath,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    model: s.model,
    messageCount: s.messages.length,
  };
}

/** One JSON file per session in `<dir>/sessions/<id>.json`. */
export class FileSessionStore implements SessionStore {
  readonly dir: string;
  private readonly queue = new SerialQueue();

  constructor(dir: string) {
    this.dir = join(dir, 'sessions');
  }

  private fileFor(id: string): string {
    if (!isValidSessionId(id)) throw new AiaError({ code: 'invalid_input', message: `Invalid session id: ${id}` });
    return join(this.dir, `${id}.json`);
  }

  async list(): Promise<SessionMeta[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const metas: SessionMeta[] = [];
    await Promise.all(
      names
        .filter((n) => n.endsWith('.json') && isValidSessionId(n.slice(0, -5)))
        .map(async (name) => {
          const id = name.slice(0, -5);
          await this.queue.idle(id);
          const session = await this.readFile(join(this.dir, name));
          if (session && session.id === id) metas.push(sessionMeta(session));
        }),
    );
    metas.sort((a, b) => b.updatedAt - a.updatedAt);
    return metas;
  }

  private async readFile(file: string): Promise<Session | null> {
    try {
      const text = await readFile(file, 'utf8');
      return normalizeSession(JSON.parse(text.replace(/^﻿/, '')));
    } catch {
      return null;
    }
  }

  async load(id: string): Promise<Session | null> {
    if (!isValidSessionId(id)) return null;
    await this.queue.idle(id);
    const session = await this.readFile(this.fileFor(id));
    return session && session.id === id ? session : null;
  }

  save(session: Session): Promise<void> {
    const file = this.fileFor(session.id);
    // Serialize now so later in-memory mutations cannot leak into this write.
    const json = JSON.stringify({ ...session, messageCount: session.messages.length });
    return this.queue.run(session.id, async () => {
      try {
        await writeFileAtomic(file, json);
      } catch (err) {
        throw new AiaError({ code: 'storage', message: `Could not save session: ${(err as Error).message}` });
      }
    });
  }

  remove(id: string): Promise<void> {
    const file = this.fileFor(id);
    return this.queue.run(id, async () => {
      try {
        await unlink(file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new AiaError({ code: 'storage', message: `Could not delete session: ${(err as Error).message}` });
        }
      }
    });
  }

  /** Waits for all queued writes. */
  flush(): Promise<void> {
    return this.queue.idle();
  }
}
