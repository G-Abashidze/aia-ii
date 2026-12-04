import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { COMPACT_THRESHOLD_DEFAULT, COMPACT_THRESHOLD_MAX, COMPACT_THRESHOLD_MIN } from '@shared/compaction';
import type { Language, ProviderConfig, Settings } from '@shared/types';
import { AiaError, type SettingsStore } from '../contracts';
import { SerialQueue, writeFileAtomic } from './atomicWrite';

export const SETTINGS_FILE = 'settings.json';

export function languageFromLocale(locale: string | undefined | null): Language {
  return locale && locale.toLowerCase().startsWith('ka') ? 'ka' : 'en';
}

export function defaultSettings(locale?: string | null): Settings {
  return {
    schemaVersion: 1,
    language: languageFromLocale(locale),
    theme: 'system',
    providers: [],
    defaultModel: null,
    shell: 'auto',
    commandTimeoutSec: 120,
    maxSteps: 50,
    defaultPermissionMode: 'ask',
    customInstructions: '',
    autoCompact: true,
    compactThresholdPct: COMPACT_THRESHOLD_DEFAULT,
    recentProjects: [],
    lastProjectPath: null,
    onboarded: false,
  };
}

// --------------------------------------------------------------------------
// Tolerant schemas: every field is validated on its own, so one bad value
// falls back to its default instead of throwing the whole file away.
// --------------------------------------------------------------------------

const modelRefSchema = z.object({ providerId: z.string().min(1), modelId: z.string().min(1) });

const modelInfoSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  supportsTools: z.boolean().optional(),
  source: z.enum(['fetched', 'manual', 'suggested']).catch('manual'),
});

const providerSchema = z.object({
  id: z.string().min(1),
  preset: z.enum(['anthropic', 'openai', 'openrouter', 'ollama', 'lmstudio', 'gemini', 'groq', 'deepseek', 'mistral', 'xai', 'custom']),
  kind: z.enum(['anthropic', 'openai', 'ollama']),
  name: z.string(),
  baseUrl: z.string(),
  hasApiKey: z.boolean().catch(false),
  apiKeyHint: z.string().nullable().catch(null),
  models: z
    .array(z.unknown())
    .catch([])
    .transform((items) => items.flatMap((m) => {
      const r = modelInfoSchema.safeParse(m);
      return r.success ? [r.data] : [];
    })),
  modelsFetchedAt: z.number().nullable().catch(null),
  toolMode: z.enum(['auto', 'native', 'prompt']).catch('auto'),
  contextLength: z.number().int().positive().nullable().catch(null),
  createdAt: z.number().catch(0),
});

const fieldSchemas = {
  language: z.enum(['en', 'ka']),
  theme: z.enum(['system', 'light', 'dark']),
  defaultModel: modelRefSchema.nullable(),
  shell: z.enum(['auto', 'powershell', 'pwsh', 'cmd', 'gitbash']),
  commandTimeoutSec: z.number().int().min(1).max(86_400),
  maxSteps: z.number().int().min(1).max(10_000),
  defaultPermissionMode: z.enum(['ask', 'accept_edits']),
  customInstructions: z.string(),
  autoCompact: z.boolean(),
  compactThresholdPct: z.number().int().min(COMPACT_THRESHOLD_MIN).max(COMPACT_THRESHOLD_MAX),
  recentProjects: z.array(z.string()).transform((a) => a.slice(0, 10)),
  lastProjectPath: z.string().nullable(),
  onboarded: z.boolean(),
} satisfies { [K in keyof Settings]?: z.ZodType };

/** Turns anything read from disk into valid Settings (unknown keys dropped). */
export function normalizeSettings(raw: unknown, locale?: string | null, base?: Settings): Settings {
  const result = base ? structuredClone(base) : defaultSettings(locale);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  const obj = raw as Record<string, unknown>;
  const out = result as unknown as Record<string, unknown>;
  for (const [key, schema] of Object.entries(fieldSchemas)) {
    if (!(key in obj)) continue;
    const parsed = (schema as z.ZodType).safeParse(obj[key]);
    if (parsed.success) out[key] = parsed.data;
  }
  if (Array.isArray(obj['providers'])) {
    const seen = new Set<string>();
    const providers: ProviderConfig[] = [];
    for (const item of obj['providers']) {
      const parsed = providerSchema.safeParse(item);
      if (parsed.success && !seen.has(parsed.data.id)) {
        seen.add(parsed.data.id);
        providers.push(parsed.data as ProviderConfig);
      }
    }
    result.providers = providers;
  }
  // Future schema versions would be migrated here; v1 is the only one so far.
  result.schemaVersion = 1;
  return result;
}

export interface FileSettingsStoreOptions {
  /** OS locale used to choose the default language (e.g. "ka-GE"). */
  locale?: string | null;
}

/** Settings persisted as `<dir>/settings.json`. Loaded synchronously on construction. */
export class FileSettingsStore implements SettingsStore {
  readonly file: string;
  private settings: Settings;
  private readonly listeners = new Set<(settings: Settings) => void>();
  private readonly queue = new SerialQueue();
  private readonly locale: string | null;

  constructor(dir: string, options: FileSettingsStoreOptions = {}) {
    this.file = join(dir, SETTINGS_FILE);
    this.locale = options.locale ?? null;
    this.settings = this.load();
  }

  private load(): Settings {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch {
      return defaultSettings(this.locale);
    }
    try {
      return normalizeSettings(JSON.parse(text.replace(/^﻿/, '')), this.locale);
    } catch (err) {
      console.warn(`[settings] ${this.file} is corrupt, using defaults:`, err);
      return defaultSettings(this.locale);
    }
  }

  get(): Settings {
    return structuredClone(this.settings);
  }

  async update(patch: Partial<Settings>): Promise<Settings> {
    // Invalid values in the patch are ignored (the current value is kept).
    const merged = normalizeSettings({ ...this.settings, ...structuredClone(patch) }, this.locale, this.settings);
    this.settings = merged;
    const json = JSON.stringify(merged, null, 2);
    try {
      await this.queue.run('settings', () => writeFileAtomic(this.file, json));
    } catch (err) {
      throw new AiaError({ code: 'storage', message: `Could not save settings: ${(err as Error).message}` });
    }
    const snapshot = this.get();
    for (const listener of [...this.listeners]) {
      try {
        listener(structuredClone(snapshot));
      } catch (err) {
        console.error('[settings] listener failed', err);
      }
    }
    return snapshot;
  }

  onChange(listener: (settings: Settings) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Waits for queued writes (tests, shutdown). */
  flush(): Promise<void> {
    return this.queue.idle();
  }
}
