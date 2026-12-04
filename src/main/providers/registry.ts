/**
 * ProviderRegistry: configured providers -> ChatProvider adapters, CRUD with
 * keys in the SecretStore, connection tests, model fetching, local detection.
 */
import { randomUUID } from 'node:crypto';
import { PROVIDER_PRESETS } from '@shared/presets';
import type {
  ConnectionTestResult,
  LocalServerInfo,
  ModelInfo,
  ProviderConfig,
  ProviderInput,
  ProviderKind,
  ProviderPresetId,
  ToolMode,
} from '@shared/types';
import { AiaError } from '../contracts';
import type { ChatProvider, ProviderRegistry, SecretStore, SettingsStore } from '../contracts';
import { createAnthropicProvider } from './anthropic';
import { toErrorInfo } from './errors';
import { createOllamaProvider, normalizeOllamaTags } from './ollama';
import { createOpenAIProvider, normalizeOpenAIModels } from './openai';
import { withAutoToolFallback, withPromptTools } from './promptTools';
import { joinUrl, withTimeout } from './util';

export interface ProviderRegistryDeps {
  settings: SettingsStore;
  secrets: SecretStore;
  fetch?: typeof fetch;
}

const TEST_TIMEOUT_MS = 10_000;
const FETCH_MODELS_TIMEOUT_MS = 30_000;
const DETECT_TIMEOUT_MS = 1_500;

export const OLLAMA_DEFAULT_URL = 'http://localhost:11434';
export const LMSTUDIO_DEFAULT_URL = 'http://localhost:1234/v1';

export function keyHint(key: string): string {
  return `…${key.slice(-4)}`;
}

interface AdapterSpec {
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string | null;
  contextLength?: number | null;
  models?: ModelInfo[];
}

/** Merges fetched models with manual ones (manual entries not in the fetched list are kept). */
export function mergeModels(fetched: ModelInfo[], existing: ModelInfo[]): ModelInfo[] {
  const out: ModelInfo[] = fetched.map((m) => ({ ...m, source: 'fetched' as const }));
  const ids = new Set(out.map((m) => m.id));
  for (const m of existing) {
    if (m.source === 'manual' && !ids.has(m.id)) {
      out.push(m);
      ids.add(m.id);
    }
  }
  return out;
}

export function createProviderRegistry(deps: ProviderRegistryDeps): ProviderRegistry {
  const { settings, secrets } = deps;
  const doFetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
  /** provider+model pairs that rejected native tools (auto mode). */
  const promptModeMemory = new Set<string>();

  const providers = (): ProviderConfig[] => settings.get().providers ?? [];
  const find = (id: string): ProviderConfig | null => providers().find((p) => p.id === id) ?? null;

  function buildAdapter(spec: AdapterSpec): ChatProvider {
    switch (spec.kind) {
      case 'anthropic': {
        const models = spec.models ?? [];
        return createAnthropicProvider({
          apiKey: spec.apiKey,
          baseUrl: spec.baseUrl || PROVIDER_PRESETS.anthropic.baseUrl,
          fetch: doFetch,
          getModelInfo: (id) => models.find((m) => m.id === id),
        });
      }
      case 'ollama':
        return createOllamaProvider({
          baseUrl: spec.baseUrl || OLLAMA_DEFAULT_URL,
          apiKey: spec.apiKey,
          contextLength: spec.contextLength ?? null,
          fetch: doFetch,
        });
      case 'openai':
      default:
        return createOpenAIProvider({ baseUrl: spec.baseUrl, apiKey: spec.apiKey, fetch: doFetch });
    }
  }

  function resolveKind(preset: ProviderPresetId, kind: ProviderKind | undefined, fallback?: ProviderKind): ProviderKind {
    if (preset === 'custom') return kind ?? fallback ?? PROVIDER_PRESETS.custom.kind;
    return PROVIDER_PRESETS[preset].kind;
  }

  function wrapToolMode(provider: ChatProvider, id: string, mode: ToolMode): ChatProvider {
    if (mode === 'prompt') return withPromptTools(provider);
    if (mode === 'auto') return withAutoToolFallback(provider, { keyPrefix: id, memory: promptModeMemory });
    return provider;
  }

  return {
    get(providerId) {
      const config = find(providerId);
      if (!config) throw new AiaError({ code: 'no_provider', message: `Provider ${providerId} is not configured` });
      const preset = PROVIDER_PRESETS[config.preset] ?? PROVIDER_PRESETS.custom;
      const apiKey = secrets.get(config.id);
      if (preset.requiresApiKey && !apiKey) {
        throw new AiaError({ code: 'no_api_key', message: `No API key stored for ${config.name}` });
      }
      const adapter = buildAdapter({
        kind: config.kind,
        baseUrl: config.baseUrl,
        apiKey,
        contextLength: config.contextLength,
        models: config.models,
      });
      return wrapToolMode(adapter, config.id, config.toolMode ?? 'auto');
    },

    getConfig(providerId) {
      return find(providerId);
    },

    async save(input) {
      const preset = PROVIDER_PRESETS[input.preset];
      if (!preset) throw new AiaError({ code: 'invalid_input', message: `Unknown provider preset: ${input.preset}` });
      const existing = input.id ? find(input.id) : null;
      if (input.id && !existing) throw new AiaError({ code: 'no_provider', message: `Provider ${input.id} not found` });
      const id = existing?.id ?? randomUUID();
      const baseUrl = (input.baseUrl ?? '').trim() || preset.baseUrl;
      if (!baseUrl) throw new AiaError({ code: 'invalid_input', message: 'A base URL is required' });
      try {
        new URL(baseUrl);
      } catch {
        throw new AiaError({ code: 'invalid_input', message: `Invalid base URL: ${baseUrl}` });
      }
      const name = (input.name ?? '').trim() || preset.name;

      if (input.apiKey !== undefined) {
        const key = input.apiKey?.trim() ?? '';
        if (key) await secrets.set(id, key);
        else await secrets.delete(id);
      }
      const storedKey = secrets.get(id);

      let models: ModelInfo[];
      if (input.models) {
        const manual = input.models.map((m) => ({ ...m, source: 'manual' as const }));
        const fetched = (existing?.models ?? []).filter((m) => m.source === 'fetched');
        const ids = new Set(manual.map((m) => m.id));
        models = [...fetched.filter((m) => !ids.has(m.id)), ...manual];
      } else if (existing) {
        models = existing.models;
      } else {
        models = preset.suggestedModels.map((mid) => ({ id: mid, source: 'suggested' as const }));
      }

      const config: ProviderConfig = {
        id,
        preset: input.preset,
        kind: resolveKind(input.preset, input.kind, existing?.kind),
        name,
        baseUrl,
        hasApiKey: !!storedKey,
        apiKeyHint: storedKey ? keyHint(storedKey) : null,
        models,
        modelsFetchedAt: existing?.modelsFetchedAt ?? null,
        toolMode: input.toolMode ?? existing?.toolMode ?? 'auto',
        contextLength: input.contextLength !== undefined ? input.contextLength : (existing?.contextLength ?? null),
        createdAt: existing?.createdAt ?? Date.now(),
      };
      // Tool mode or endpoint changes invalidate remembered fallbacks.
      if (existing && (existing.baseUrl !== config.baseUrl || existing.toolMode !== config.toolMode)) {
        for (const k of [...promptModeMemory]) if (k.startsWith(`${id}\u0000`)) promptModeMemory.delete(k);
      }
      const list = providers();
      const next = existing ? list.map((p) => (p.id === id ? config : p)) : [...list, config];
      await settings.update({ providers: next });
      return config;
    },

    async remove(providerId) {
      const current = settings.get();
      const next = (current.providers ?? []).filter((p) => p.id !== providerId);
      await secrets.delete(providerId);
      const patch: { providers: ProviderConfig[]; defaultModel?: null } = { providers: next };
      if (current.defaultModel?.providerId === providerId) patch.defaultModel = null;
      await settings.update(patch);
      for (const k of [...promptModeMemory]) if (k.startsWith(`${providerId}\u0000`)) promptModeMemory.delete(k);
    },

    async test(input) {
      const started = Date.now();
      const result = (r: Omit<ConnectionTestResult, 'latencyMs'>): ConnectionTestResult => ({
        ...r,
        latencyMs: Date.now() - started,
      });
      try {
        const preset = PROVIDER_PRESETS[input.preset] ?? PROVIDER_PRESETS.custom;
        const existing = input.id ? find(input.id) : null;
        const apiKey =
          input.apiKey !== undefined ? input.apiKey?.trim() || null : input.id ? secrets.get(input.id) : null;
        if (preset.requiresApiKey && !apiKey) {
          return result({ ok: false, models: [], error: { code: 'no_api_key', message: 'An API key is required' } });
        }
        const baseUrl = (input.baseUrl ?? '').trim() || preset.baseUrl;
        if (!baseUrl) {
          return result({ ok: false, models: [], error: { code: 'invalid_input', message: 'A base URL is required' } });
        }
        const adapter = buildAdapter({
          kind: resolveKind(input.preset, input.kind, existing?.kind),
          baseUrl,
          apiKey,
        });
        try {
          const models = await adapter.listModels(withTimeout(undefined, TEST_TIMEOUT_MS));
          return result({ ok: true, models });
        } catch (err) {
          const info = toErrorInfo(err, baseUrl);
          // Custom servers without a model listing endpoint still count as reachable.
          if (input.preset === 'custom' && info.status === 404 && info.code === 'not_found') {
            return result({ ok: true, models: [] });
          }
          return result({ ok: false, models: [], error: info });
        }
      } catch (err) {
        return result({ ok: false, models: [], error: toErrorInfo(err) });
      }
    },

    async fetchModels(providerId) {
      const config = find(providerId);
      if (!config) throw new AiaError({ code: 'no_provider', message: `Provider ${providerId} is not configured` });
      const preset = PROVIDER_PRESETS[config.preset] ?? PROVIDER_PRESETS.custom;
      const apiKey = secrets.get(config.id);
      if (preset.requiresApiKey && !apiKey) {
        throw new AiaError({ code: 'no_api_key', message: `No API key stored for ${config.name}` });
      }
      const adapter = buildAdapter({ kind: config.kind, baseUrl: config.baseUrl, apiKey });
      let fetched: ModelInfo[];
      try {
        fetched = await adapter.listModels(withTimeout(undefined, FETCH_MODELS_TIMEOUT_MS));
      } catch (err) {
        throw err instanceof AiaError ? err : new AiaError(toErrorInfo(err, config.baseUrl));
      }
      const merged = mergeModels(fetched, config.models);
      // Re-read: settings may have changed while we were waiting.
      const latest = find(providerId);
      if (latest) {
        const updated: ProviderConfig = { ...latest, models: mergeModels(fetched, latest.models), modelsFetchedAt: Date.now() };
        await settings.update({ providers: providers().map((p) => (p.id === providerId ? updated : p)) });
        return updated.models;
      }
      return merged;
    },

    async detectLocal() {
      const getJson = async (url: string): Promise<unknown> => {
        const res = await doFetch(url, { signal: withTimeout(undefined, DETECT_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      };
      const probeOllama = async (): Promise<LocalServerInfo | null> => {
        try {
          const tags = await getJson(joinUrl(OLLAMA_DEFAULT_URL, 'api/tags'));
          const info: LocalServerInfo = {
            preset: 'ollama',
            baseUrl: OLLAMA_DEFAULT_URL,
            models: normalizeOllamaTags(tags),
          };
          try {
            const v = (await getJson(joinUrl(OLLAMA_DEFAULT_URL, 'api/version'))) as { version?: unknown };
            if (typeof v?.version === 'string') info.version = v.version;
          } catch {
            /* version is optional */
          }
          return info;
        } catch {
          return null;
        }
      };
      const probeLmStudio = async (): Promise<LocalServerInfo | null> => {
        try {
          const body = await getJson(joinUrl(LMSTUDIO_DEFAULT_URL, 'models'));
          return { preset: 'lmstudio', baseUrl: LMSTUDIO_DEFAULT_URL, models: normalizeOpenAIModels(body) };
        } catch {
          return null;
        }
      };
      const results = await Promise.all([probeOllama(), probeLmStudio()]);
      return results.filter((r): r is LocalServerInfo => r !== null);
    },
  };
}
