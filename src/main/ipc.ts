import { app, dialog, ipcMain, shell, type BrowserWindow, type IpcMainInvokeEvent, type OpenDialogOptions } from 'electron';
import { z } from 'zod';
import { COMPACT_THRESHOLD_MAX, COMPACT_THRESHOLD_MIN } from '@shared/compaction';
import type { IpcEventMap, IpcInvokeChannel, IpcInvokeMap, IpcResult } from '@shared/ipc';
import type { ErrorInfo, ShellKind } from '@shared/types';
import { AiaError, type AgentService, type ProviderRegistry, type SecretStore, type SettingsStore } from './contracts';

export interface IpcDeps {
  settings: SettingsStore;
  secrets: SecretStore;
  providers: ProviderRegistry;
  agent: AgentService;
  getMainWindow(): BrowserWindow | null;
  detectShells(): ShellKind[];
}

// ------------------------------------------------------------------ schemas

const id = z.string().min(1).max(200);
const modelRef = z.object({ providerId: id, modelId: z.string().min(1).max(500) });
const permissionMode = z.enum(['ask', 'accept_edits']);
const commandRule = z.discriminatedUnion('type', [
  z.object({ type: z.literal('exact'), command: z.string().min(1).max(10_000) }),
  z.object({ type: z.literal('prefix'), prefix: z.string().min(1).max(10_000) }),
]);
const approvalDecision = z.discriminatedUnion('type', [
  z.object({ type: z.literal('allow') }),
  z.object({ type: z.literal('allow_always'), rule: commandRule.optional() }),
  z.object({ type: z.literal('deny'), reason: z.string().max(10_000).optional() }),
]);
const modelInfo = z.object({
  id: z.string().min(1).max(500),
  label: z.string().max(500).optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  supportsTools: z.boolean().optional(),
  source: z.enum(['fetched', 'manual', 'suggested']),
});
const providerInput = z.object({
  id: id.optional(),
  preset: z.enum(['anthropic', 'openai', 'openrouter', 'ollama', 'lmstudio', 'gemini', 'groq', 'deepseek', 'mistral', 'xai', 'custom']),
  kind: z.enum(['anthropic', 'openai', 'ollama']).optional(),
  name: z.string().max(200),
  baseUrl: z.string().max(2_000),
  apiKey: z.string().max(10_000).nullable().optional(),
  toolMode: z.enum(['auto', 'native', 'prompt']).optional(),
  contextLength: z.number().int().positive().max(10_000_000).nullable().optional(),
  models: z.array(modelInfo).max(5_000).optional(),
});
const settingsPatch = z.strictObject({
  language: z.enum(['en', 'ka']).optional(),
  theme: z.enum(['system', 'light', 'dark']).optional(),
  defaultModel: modelRef.nullable().optional(),
  shell: z.enum(['auto', 'powershell', 'pwsh', 'cmd', 'gitbash']).optional(),
  commandTimeoutSec: z.number().int().min(1).max(86_400).optional(),
  maxSteps: z.number().int().min(1).max(10_000).optional(),
  defaultPermissionMode: permissionMode.optional(),
  customInstructions: z.string().max(50_000).optional(),
  autoCompact: z.boolean().optional(),
  compactThresholdPct: z.number().int().min(COMPACT_THRESHOLD_MIN).max(COMPACT_THRESHOLD_MAX).optional(),
  lastProjectPath: z.string().max(4_096).nullable().optional(),
  onboarded: z.boolean().optional(),
});
const createSessionInput = z.object({ projectPath: z.string().min(1).max(4_096), model: modelRef.nullable().optional() });

type Args<K extends IpcInvokeChannel> = IpcInvokeMap[K]['args'];
type Result<K extends IpcInvokeChannel> = IpcInvokeMap[K]['result'];

interface Route<K extends IpcInvokeChannel> {
  args: z.ZodType<unknown[]>;
  run(...args: Args<K>): Promise<Result<K>> | Result<K>;
}

type Routes = { [K in IpcInvokeChannel]: Route<K> };

const PICK_FOLDER_TITLE = { en: 'Choose project folder', ka: 'აირჩიეთ პროექტის საქაღალდე' } as const;

export function toErrorInfo(err: unknown): ErrorInfo {
  if (err instanceof AiaError) return err.info;
  return { code: 'unknown', message: err instanceof Error ? err.message : String(err) };
}

function samePath(a: string, b: string): boolean {
  return a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();
}

/** Registers one handler per IpcInvokeMap channel. Returns an unregister function. */
export function registerIpc(deps: IpcDeps): () => void {
  const { settings, secrets, providers, agent } = deps;

  const routes: Routes = {
    'app:getInfo': {
      args: z.tuple([]),
      run: () => ({
        version: app.getVersion(),
        platform: process.platform,
        locale: app.getSystemLocale() || app.getLocale(),
        secureStorage: secrets.isPersistent(),
        shells: deps.detectShells(),
        e2e: !!process.env['AIA_E2E'],
      }),
    },
    'app:openExternal': {
      args: z.tuple([z.string().min(1).max(4_096)]),
      run: async (url) => {
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          throw new AiaError({ code: 'invalid_input', message: 'Invalid URL' });
        }
        if (!['http:', 'https:', 'mailto:'].includes(parsed.protocol)) {
          throw new AiaError({ code: 'invalid_input', message: `URL scheme not allowed: ${parsed.protocol}` });
        }
        await shell.openExternal(parsed.toString());
      },
    },
    'settings:get': { args: z.tuple([]), run: () => settings.get() },
    'settings:update': { args: z.tuple([settingsPatch]), run: (patch) => settings.update(patch) },

    'providers:save': { args: z.tuple([providerInput]), run: (input) => providers.save(input) },
    'providers:remove': { args: z.tuple([id]), run: (providerId) => providers.remove(providerId) },
    'providers:test': { args: z.tuple([providerInput]), run: (input) => providers.test(input) },
    'providers:fetchModels': { args: z.tuple([id]), run: (providerId) => providers.fetchModels(providerId) },
    'providers:detectLocal': { args: z.tuple([]), run: () => providers.detectLocal() },

    'workspace:pickFolder': {
      args: z.tuple([]),
      run: async () => {
        let folder: string | null = null;
        const e2ePick = process.env['AIA_E2E'] ? process.env['AIA_E2E_PICK_FOLDER'] : undefined;
        if (e2ePick !== undefined) {
          folder = e2ePick || null;
        } else {
          const win = deps.getMainWindow();
          const options: OpenDialogOptions = {
            title: PICK_FOLDER_TITLE[settings.get().language],
            properties: ['openDirectory'],
          };
          const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
          folder = res.canceled ? null : (res.filePaths[0] ?? null);
        }
        if (!folder) return null;
        const recent = [folder, ...settings.get().recentProjects.filter((p) => !samePath(p, folder))].slice(0, 10);
        await settings.update({ recentProjects: recent, lastProjectPath: folder });
        return folder;
      },
    },

    'sessions:list': { args: z.tuple([]), run: () => agent.listSessions() },
    'sessions:create': { args: z.tuple([createSessionInput]), run: (input) => agent.createSession(input) },
    'sessions:open': { args: z.tuple([id]), run: (sessionId) => agent.openSession(sessionId) },
    'sessions:rename': {
      args: z.tuple([id, z.string().max(1_000)]),
      run: (sessionId, title) => agent.renameSession(sessionId, title),
    },
    'sessions:remove': { args: z.tuple([id]), run: (sessionId) => agent.removeSession(sessionId) },
    'sessions:setModel': { args: z.tuple([id, modelRef]), run: (sessionId, model) => agent.setModel(sessionId, model) },
    'sessions:setPermissionMode': {
      args: z.tuple([id, permissionMode]),
      run: (sessionId, mode) => agent.setPermissionMode(sessionId, mode),
    },

    'agent:send': { args: z.tuple([id, z.string().max(500_000)]), run: (sessionId, text) => agent.send(sessionId, text) },
    'agent:cancel': { args: z.tuple([id]), run: (sessionId) => agent.cancel(sessionId) },
    'agent:resolveApproval': {
      args: z.tuple([id, id, approvalDecision]),
      run: (sessionId, approvalId, decision) => agent.resolveApproval(sessionId, approvalId, decision),
    },
    'agent:compact': { args: z.tuple([id]), run: (sessionId) => agent.compact(sessionId) },
  };

  function isTrustedSender(event: IpcMainInvokeEvent): boolean {
    const win = deps.getMainWindow();
    if (!win || win.isDestroyed()) return false;
    return event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;
  }

  const channels = Object.keys(routes) as IpcInvokeChannel[];
  for (const channel of channels) {
    const route = routes[channel] as unknown as Route<IpcInvokeChannel> & {
      run: (...args: unknown[]) => unknown;
    };
    ipcMain.handle(channel, async (event, ...rawArgs: unknown[]): Promise<IpcResult<unknown>> => {
      if (!isTrustedSender(event)) {
        return { ok: false, error: { code: 'permission', message: 'IPC call from an untrusted frame' } };
      }
      const parsed = route.args.safeParse(rawArgs);
      if (!parsed.success) {
        return {
          ok: false,
          error: { code: 'invalid_input', message: `Invalid arguments for ${channel}`, detail: z.prettifyError(parsed.error) },
        };
      }
      try {
        const value = await route.run(...parsed.data);
        return { ok: true, value: value as unknown };
      } catch (err) {
        if (!(err instanceof AiaError)) console.error(`[ipc] ${channel} failed:`, err);
        return { ok: false, error: toErrorInfo(err) };
      }
    });
  }

  function send<K extends keyof IpcEventMap>(channel: K, payload: IpcEventMap[K]): void {
    const win = deps.getMainWindow();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
    win.webContents.send(channel, payload);
  }

  const offAgent = agent.onEvent((event) => send('agent:event', event));
  const offSettings = settings.onChange((s) => send('settings:changed', s));

  return () => {
    offAgent();
    offSettings();
    for (const channel of channels) ipcMain.removeHandler(channel);
  };
}
