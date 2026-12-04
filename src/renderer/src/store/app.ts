import { create } from 'zustand';
import type { AgentEvent } from '@shared/ipc';
import type {
  AppInfo,
  ApprovalDecision,
  ErrorInfo,
  ModelRef,
  PermissionMode,
  ProviderConfig,
  Session,
  Settings,
  SettingsPatch,
} from '@shared/types';
import { call, subscribe, toErrorInfo } from '../api';
import {
  applySnapshot,
  reduceAgentEvent,
  removeSession,
  renameSession,
  sortSessions,
  type SessionsSlice,
} from './sessionEvents';

export type SettingsTab = 'general' | 'providers' | 'about';

export interface ToastItem {
  id: number;
  kind: 'info' | 'success' | 'error';
  text: string;
  error?: ErrorInfo;
}

/** Composer key used while no session exists yet ("new chat" view). */
export const NEW_CHAT_KEY = '__new__';

export interface AppState extends SessionsSlice {
  phase: 'loading' | 'ready' | 'error';
  bootError: ErrorInfo | null;
  settings: Settings | null;
  appInfo: AppInfo | null;
  /** null = the "new chat" view (the session is created on first send). */
  activeSessionId: string | null;
  /** Choices made in the new-chat view before the session exists. */
  newChat: { model: ModelRef | null; permissionMode: PermissionMode | null };
  composerText: Record<string, string>;
  /** Incremented to ask the composer to take focus. */
  composerFocusTick: number;
  settingsDialog: { tab: SettingsTab; addProvider?: boolean; providerId?: string } | null;
  toasts: ToastItem[];
}

export const useApp = create<AppState>(() => ({
  phase: 'loading',
  bootError: null,
  settings: null,
  appInfo: null,
  sessions: [],
  open: {},
  indicators: {},
  activeSessionId: null,
  newChat: { model: null, permissionMode: null },
  composerText: {},
  composerFocusTick: 0,
  settingsDialog: null,
  toasts: [],
}));

const get = useApp.getState;
const set = useApp.setState;

function slice(s: AppState): SessionsSlice {
  return { sessions: s.sessions, open: s.open, indicators: s.indicators };
}

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

let toastSeq = 0;
export function toast(kind: ToastItem['kind'], text: string, error?: ErrorInfo): void {
  const id = ++toastSeq;
  set((s) => ({ toasts: [...s.toasts, { id, kind, text, ...(error ? { error } : {}) }] }));
  window.setTimeout(() => dismissToast(id), kind === 'error' ? 8000 : 4000);
}

export function dismissToast(id: number): void {
  set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

// ---------------------------------------------------------------------------
// Boot and subscriptions
// ---------------------------------------------------------------------------

let unsubscribers: (() => void)[] = [];

export function handleAgentEvent(event: AgentEvent): void {
  set((s) => {
    const base = slice(s);
    const next = reduceAgentEvent(base, event);
    return next === base ? s : next;
  });
}

export async function boot(): Promise<void> {
  for (const u of unsubscribers) u();
  unsubscribers = [];
  try {
    unsubscribers.push(subscribe('agent:event', handleAgentEvent));
    unsubscribers.push(subscribe('settings:changed', (settings) => set({ settings })));
    const [appInfo, settings, sessions] = await Promise.all([
      call('app:getInfo'),
      call('settings:get'),
      call('sessions:list'),
    ]);
    set({ appInfo, settings, sessions: sortSessions(sessions), phase: 'ready', bootError: null });
  } catch (err) {
    set({ phase: 'error', bootError: toErrorInfo(err) });
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function updateSettings(patch: SettingsPatch): Promise<Settings | null> {
  const prev = get().settings;
  if (prev) set({ settings: { ...prev, ...patch } });
  try {
    const settings = await call('settings:update', patch);
    set({ settings });
    return settings;
  } catch (err) {
    if (prev) set({ settings: prev });
    toast('error', '', toErrorInfo(err));
    return null;
  }
}

export async function reloadSettings(): Promise<void> {
  try {
    set({ settings: await call('settings:get') });
  } catch {
    /* keep the current copy */
  }
}

/** Replaces/inserts a provider in the local settings copy after providers:save. */
export function upsertProviderLocal(provider: ProviderConfig): void {
  const s = get().settings;
  if (!s) return;
  const idx = s.providers.findIndex((p) => p.id === provider.id);
  const providers = idx === -1 ? [...s.providers, provider] : s.providers.map((p) => (p.id === provider.id ? provider : p));
  set({ settings: { ...s, providers } });
}

export function removeProviderLocal(providerId: string): void {
  const s = get().settings;
  if (!s) return;
  set({ settings: { ...s, providers: s.providers.filter((p) => p.id !== providerId) } });
}

export function openSettings(tab: SettingsTab = 'general', opts: { addProvider?: boolean; providerId?: string } = {}): void {
  set({ settingsDialog: { tab, ...opts } });
}

export function closeSettings(): void {
  set({ settingsDialog: null });
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

export async function pickProjectFolder(): Promise<string | null> {
  try {
    const path = await call('workspace:pickFolder');
    if (path) {
      await reloadSettings();
      const s = get().settings;
      if (s && s.lastProjectPath !== path) await updateSettings({ lastProjectPath: path });
      set({ activeSessionId: null });
    }
    return path;
  } catch (err) {
    toast('error', '', toErrorInfo(err));
    return null;
  }
}

export async function selectProject(path: string): Promise<void> {
  if (get().settings?.lastProjectPath === path) return;
  set({ activeSessionId: null });
  await updateSettings({ lastProjectPath: path });
}

export function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const norm = (p: string) => p.replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
  return norm(a) === norm(b);
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export function newChat(): void {
  set({ activeSessionId: null, newChat: { model: null, permissionMode: null } });
  focusComposer();
}

export async function openSession(sessionId: string): Promise<void> {
  set({ activeSessionId: sessionId });
  if (get().open[sessionId]) return;
  try {
    const snap = await call('sessions:open', sessionId);
    set((s) => applySnapshot(slice(s), snap));
  } catch (err) {
    toast('error', '', toErrorInfo(err));
    if (get().activeSessionId === sessionId) set({ activeSessionId: null });
  }
}

export async function renameSessionAction(sessionId: string, title: string): Promise<void> {
  const trimmed = title.trim();
  if (!trimmed) return;
  set((s) => renameSession(slice(s), sessionId, trimmed));
  try {
    await call('sessions:rename', sessionId, trimmed);
  } catch (err) {
    toast('error', '', toErrorInfo(err));
  }
}

export async function deleteSessionAction(sessionId: string): Promise<void> {
  try {
    await call('sessions:remove', sessionId);
    set((s) => ({
      ...removeSession(slice(s), sessionId),
      activeSessionId: s.activeSessionId === sessionId ? null : s.activeSessionId,
    }));
  } catch (err) {
    toast('error', '', toErrorInfo(err));
  }
}

function patchOpenSession(sessionId: string, patch: Partial<Session>): void {
  set((s) => {
    const snap = s.open[sessionId];
    if (!snap) return s;
    return { open: { ...s.open, [sessionId]: { ...snap, session: { ...snap.session, ...patch } } } };
  });
}

export async function setModel(model: ModelRef): Promise<void> {
  const sid = get().activeSessionId;
  if (!sid) {
    set((s) => ({ newChat: { ...s.newChat, model } }));
    return;
  }
  const prev = get().open[sid]?.session.model ?? null;
  patchOpenSession(sid, { model });
  try {
    await call('sessions:setModel', sid, model);
  } catch (err) {
    patchOpenSession(sid, { model: prev });
    toast('error', '', toErrorInfo(err));
  }
}

export async function setPermissionMode(mode: PermissionMode): Promise<void> {
  const sid = get().activeSessionId;
  if (!sid) {
    set((s) => ({ newChat: { ...s.newChat, permissionMode: mode } }));
    return;
  }
  const prev = get().open[sid]?.session.permissionMode;
  patchOpenSession(sid, { permissionMode: mode });
  try {
    await call('sessions:setPermissionMode', sid, mode);
  } catch (err) {
    if (prev) patchOpenSession(sid, { permissionMode: prev });
    toast('error', '', toErrorInfo(err));
  }
}

export function setComposerText(key: string, text: string): void {
  set((s) => ({ composerText: { ...s.composerText, [key]: text } }));
}

export function focusComposer(): void {
  set((s) => ({ composerFocusTick: s.composerFocusTick + 1 }));
}

/**
 * Sends a message in the active chat, creating the session first when the
 * new-chat view is active. Throws AiaClientError on failure.
 */
export async function sendMessage(text: string): Promise<void> {
  const st = get();
  let sessionId = st.activeSessionId;
  if (!sessionId) {
    const projectPath = st.settings?.lastProjectPath;
    if (!projectPath) throw new Error('no project');
    const model = st.newChat.model ?? st.settings?.defaultModel ?? null;
    const snap = await call('sessions:create', { projectPath, model });
    sessionId = snap.session.id;
    const id = sessionId;
    set((s) => ({
      ...applySnapshot(slice(s), snap),
      activeSessionId: id,
      composerText: { ...s.composerText, [NEW_CHAT_KEY]: '' },
    }));
    const mode = st.newChat.permissionMode;
    if (mode && mode !== snap.session.permissionMode) {
      patchOpenSession(id, { permissionMode: mode });
      await call('sessions:setPermissionMode', id, mode).catch(() => undefined);
    }
    set({ newChat: { model: null, permissionMode: null } });
  }
  await call('agent:send', sessionId, text);
}

/** Manual context compaction; progress and result arrive as agent events. */
export async function compactSession(sessionId: string): Promise<boolean> {
  try {
    await call('agent:compact', sessionId);
    return true;
  } catch (err) {
    toast('error', '', toErrorInfo(err));
    return false;
  }
}

export async function cancelRun(sessionId: string): Promise<void> {
  try {
    await call('agent:cancel', sessionId);
  } catch (err) {
    toast('error', '', toErrorInfo(err));
  }
}

export async function resolveApproval(sessionId: string, approvalId: string, decision: ApprovalDecision): Promise<boolean> {
  try {
    await call('agent:resolveApproval', sessionId, approvalId, decision);
    return true;
  } catch (err) {
    toast('error', '', toErrorInfo(err));
    return false;
  }
}
