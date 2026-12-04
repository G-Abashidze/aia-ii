import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Session } from '@shared/types';
import { FileSecretStore, type SecretCrypto } from './secretStore';
import { FileSessionStore } from './sessionStore';
import { defaultSettings, FileSettingsStore } from './settingsStore';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aia-store-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function makeSession(id: string, updatedAt: number, extra: Partial<Session> = {}): Session {
  return {
    id,
    title: `t-${id}`,
    projectPath: 'C:\\proj',
    createdAt: 1,
    updatedAt,
    model: null,
    messageCount: 0,
    messages: [],
    todos: [],
    permissionMode: 'ask',
    commandRules: [],
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    contextTokens: null,
    ...extra,
  };
}

describe('FileSettingsStore', () => {
  it('uses defaults and picks the language from the locale', () => {
    expect(new FileSettingsStore(dir, { locale: 'ka-GE' }).get().language).toBe('ka');
    const s = new FileSettingsStore(dir, { locale: 'en-US' }).get();
    expect(s).toEqual(defaultSettings('en-US'));
    expect(s).toMatchObject({ theme: 'system', shell: 'auto', commandTimeoutSec: 120, maxSteps: 50, defaultPermissionMode: 'ask' });
  });

  it('round-trips updates and notifies listeners', async () => {
    const store = new FileSettingsStore(dir);
    const seen: number[] = [];
    const off = store.onChange((s) => seen.push(s.maxSteps));
    await store.update({ maxSteps: 7, theme: 'dark', defaultModel: { providerId: 'p', modelId: 'm' } });
    off();
    await store.update({ maxSteps: 8 });
    expect(seen).toEqual([7]);
    await store.update({ maxSteps: -5 } as never);
    expect(store.get().maxSteps).toBe(8);
    const reloaded = new FileSettingsStore(dir).get();
    expect(reloaded.maxSteps).toBe(8);
    expect(reloaded.theme).toBe('dark');
    expect(reloaded.defaultModel).toEqual({ providerId: 'p', modelId: 'm' });
  });

  it('tolerates a corrupt file and invalid fields', async () => {
    await writeFile(join(dir, 'settings.json'), '{ not json');
    expect(new FileSettingsStore(dir).get()).toEqual(defaultSettings());
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({ theme: 'purple', maxSteps: 12, providers: [{ bogus: true }, { id: 'a', preset: 'ollama', kind: 'ollama', name: 'O', baseUrl: 'http://x', models: [{ id: 'm', source: 'manual' }, 5] }] }),
    );
    const s = new FileSettingsStore(dir).get();
    expect(s.theme).toBe('system');
    expect(s.maxSteps).toBe(12);
    expect(s.providers).toHaveLength(1);
    expect(s.providers[0]?.models).toEqual([{ id: 'm', source: 'manual' }]);
  });

  it('adds compaction defaults to old settings files and validates the threshold', async () => {
    // A settings file written before compaction existed.
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ schemaVersion: 1, language: 'ka', maxSteps: 9, onboarded: true }));
    const store = new FileSettingsStore(dir);
    expect(store.get()).toMatchObject({ language: 'ka', maxSteps: 9, autoCompact: true, compactThresholdPct: 80 });
    await store.update({ autoCompact: false, compactThresholdPct: 70 });
    await store.update({ compactThresholdPct: 120 } as never);
    await store.update({ compactThresholdPct: 10 } as never);
    expect(new FileSettingsStore(dir).get()).toMatchObject({ autoCompact: false, compactThresholdPct: 70 });
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ autoCompact: 'yes', compactThresholdPct: 'many' }));
    expect(new FileSettingsStore(dir).get()).toMatchObject({ autoCompact: true, compactThresholdPct: 80 });
  });

  it('writes atomically (no temp files left, valid JSON)', async () => {
    const store = new FileSettingsStore(dir);
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.update({ maxSteps: i + 1 })));
    const files = await readdir(dir);
    expect(files).toEqual(['settings.json']);
    expect(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).maxSteps).toBe(20);
  });
});

const fakeCrypto = (available: boolean): SecretCrypto => ({
  isAvailable: () => available,
  encrypt: (plain) => Buffer.from(`enc:${[...plain].reverse().join('')}`),
  decrypt: (data) => {
    const s = data.toString();
    if (!s.startsWith('enc:')) throw new Error('bad');
    return [...s.slice(4)].reverse().join('');
  },
});

describe('FileSecretStore', () => {
  it('encrypts at rest and round-trips', async () => {
    const store = new FileSecretStore(dir, fakeCrypto(true));
    expect(store.isPersistent()).toBe(true);
    await store.set('p1', 'sk-secret-123');
    const raw = await readFile(join(dir, 'secrets.json'), 'utf8');
    expect(raw).not.toContain('sk-secret-123');
    const again = new FileSecretStore(dir, fakeCrypto(true));
    expect(again.get('p1')).toBe('sk-secret-123');
    await again.delete('p1');
    expect(new FileSecretStore(dir, fakeCrypto(true)).get('p1')).toBeNull();
  });

  it('keeps secrets in memory only when encryption is unavailable', async () => {
    const store = new FileSecretStore(dir, fakeCrypto(false));
    expect(store.isPersistent()).toBe(false);
    await store.set('p1', 'sk-plain');
    expect(store.get('p1')).toBe('sk-plain');
    expect(await readdir(dir)).toEqual([]);
    expect(new FileSecretStore(dir, fakeCrypto(false)).get('p1')).toBeNull();
  });

  it('tolerates corrupt files and undecryptable values', async () => {
    await writeFile(join(dir, 'secrets.json'), 'garbage');
    expect(new FileSecretStore(dir, fakeCrypto(true)).get('x')).toBeNull();
    await writeFile(join(dir, 'secrets.json'), JSON.stringify({ version: 1, secrets: { x: Buffer.from('nope').toString('base64') } }));
    expect(new FileSecretStore(dir, fakeCrypto(true)).get('x')).toBeNull();
  });
});

describe('FileSessionStore', () => {
  it('round-trips and lists sorted by updatedAt desc, skipping corrupt files', async () => {
    const store = new FileSessionStore(dir);
    await store.save(makeSession('a', 10));
    await store.save(makeSession('b', 30));
    await store.save(makeSession('c', 20, { messages: [{ id: 'm', role: 'user', createdAt: 1, text: 'hi' }] }));
    await writeFile(join(dir, 'sessions', 'broken.json'), '{');
    const metas = await store.list();
    expect(metas.map((m) => m.id)).toEqual(['b', 'c', 'a']);
    expect(metas[1]?.messageCount).toBe(1);
    const c = await store.load('c');
    expect(c?.messages).toHaveLength(1);
    expect(await store.load('broken')).toBeNull();
    expect(await store.load('missing')).toBeNull();
    expect(await store.load('../evil')).toBeNull();
  });

  it('serializes saves per session (last write wins, no temp files)', async () => {
    const store = new FileSessionStore(dir);
    const s = makeSession('x', 1);
    const saves: Promise<void>[] = [];
    for (let i = 0; i < 25; i++) {
      s.title = `v${i}`;
      saves.push(store.save(s));
    }
    await Promise.all(saves);
    expect((await store.load('x'))?.title).toBe('v24');
    expect(await readdir(join(dir, 'sessions'))).toEqual(['x.json']);
  });

  it('keeps compaction summaries and still loads sessions written before compaction existed', async () => {
    const store = new FileSessionStore(dir);
    const messages: Session['messages'] = [
      { id: 'u1', role: 'user', createdAt: 1, text: 'old request' },
      {
        id: 's1',
        role: 'user',
        createdAt: 2,
        text: 'summary text',
        kind: 'summary',
        compaction: { trigger: 'manual', tokensBefore: 900, tokensAfter: 120, summarizedCount: 1, lastMessageId: 'u2' },
      },
      { id: 'u2', role: 'user', createdAt: 3, text: 'new request' },
    ];
    await store.save(makeSession('cmp', 5, { messages, contextTokens: 120 }));
    const loaded = await store.load('cmp');
    expect(loaded?.messages).toEqual(messages);
    expect(loaded?.contextTokens).toBe(120);

    // Legacy file: no contextTokens, no summaries, a legacy summary without compaction info.
    await writeFile(
      join(dir, 'sessions', 'legacy.json'),
      JSON.stringify({
        id: 'legacy',
        projectPath: 'C:\\proj',
        createdAt: 1,
        messages: [
          { id: 'a', role: 'user', createdAt: 1, text: 'hello' },
          { id: 'b', role: 'user', createdAt: 2, text: 'older summary', kind: 'summary' },
        ],
      }),
    );
    const legacy = await store.load('legacy');
    expect(legacy?.messages).toHaveLength(2);
    expect(legacy?.contextTokens).toBeNull();
  });

  it('removes sessions', async () => {
    const store = new FileSessionStore(dir);
    await store.save(makeSession('x', 1));
    await store.remove('x');
    await store.remove('x');
    expect(await store.list()).toEqual([]);
  });

  it('returns [] when the folder does not exist', async () => {
    await mkdir(join(dir, 'other'));
    expect(await new FileSessionStore(join(dir, 'other')).list()).toEqual([]);
  });
});
