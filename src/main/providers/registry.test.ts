import { afterEach, describe, expect, it } from 'vitest';
import type { Settings } from '@shared/types';
import type { SecretStore, SettingsStore } from '../contracts';
import { createProviderRegistry } from './registry';
import { startServer } from './testServer';
import type { TestServer } from './testServer';

function fakeSettings(): SettingsStore & { updates: number } {
  let s: Settings = {
    schemaVersion: 1,
    language: 'en',
    theme: 'system',
    providers: [],
    defaultModel: null,
    shell: 'auto',
    commandTimeoutSec: 120,
    maxSteps: 50,
    defaultPermissionMode: 'ask',
    customInstructions: '',
    autoCompact: true,
    compactThresholdPct: 80,
    recentProjects: [],
    lastProjectPath: null,
    onboarded: false,
  };
  const store = {
    updates: 0,
    get: () => s,
    async update(patch: Partial<Settings>) {
      store.updates++;
      s = { ...s, ...patch };
      return s;
    },
    onChange: () => () => {},
  };
  return store;
}

function fakeSecrets(): SecretStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    isPersistent: () => true,
    get: (id) => map.get(id) ?? null,
    async set(id, v) {
      map.set(id, v);
    },
    async delete(id) {
      map.delete(id);
    },
  };
}

let server: TestServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

describe('provider registry', () => {
  it('saves, updates keys, gets adapters and removes', async () => {
    const settings = fakeSettings();
    const secrets = fakeSecrets();
    const reg = createProviderRegistry({ settings, secrets });

    const cfg = await reg.save({ preset: 'anthropic', name: '', baseUrl: '', apiKey: 'sk-ant-abcd1234' });
    expect(cfg.kind).toBe('anthropic');
    expect(cfg.name).toBe('Anthropic');
    expect(cfg.baseUrl).toBe('https://api.anthropic.com');
    expect(cfg.hasApiKey).toBe(true);
    expect(cfg.apiKeyHint).toBe('…1234');
    expect(cfg.toolMode).toBe('auto');
    expect(cfg.models.map((m) => m.id)).toContain('claude-opus-5-5');
    expect(cfg.models.every((m) => m.source === 'suggested')).toBe(true);
    expect(JSON.stringify(settings.get())).not.toContain('sk-ant-abcd1234');
    expect(secrets.map.get(cfg.id)).toBe('sk-ant-abcd1234');
    expect(reg.getConfig(cfg.id)).toEqual(cfg);
    expect(typeof reg.get(cfg.id).chat).toBe('function');

    // undefined keeps the key
    const upd = await reg.save({ id: cfg.id, preset: 'anthropic', name: 'Mine', baseUrl: 'https://api.anthropic.com', toolMode: 'native' });
    expect(upd.hasApiKey).toBe(true);
    expect(upd.name).toBe('Mine');
    expect(upd.createdAt).toBe(cfg.createdAt);
    expect(settings.get().providers).toHaveLength(1);

    // null deletes the key -> get throws no_api_key
    await reg.save({ id: cfg.id, preset: 'anthropic', name: 'Mine', baseUrl: 'https://api.anthropic.com', apiKey: null });
    expect(() => reg.get(cfg.id)).toThrowError(expect.objectContaining({ info: expect.objectContaining({ code: 'no_api_key' }) }));
    expect(() => reg.get('nope')).toThrowError(expect.objectContaining({ info: expect.objectContaining({ code: 'no_provider' }) }));

    await settings.update({ defaultModel: { providerId: cfg.id, modelId: 'claude-opus-5-5' } });
    await reg.remove(cfg.id);
    expect(settings.get().providers).toHaveLength(0);
    expect(settings.get().defaultModel).toBeNull();
    expect(secrets.map.size).toBe(0);
  });

  it('local presets need no key; custom keeps its kind', async () => {
    const reg = createProviderRegistry({ settings: fakeSettings(), secrets: fakeSecrets() });
    const o = await reg.save({ preset: 'ollama', name: '', baseUrl: '' });
    expect(o.kind).toBe('ollama');
    expect(o.hasApiKey).toBe(false);
    expect(() => reg.get(o.id)).not.toThrow();
    const c = await reg.save({ preset: 'custom', kind: 'anthropic', name: 'Proxy', baseUrl: 'http://localhost:9999' });
    expect(c.kind).toBe('anthropic');
    await expect(reg.save({ preset: 'custom', name: 'x', baseUrl: '' })).rejects.toMatchObject({ info: { code: 'invalid_input' } });
  });

  it('tests a connection and fetches/merges models', async () => {
    server = await startServer((r, res) => {
      if (r.headers.authorization !== 'Bearer good') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'bad key' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] }));
    });
    const settings = fakeSettings();
    const reg = createProviderRegistry({ settings, secrets: fakeSecrets() });
    const base = `${server.url}/v1`;

    const bad = await reg.test({ preset: 'openai', name: 'x', baseUrl: base, apiKey: 'bad' });
    expect(bad.ok).toBe(false);
    expect(bad.error?.code).toBe('auth');

    const noKey = await reg.test({ preset: 'openai', name: 'x', baseUrl: base });
    expect(noKey.error?.code).toBe('no_api_key');

    const ok = await reg.test({ preset: 'openai', name: 'x', baseUrl: base, apiKey: 'good' });
    expect(ok.ok).toBe(true);
    expect(ok.models.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(ok.latencyMs).toBeGreaterThanOrEqual(0);

    const cfg = await reg.save({
      preset: 'openai',
      name: 'x',
      baseUrl: base,
      apiKey: 'good',
      models: [
        { id: 'manual-1', source: 'manual' },
        { id: 'm1', source: 'manual' },
      ],
    });
    // stored key is used when input.id is given and apiKey undefined
    expect((await reg.test({ id: cfg.id, preset: 'openai', name: 'x', baseUrl: base })).ok).toBe(true);

    const models = await reg.fetchModels(cfg.id);
    expect(models.map((m) => [m.id, m.source])).toEqual([
      ['m1', 'fetched'],
      ['m2', 'fetched'],
      ['manual-1', 'manual'],
    ]);
    const stored = reg.getConfig(cfg.id)!;
    expect(stored.models).toEqual(models);
    expect(stored.modelsFetchedAt).not.toBeNull();
  });

  it('test() never throws on network errors', async () => {
    const tmp = await startServer(() => {});
    const url = tmp.url;
    await tmp.close();
    const reg = createProviderRegistry({ settings: fakeSettings(), secrets: fakeSecrets() });
    const r = await reg.test({ preset: 'lmstudio', name: 'x', baseUrl: `${url}/v1` });
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('network');
  });

  it('detects local servers', async () => {
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === 'http://localhost:11434/api/tags')
        return Response.json({ models: [{ name: 'llama3:8b', model: 'llama3:8b' }] });
      if (url === 'http://localhost:11434/api/version') return Response.json({ version: '0.12.0' });
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const reg = createProviderRegistry({ settings: fakeSettings(), secrets: fakeSecrets(), fetch: fakeFetch });
    expect(await reg.detectLocal()).toEqual([
      { preset: 'ollama', baseUrl: 'http://localhost:11434', version: '0.12.0', models: [{ id: 'llama3:8b', source: 'fetched' }] },
    ]);
  });
});
