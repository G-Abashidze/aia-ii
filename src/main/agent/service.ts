import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';
import type { AgentEvent } from '@shared/ipc';
import { applyAgentEvent, emptyRunState } from '@shared/runState';
import type {
  ApprovalDecision,
  ApprovalPayload,
  ApprovalRequest,
  AssistantMessage,
  AssistantPart,
  ChatMessage,
  CommandRule,
  ErrorInfo,
  ModelRef,
  PermissionMode,
  RunEndReason,
  RunState,
  Session,
  SessionMeta,
  SessionSnapshot,
  ShellKind,
  ShellPreference,
  TodoItem,
  ToolCallPart,
  ToolMessage,
  ToolResultPart,
  UserMessage,
} from '@shared/types';
import {
  AiaError,
  type AgentService,
  type ChatProvider,
  type ChatResponse,
  type ProviderRegistry,
  type ProviderStreamEvent,
  type SessionStore,
  type SettingsStore,
  type ToolContext,
  type ToolRegistry,
} from '../contracts';
import { buildSystemPrompt, loadProjectInstructions } from './systemPrompt';

export const CANCELLED_RESULT = 'Cancelled by user';
const INTERRUPTED_RESULT = 'Interrupted: the app stopped before this tool call finished.';
const TITLE_MAX = 60;

export interface AgentServiceDeps {
  settings: SettingsStore;
  sessions: SessionStore;
  providers: ProviderRegistry;
  tools: ToolRegistry;
  now?: () => number;
  newId?: () => string;
  /** Command "always allow" matcher (tools/commandRules.ts in the app). Default: exact match only. */
  matchCommandRule?: (command: string, rules: CommandRule[]) => boolean;
  /** Resolves the shell preference to the concrete shell (for the system prompt). */
  resolveShell?: (preference: ShellPreference) => ShellKind;
}

interface PendingApproval {
  approval: ApprovalRequest;
  resolve: (decision: ApprovalDecision) => void;
}

interface ActiveRun {
  runId: string;
  controller: AbortController;
  pending: Map<string, PendingApproval>;
  done: Promise<void>;
}

interface Entry {
  session: Session;
  run: RunState;
  active: ActiveRun | null;
  removed: boolean;
}

function fallbackMatch(command: string, rules: CommandRule[]): boolean {
  const c = command.trim();
  return rules.some((r) => r.type === 'exact' && r.command.trim() === c);
}

async function withTimeout(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((r) => {
    timer = setTimeout(r, ms);
  });
  try {
    await Promise.race([p.then(() => undefined, () => undefined), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toErrorInfo(err: unknown): ErrorInfo {
  if (err instanceof AiaError) return err.info;
  return { code: 'unknown', message: errorMessage(err) };
}

export function makeTitle(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= TITLE_MAX) return flat;
  const chars = Array.from(flat);
  if (chars.length <= TITLE_MAX) return flat;
  return `${chars.slice(0, TITLE_MAX).join('').trimEnd()}…`;
}

/** Messages to send to the model: from the last compaction summary onward. */
export function contextMessages(messages: ChatMessage[]): ChatMessage[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user' && m.kind === 'summary') return messages.slice(i);
  }
  return messages;
}

/**
 * Restores the tool-result invariant for histories written by an interrupted run:
 * every tool call of an assistant message gets a result in the next tool message.
 */
export function repairHistory(messages: ChatMessage[], now: number, newId: () => string): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    out.push(m);
    if (m.role !== 'assistant') continue;
    const calls = m.parts.filter((p): p is ToolCallPart => p.type === 'tool_call');
    if (calls.length === 0) continue;
    const next = messages[i + 1];
    const existing = next && next.role === 'tool' ? next.results : [];
    const results: ToolResultPart[] = calls.map(
      (c) =>
        existing.find((r) => r.toolCallId === c.id) ?? {
          toolCallId: c.id,
          toolName: c.name,
          content: INTERRUPTED_RESULT,
          isError: true,
        },
    );
    const complete = next && next.role === 'tool' && results.length === next.results.length && results.every((r, k) => r === next.results[k]);
    if (complete) continue;
    out.push({ id: next && next.role === 'tool' ? next.id : newId(), role: 'tool', createdAt: next?.createdAt ?? now, results });
    if (next && next.role === 'tool') i++;
  }
  return out;
}

function stripReplay(session: Session): Session {
  return {
    ...session,
    messages: session.messages.map((m) => {
      if (m.role !== 'assistant' || m.replay === undefined) return m;
      const { replay: _replay, ...rest } = m;
      return rest;
    }),
  };
}

function metaOf(s: Session): SessionMeta {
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

function formatZodIssues(error: unknown): string {
  const issues = (error as { issues?: { path?: PropertyKey[]; message: string }[] }).issues;
  if (!Array.isArray(issues) || issues.length === 0) return errorMessage(error);
  return issues
    .slice(0, 10)
    .map((i) => {
      const path = (i.path ?? []).map(String).join('.');
      return path ? `${path}: ${i.message}` : i.message;
    })
    .join('; ');
}

export function createAgentService(deps: AgentServiceDeps): AgentService {
  const now = deps.now ?? (() => Date.now());
  const newId = deps.newId ?? (() => randomUUID());
  const matchRule = deps.matchCommandRule ?? fallbackMatch;
  const resolveShell = deps.resolveShell ?? ((p: ShellPreference): ShellKind => (p === 'auto' ? 'powershell' : p));

  const entries = new Map<string, Entry>();
  const loading = new Map<string, Promise<Entry>>();
  const listeners = new Set<(event: AgentEvent) => void>();
  const pendingSaves = new Set<Promise<void>>();
  let disposed = false;

  // ------------------------------------------------------------------ helpers

  function emit(entry: Entry, event: AgentEvent): void {
    entry.run = applyAgentEvent(entry.run, event);
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch (err) {
        console.error('[agent] event listener failed', err);
      }
    }
  }

  function emitSessionUpdated(entry: Entry): void {
    const s = entry.session;
    emit(entry, {
      sessionId: s.id,
      type: 'session_updated',
      meta: metaOf(s),
      usage: { ...s.usage },
      contextTokens: s.contextTokens,
      permissionMode: s.permissionMode,
      commandRules: s.commandRules.map((r) => ({ ...r })),
    });
  }

  function persist(entry: Entry): Promise<void> {
    if (entry.removed) return Promise.resolve();
    entry.session.messageCount = entry.session.messages.length;
    const p = deps.sessions.save(entry.session).catch((err: unknown) => {
      console.error(`[agent] saving session ${entry.session.id} failed:`, err);
    });
    pendingSaves.add(p);
    void p.finally(() => pendingSaves.delete(p));
    return p;
  }

  function appendMessage(entry: Entry, message: ChatMessage): void {
    entry.session.messages.push(message);
    entry.session.messageCount = entry.session.messages.length;
    entry.session.updatedAt = now();
    emit(entry, { sessionId: entry.session.id, type: 'message_added', message: structuredClone(message) });
    void persist(entry);
  }

  async function getEntry(sessionId: string): Promise<Entry> {
    const existing = entries.get(sessionId);
    if (existing) return existing;
    let p = loading.get(sessionId);
    if (!p) {
      p = (async () => {
        let session: Session | null;
        try {
          session = await deps.sessions.load(sessionId);
        } catch (err) {
          throw err instanceof AiaError ? err : new AiaError({ code: 'storage', message: errorMessage(err) });
        }
        if (!session) throw new AiaError({ code: 'not_found', message: `Session ${sessionId} not found` });
        const raced = entries.get(sessionId);
        if (raced) return raced;
        session.messages = repairHistory(session.messages, now(), newId);
        session.messageCount = session.messages.length;
        const entry: Entry = { session, run: emptyRunState(), active: null, removed: false };
        entries.set(sessionId, entry);
        return entry;
      })();
      loading.set(sessionId, p);
      void p.then(
        () => loading.delete(sessionId),
        () => loading.delete(sessionId),
      );
    }
    return p;
  }

  function snapshot(entry: Entry): SessionSnapshot {
    return structuredClone({ session: stripReplay(entry.session), run: entry.run });
  }

  function finishRun(entry: Entry, active: ActiveRun, reason: RunEndReason, error?: ErrorInfo): void {
    if (entry.active === active) entry.active = null;
    emit(entry, {
      sessionId: entry.session.id,
      type: 'run_finished',
      runId: active.runId,
      reason,
      ...(error ? { error } : {}),
    });
  }

  function resolvePending(entry: Entry, active: ActiveRun, approvalId: string, decision: ApprovalDecision): void {
    const pending = active.pending.get(approvalId);
    if (!pending) return;
    active.pending.delete(approvalId);
    emit(entry, { sessionId: entry.session.id, type: 'approval_resolved', approvalId });
    pending.resolve(decision);
  }

  function cancelActive(entry: Entry): void {
    const active = entry.active;
    if (!active) return;
    active.controller.abort();
    for (const id of [...active.pending.keys()]) {
      resolvePending(entry, active, id, { type: 'deny', reason: 'The user stopped the run.' });
    }
  }

  // ------------------------------------------------------------------ tools

  function errorResult(call: ToolCallPart, content: string): ToolResultPart {
    return { toolCallId: call.id, toolName: call.name, content, isError: true };
  }

  async function executeCall(entry: Entry, active: ActiveRun, call: ToolCallPart, workspaceRoot: string): Promise<ToolResultPart> {
    const sessionId = entry.session.id;
    const signal = active.controller.signal;
    const finish = (result: ToolResultPart): ToolResultPart => {
      emit(entry, { sessionId, type: 'tool_finished', toolCallId: call.id, result: structuredClone(result) });
      return result;
    };

    const tool = deps.tools.get(call.name);
    if (!tool) {
      const names = deps.tools.list().map((t) => t.name).join(', ');
      return finish(errorResult(call, `Error: unknown tool "${call.name}". Available tools: ${names || '(none)'}.`));
    }
    if (call.inputError) {
      return finish(
        errorResult(
          call,
          `Error: the arguments for ${call.name} could not be parsed (${call.inputError}). Call the tool again with a valid JSON object that matches its schema.`,
        ),
      );
    }
    const parsed = tool.schema.safeParse(call.input);
    if (!parsed.success) {
      return finish(
        errorResult(call, `Error: invalid arguments for ${call.name}: ${formatZodIssues(parsed.error)}. Fix the arguments and try again.`),
      );
    }

    emit(entry, { sessionId, type: 'tool_started', toolCallId: call.id });
    const settings = deps.settings.get();
    const started = now();
    const ctx: ToolContext = {
      workspaceRoot,
      toolCallId: call.id,
      signal,
      shell: settings.shell,
      defaultCommandTimeoutMs: settings.commandTimeoutSec * 1000,
      emitOutput: (chunk) => {
        if (chunk) emit(entry, { sessionId, type: 'tool_output', toolCallId: call.id, chunk });
      },
      requestApproval: (payload) => requestApproval(entry, active, call, payload),
      getTodos: () => structuredClone(entry.session.todos),
      setTodos: (todos: TodoItem[]) => {
        entry.session.todos = structuredClone(todos);
        entry.session.updatedAt = now();
        emit(entry, { sessionId, type: 'todos_updated', todos: structuredClone(todos) });
        void persist(entry);
      },
    };

    let result: ToolResultPart;
    try {
      const outcome = await tool.execute(parsed.data, ctx);
      result = {
        toolCallId: call.id,
        toolName: call.name,
        content: String(outcome.content ?? ''),
        isError: !!outcome.isError,
        durationMs: Math.max(0, now() - started),
      };
      if (outcome.display) result.display = outcome.display;
    } catch (err) {
      result = {
        ...errorResult(call, signal.aborted ? CANCELLED_RESULT : `Error: ${call.name} failed: ${errorMessage(err)}`),
        durationMs: Math.max(0, now() - started),
      };
    }
    return finish(result);
  }

  function requestApproval(entry: Entry, active: ActiveRun, call: ToolCallPart, payload: ApprovalPayload): Promise<ApprovalDecision> {
    const session = entry.session;
    if (active.controller.signal.aborted || entry.active !== active) {
      return Promise.resolve({ type: 'deny', reason: 'The user stopped the run.' });
    }
    if (payload.kind === 'file_change' && session.permissionMode === 'accept_edits') {
      return Promise.resolve({ type: 'allow' });
    }
    if (payload.kind === 'command' && matchRule(payload.command, session.commandRules)) {
      return Promise.resolve({ type: 'allow' });
    }
    const approval = {
      ...structuredClone(payload),
      id: newId(),
      sessionId: session.id,
      toolCallId: call.id,
      toolName: call.name,
      createdAt: now(),
    } as ApprovalRequest;
    return new Promise<ApprovalDecision>((resolve) => {
      active.pending.set(approval.id, { approval, resolve });
      emit(entry, { sessionId: session.id, type: 'approval_requested', approval: structuredClone(approval) });
    });
  }

  // ------------------------------------------------------------------ run loop

  async function runLoop(
    entry: Entry,
    active: ActiveRun,
    text: string,
    model: ModelRef,
    provider: ChatProvider,
    workspaceRoot: string,
  ): Promise<void> {
    const session = entry.session;
    const sessionId = session.id;
    const signal = active.controller.signal;

    emit(entry, { sessionId, type: 'run_started', runId: active.runId });

    const userMessage: UserMessage = { id: newId(), role: 'user', createdAt: now(), text };
    if (!session.title.trim()) session.title = makeTitle(text);
    appendMessage(entry, userMessage);
    emitSessionUpdated(entry);

    const settings = deps.settings.get();
    const maxSteps = Math.max(1, settings.maxSteps);
    const projectInstructions = await loadProjectInstructions(workspaceRoot).catch(() => null);
    const system = buildSystemPrompt({
      projectPath: session.projectPath,
      shell: resolveShell(settings.shell),
      now: now(),
      projectInstructions,
      customInstructions: settings.customInstructions,
    });

    for (let step = 0; step < maxSteps; step++) {
      if (signal.aborted) return finishRun(entry, active, 'cancelled');

      const messageId = newId();
      emit(entry, { sessionId, type: 'draft_started', messageId, model: { ...model } });

      const onEvent = (ev: ProviderStreamEvent): void => {
        if (entry.active !== active) return;
        switch (ev.type) {
          case 'text':
            if (ev.text) emit(entry, { sessionId, type: 'draft_text', text: ev.text });
            break;
          case 'thinking':
            if (ev.text) emit(entry, { sessionId, type: 'draft_thinking', text: ev.text });
            break;
          case 'tool_call':
            emit(entry, { sessionId, type: 'draft_tool_call', index: ev.index, id: ev.id, name: ev.name });
            break;
          case 'tool_input':
            emit(entry, { sessionId, type: 'draft_tool_input', index: ev.index, delta: ev.delta });
            break;
          case 'reset':
            emit(entry, { sessionId, type: 'draft_discarded' });
            emit(entry, { sessionId, type: 'draft_started', messageId, model: { ...model } });
            break;
          case 'retry':
            emit(entry, { sessionId, type: 'retrying', notice: ev.notice });
            break;
        }
      };

      let response: ChatResponse;
      try {
        response = await provider.chat(
          {
            model: model.modelId,
            system,
            messages: structuredClone(contextMessages(session.messages)),
            tools: deps.tools.specs(),
            contextLength: deps.providers.getConfig(model.providerId)?.contextLength ?? null,
            signal,
          },
          onEvent,
        );
      } catch (err) {
        response = signal.aborted
          ? { parts: [], stopReason: 'cancelled' }
          : { parts: [], stopReason: 'error', error: toErrorInfo(err) };
      }

      let stopReason = response.stopReason;
      if (signal.aborted && stopReason !== 'error') stopReason = 'cancelled';
      let parts: AssistantPart[] = Array.isArray(response.parts) ? response.parts : [];
      if (stopReason === 'error' || stopReason === 'cancelled') {
        parts = parts.filter((p) => p.type !== 'tool_call');
      }
      const error: ErrorInfo | undefined =
        stopReason === 'error' ? (response.error ?? { code: 'unknown', message: 'The request failed.' }) : undefined;

      if (parts.length > 0 || error || stopReason !== 'cancelled') {
        const message: AssistantMessage = {
          id: messageId,
          role: 'assistant',
          createdAt: now(),
          parts,
          model: { ...model },
          stopReason,
        };
        if (response.usage) message.usage = response.usage;
        if (error) message.error = error;
        if (response.replay && stopReason !== 'error' && stopReason !== 'cancelled') message.replay = response.replay;
        appendMessage(entry, message);
      } else {
        emit(entry, { sessionId, type: 'draft_discarded' });
      }

      if (response.usage) {
        const u = response.usage;
        session.usage.inputTokens += u.inputTokens || 0;
        session.usage.outputTokens += u.outputTokens || 0;
        session.usage.cacheReadTokens += u.cacheReadTokens ?? 0;
        session.usage.cacheWriteTokens += u.cacheWriteTokens ?? 0;
        if (u.inputTokens > 0) session.contextTokens = u.inputTokens;
      }
      emitSessionUpdated(entry);
      void persist(entry);

      if (stopReason === 'error') return finishRun(entry, active, 'error', error);
      if (stopReason === 'cancelled') return finishRun(entry, active, 'cancelled');

      const calls = parts.filter((p): p is ToolCallPart => p.type === 'tool_call');
      if (calls.length === 0) return finishRun(entry, active, 'completed');

      const results: ToolResultPart[] = [];
      for (const call of calls) {
        if (signal.aborted) {
          const result = errorResult(call, CANCELLED_RESULT);
          emit(entry, { sessionId, type: 'tool_finished', toolCallId: call.id, result: structuredClone(result) });
          results.push(result);
          continue;
        }
        let result: ToolResultPart;
        try {
          result = await executeCall(entry, active, call, workspaceRoot);
        } catch (err) {
          result = errorResult(call, `Error: ${errorMessage(err)}`);
        }
        results.push(result);
      }
      const toolMessage: ToolMessage = { id: newId(), role: 'tool', createdAt: now(), results };
      appendMessage(entry, toolMessage);

      if (signal.aborted) return finishRun(entry, active, 'cancelled');
    }
    return finishRun(entry, active, 'max_steps');
  }

  // ------------------------------------------------------------------ API

  const service: AgentService = {
    async listSessions() {
      const metas = await deps.sessions.list();
      // Prefer in-memory state for loaded sessions (it may be newer than disk).
      const merged = metas.map((m) => {
        const e = entries.get(m.id);
        return e ? metaOf(e.session) : m;
      });
      for (const e of entries.values()) {
        if (!e.removed && !merged.some((m) => m.id === e.session.id)) merged.push(metaOf(e.session));
      }
      return merged.sort((a, b) => b.updatedAt - a.updatedAt);
    },

    async createSession(input) {
      const projectPath = resolvePath(input.projectPath);
      let ok = false;
      try {
        ok = (await stat(projectPath)).isDirectory();
      } catch {
        ok = false;
      }
      if (!ok) throw new AiaError({ code: 'no_project', message: `Project folder does not exist: ${projectPath}` });
      const settings = deps.settings.get();
      const t = now();
      const session: Session = {
        id: newId(),
        title: '',
        projectPath,
        createdAt: t,
        updatedAt: t,
        model: input.model ?? settings.defaultModel ?? null,
        messageCount: 0,
        messages: [],
        todos: [],
        permissionMode: settings.defaultPermissionMode,
        commandRules: [],
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        contextTokens: null,
      };
      const entry: Entry = { session, run: emptyRunState(), active: null, removed: false };
      entries.set(session.id, entry);
      try {
        await deps.sessions.save(session);
      } catch (err) {
        entries.delete(session.id);
        throw err instanceof AiaError ? err : new AiaError({ code: 'storage', message: errorMessage(err) });
      }
      return snapshot(entry);
    },

    async openSession(sessionId) {
      return snapshot(await getEntry(sessionId));
    },

    async renameSession(sessionId, title) {
      const entry = await getEntry(sessionId);
      const clean = title.replace(/\s+/g, ' ').trim().slice(0, 200);
      if (!clean) throw new AiaError({ code: 'invalid_input', message: 'Title must not be empty' });
      entry.session.title = clean;
      entry.session.updatedAt = now();
      emitSessionUpdated(entry);
      await persist(entry);
    },

    async removeSession(sessionId) {
      let entry: Entry | null = null;
      try {
        entry = await getEntry(sessionId);
      } catch (err) {
        if (!(err instanceof AiaError && err.info.code === 'not_found')) throw err;
      }
      if (entry) {
        const active = entry.active;
        cancelActive(entry);
        if (active) await withTimeout(active.done, 5_000);
        entry.removed = true;
        entries.delete(sessionId);
      }
      await deps.sessions.remove(sessionId);
    },

    async setModel(sessionId, model) {
      const entry = await getEntry(sessionId);
      if (!deps.providers.getConfig(model.providerId)) {
        throw new AiaError({ code: 'no_provider', message: `Provider ${model.providerId} is not configured` });
      }
      entry.session.model = { providerId: model.providerId, modelId: model.modelId };
      entry.session.updatedAt = now();
      emitSessionUpdated(entry);
      await persist(entry);
    },

    async setPermissionMode(sessionId, mode: PermissionMode) {
      const entry = await getEntry(sessionId);
      entry.session.permissionMode = mode;
      entry.session.updatedAt = now();
      emitSessionUpdated(entry);
      await persist(entry);
    },

    async send(sessionId, rawText) {
      if (disposed) throw new AiaError({ code: 'cancelled', message: 'The app is shutting down' });
      const entry = await getEntry(sessionId);
      const text = rawText.trim();
      if (!text) throw new AiaError({ code: 'invalid_input', message: 'Message must not be empty' });
      let workspaceRoot: string;
      try {
        workspaceRoot = await realpath(entry.session.projectPath);
        if (!(await stat(workspaceRoot)).isDirectory()) throw new Error('not a directory');
      } catch {
        throw new AiaError({ code: 'no_project', message: `Project folder not found: ${entry.session.projectPath}` });
      }
      // Everything below is synchronous up to the point where the run is registered.
      if (entry.active) throw new AiaError({ code: 'busy', message: 'A run is already active in this session' });
      const model = entry.session.model ?? deps.settings.get().defaultModel;
      if (!model) throw new AiaError({ code: 'no_model', message: 'No model selected' });
      if (!deps.providers.getConfig(model.providerId)) {
        throw new AiaError({ code: 'no_provider', message: `Provider ${model.providerId} is not configured` });
      }
      const provider = deps.providers.get(model.providerId);
      if (!entry.session.model) entry.session.model = { ...model };

      const active: ActiveRun = {
        runId: newId(),
        controller: new AbortController(),
        pending: new Map(),
        done: Promise.resolve(),
      };
      entry.active = active;
      active.done = (async () => {
        try {
          await runLoop(entry, active, text, model, provider, workspaceRoot);
        } catch (err) {
          console.error('[agent] run failed', err);
          if (entry.active === active) finishRun(entry, active, 'error', toErrorInfo(err));
        } finally {
          if (entry.active === active) finishRun(entry, active, 'error', { code: 'unknown', message: 'Run ended unexpectedly' });
        }
      })();
    },

    async cancel(sessionId) {
      const entry = entries.get(sessionId);
      if (entry) cancelActive(entry);
    },

    async resolveApproval(sessionId, approvalId, decision) {
      const entry = await getEntry(sessionId);
      const active = entry.active;
      const pending = active?.pending.get(approvalId);
      if (!active || !pending) throw new AiaError({ code: 'not_found', message: `No pending approval ${approvalId}` });
      if (decision.type === 'allow_always') {
        const s = entry.session;
        if (pending.approval.kind === 'command') {
          const rule = decision.rule;
          if (rule && !s.commandRules.some((r) => JSON.stringify(r) === JSON.stringify(rule))) {
            s.commandRules.push(rule.type === 'exact' ? { type: 'exact', command: rule.command } : { type: 'prefix', prefix: rule.prefix });
          }
        } else {
          s.permissionMode = 'accept_edits';
        }
        s.updatedAt = now();
      }
      resolvePending(entry, active, approvalId, decision);
      if (decision.type === 'allow_always') {
        emitSessionUpdated(entry);
        void persist(entry);
      }
    },

    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async dispose() {
      disposed = true;
      const runs: Promise<void>[] = [];
      for (const entry of entries.values()) {
        if (entry.active) runs.push(entry.active.done);
        cancelActive(entry);
      }
      await withTimeout(Promise.all(runs), 5_000);
      await withTimeout(Promise.all([...pendingSaves]), 5_000);
    },
  };
  return service;
}
