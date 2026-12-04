import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AgentEvent } from '@shared/ipc';
import type {
  ApprovalRequest,
  ChatMessage,
  CommandRule,
  ProviderConfig,
  Session,
  SessionMeta,
  Settings,
  ToolMessage,
  UserMessage,
} from '@shared/types';
import {
  AiaError,
  type AgentService,
  type ChatProvider,
  type ChatRequest,
  type ChatResponse,
  type ProviderRegistry,
  type ProviderStreamEvent,
  type SessionStore,
  type SettingsStore,
  type Tool,
  type ToolRegistry,
} from '../contracts';
import { defaultSettings } from '../store/settingsStore';
import { FileSessionStore } from '../store/sessionStore';
import { contextMessages, createAgentService, repairHistory } from './service';
import { buildSystemPrompt, loadProjectInstructions } from './systemPrompt';

// ----------------------------------------------------------------- fakes

class MemorySettings implements SettingsStore {
  constructor(private s: Settings) {}
  get() {
    return structuredClone(this.s);
  }
  async update(patch: Partial<Settings>) {
    this.s = { ...this.s, ...patch };
    return this.get();
  }
  onChange() {
    return () => undefined;
  }
}

class MemorySessions implements SessionStore {
  data = new Map<string, Session>();
  async list(): Promise<SessionMeta[]> {
    return [...this.data.values()].map(({ messages: _m, todos: _t, permissionMode: _p, commandRules: _c, usage: _u, contextTokens: _x, ...meta }) => meta);
  }
  async load(id: string) {
    const s = this.data.get(id);
    return s ? structuredClone(s) : null;
  }
  async save(session: Session) {
    this.data.set(session.id, structuredClone(session));
  }
  async remove(id: string) {
    this.data.delete(id);
  }
}

type Step = (req: ChatRequest, onEvent: (e: ProviderStreamEvent) => void) => Promise<ChatResponse> | ChatResponse;

class ScriptedProvider implements ChatProvider {
  requests: ChatRequest[] = [];
  constructor(public steps: Step[], private fallback?: Step) {}
  async chat(req: ChatRequest, onEvent: (e: ProviderStreamEvent) => void): Promise<ChatResponse> {
    this.requests.push({ ...req, messages: structuredClone(req.messages) });
    const step = this.steps.shift() ?? this.fallback;
    if (!step) throw new Error('script exhausted');
    return step(req, onEvent);
  }
  async listModels() {
    return [];
  }
}

const PROVIDER: ProviderConfig = {
  id: 'p1',
  preset: 'ollama',
  kind: 'ollama',
  name: 'Fake',
  baseUrl: 'http://localhost',
  hasApiKey: false,
  apiKeyHint: null,
  models: [],
  modelsFetchedAt: null,
  toolMode: 'native',
  contextLength: 8192,
  createdAt: 0,
};

function fakeRegistry(provider: ChatProvider): ProviderRegistry {
  return {
    get: (id) => {
      if (id !== 'p1') throw new AiaError({ code: 'no_provider', message: 'nope' });
      return provider;
    },
    getConfig: (id) => (id === 'p1' ? PROVIDER : null),
    save: async () => PROVIDER,
    remove: async () => undefined,
    test: async () => ({ ok: true, models: [], latencyMs: 0 }),
    fetchModels: async () => [],
    detectLocal: async () => [],
  };
}

const executed: string[] = [];

const readTool: Tool<{ path: string }> = {
  name: 'read_file',
  description: 'read',
  schema: z.object({ path: z.string() }),
  readOnly: true,
  async execute(input) {
    executed.push(`read:${input.path}`);
    return { content: `contents of ${input.path}` };
  },
};

const writeTool: Tool<{ path: string; text: string }> = {
  name: 'write_file',
  description: 'write',
  schema: z.object({ path: z.string(), text: z.string() }),
  readOnly: false,
  async execute(input, ctx) {
    const decision = await ctx.requestApproval({
      kind: 'file_change',
      diff: { path: input.path, isNew: true, hunks: [], additions: 1, deletions: 0, truncated: false },
    });
    if (decision.type === 'deny') {
      return { content: `The user denied this change.${decision.reason ? ` Reason: ${decision.reason}` : ''}`, isError: true };
    }
    executed.push(`write:${input.path}`);
    return { content: 'written' };
  },
};

const cmdTool: Tool<{ command: string }> = {
  name: 'run_command',
  description: 'cmd',
  schema: z.object({ command: z.string() }),
  readOnly: false,
  async execute(input, ctx) {
    const decision = await ctx.requestApproval({
      kind: 'command',
      command: input.command,
      cwd: ctx.workspaceRoot,
      shell: 'powershell',
      timeoutMs: ctx.defaultCommandTimeoutMs,
      suggestedRule: { type: 'prefix', prefix: input.command.split(' ')[0]! },
    });
    if (decision.type === 'deny') return { content: `Denied.${decision.reason ? ` Reason: ${decision.reason}` : ''}`, isError: true };
    ctx.emitOutput('out\n');
    executed.push(`cmd:${input.command}`);
    return { content: 'exit 0' };
  },
};

const todoTool: Tool<{ items: string[] }> = {
  name: 'todo_write',
  description: 'todos',
  schema: z.object({ items: z.array(z.string()) }),
  readOnly: true,
  async execute(input, ctx) {
    ctx.setTodos(input.items.map((c, i) => ({ id: String(i), content: c, status: 'pending' as const })));
    return { content: `ok ${ctx.getTodos().length}` };
  },
};

const throwingTool: Tool<Record<string, never>> = {
  name: 'boom',
  description: 'throws',
  schema: z.object({}),
  readOnly: true,
  async execute() {
    throw new Error('kaboom');
  },
};

function fakeTools(): ToolRegistry {
  const all = [readTool, writeTool, cmdTool, todoTool, throwingTool] as Tool[];
  return {
    list: () => all,
    get: (name) => all.find((t) => t.name === name),
    specs: () => all.map((t) => ({ name: t.name, description: t.description, inputSchema: { type: 'object' } })),
  };
}

const prefixMatcher = (command: string, rules: CommandRule[]) =>
  rules.some((r) => (r.type === 'exact' ? r.command === command : command === r.prefix || command.startsWith(`${r.prefix} `)));

// ----------------------------------------------------------------- helpers

const text = (t: string): Step => (_req, onEvent) => {
  onEvent({ type: 'text', text: t });
  return { parts: [{ type: 'text', text: t }], stopReason: 'end', usage: { inputTokens: 100, outputTokens: 5 } };
};

const calls = (...items: { id: string; name: string; input?: Record<string, unknown>; inputError?: string }[]): Step => (_req, onEvent) => {
  items.forEach((c, index) => {
    onEvent({ type: 'tool_call', index, id: c.id, name: c.name });
    onEvent({ type: 'tool_input', index, delta: JSON.stringify(c.input ?? {}) });
  });
  return {
    parts: items.map((c) => ({ type: 'tool_call' as const, id: c.id, name: c.name, input: c.input ?? {}, ...(c.inputError ? { inputError: c.inputError } : {}) })),
    stopReason: 'tool_use',
    usage: { inputTokens: 50, outputTokens: 10 },
  };
};

interface Harness {
  service: AgentService;
  provider: ScriptedProvider;
  sessions: MemorySessions;
  settings: MemorySettings;
  events: AgentEvent[];
  sessionId: string;
  waitFor(pred: (e: AgentEvent) => boolean): Promise<AgentEvent>;
  finished(): Promise<Extract<AgentEvent, { type: 'run_finished' }>>;
}

let projectDir: string;

beforeEach(async () => {
  executed.length = 0;
  projectDir = await mkdtemp(join(tmpdir(), 'aia-agent-'));
});
afterEach(async () => {
  await rm(projectDir, { recursive: true, force: true });
});

async function setup(steps: Step[], opts: { settings?: Partial<Settings>; fallback?: Step } = {}): Promise<Harness> {
  const settings = new MemorySettings({ ...defaultSettings('en'), providers: [PROVIDER], defaultModel: { providerId: 'p1', modelId: 'm1' }, ...opts.settings });
  const sessions = new MemorySessions();
  const provider = new ScriptedProvider(steps, opts.fallback);
  let n = 0;
  const service = createAgentService({
    settings,
    sessions,
    providers: fakeRegistry(provider),
    tools: fakeTools(),
    newId: () => `id${++n}`,
    matchCommandRule: prefixMatcher,
  });
  const events: AgentEvent[] = [];
  const waiters: { pred: (e: AgentEvent) => boolean; resolve: (e: AgentEvent) => void }[] = [];
  service.onEvent((e) => {
    events.push(e);
    for (const w of [...waiters]) {
      if (w.pred(e)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(e);
      }
    }
  });
  const waitFor = (pred: (e: AgentEvent) => boolean) =>
    new Promise<AgentEvent>((resolve) => {
      const found = events.find(pred);
      if (found) resolve(found);
      else waiters.push({ pred, resolve });
    });
  const snap = await service.createSession({ projectPath: projectDir });
  return {
    service,
    provider,
    sessions,
    settings,
    events,
    sessionId: snap.session.id,
    waitFor,
    finished: () => waitFor((e) => e.type === 'run_finished') as Promise<Extract<AgentEvent, { type: 'run_finished' }>>,
  };
}

function approvalOf(e: AgentEvent): ApprovalRequest {
  if (e.type !== 'approval_requested') throw new Error('not an approval');
  return e.approval;
}

/** Every tool call of an assistant message is answered, in order, by the next tool message. */
function expectInvariant(messages: ChatMessage[]): void {
  messages.forEach((m, i) => {
    if (m.role !== 'assistant') return;
    const ids = m.parts.flatMap((p) => (p.type === 'tool_call' ? [p.id] : []));
    if (ids.length === 0) return;
    const next = messages[i + 1];
    expect(next?.role).toBe('tool');
    expect((next as ToolMessage).results.map((r) => r.toolCallId)).toEqual(ids);
  });
}

async function persisted(h: Harness): Promise<Session> {
  await h.service.dispose();
  const s = h.sessions.data.get(h.sessionId);
  if (!s) throw new Error('not persisted');
  return s;
}

// ----------------------------------------------------------------- tests

describe('agent service', () => {
  it('answers a plain message', async () => {
    const h = await setup([text('Hello there')]);
    await h.service.send(h.sessionId, '  Say hello to me please  ');
    const fin = await h.finished();
    expect(fin.reason).toBe('completed');
    const types = h.events.map((e) => e.type);
    expect(types).toEqual([
      'run_started',
      'message_added',
      'session_updated',
      'draft_started',
      'draft_text',
      'message_added',
      'session_updated',
      'run_finished',
    ]);
    const snap = await h.service.openSession(h.sessionId);
    expect(snap.session.title).toBe('Say hello to me please');
    expect(snap.session.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(snap.session.usage.inputTokens).toBe(100);
    expect(snap.session.contextTokens).toBe(100);
    expect(snap.run.running).toBe(false);
    expect(snap.run.lastEnd).toEqual({ reason: 'completed' });
    const req = h.provider.requests[0]!;
    expect(req.model).toBe('m1');
    expect(req.contextLength).toBe(8192);
    expect(req.tools.map((t) => t.name)).toContain('read_file');
    expect(req.system).toContain(projectDir);
    expect((await persisted(h)).messages).toHaveLength(2);
  });

  it('runs a tool round-trip after approval', async () => {
    const h = await setup([calls({ id: 'c1', name: 'write_file', input: { path: 'a.txt', text: 'x' } }), text('done')]);
    await h.service.send(h.sessionId, 'write a file');
    const approval = approvalOf(await h.waitFor((e) => e.type === 'approval_requested'));
    expect(approval).toMatchObject({ kind: 'file_change', toolCallId: 'c1', toolName: 'write_file', sessionId: h.sessionId });
    const during = await h.service.openSession(h.sessionId);
    expect(during.run.pendingApprovals).toHaveLength(1);
    expect(during.run.liveTools['c1']?.status).toBe('awaiting_approval');
    await h.service.resolveApproval(h.sessionId, approval.id, { type: 'allow' });
    expect((await h.finished()).reason).toBe('completed');
    expect(executed).toEqual(['write:a.txt']);
    const second = h.provider.requests[1]!;
    const toolMsg = second.messages[second.messages.length - 1] as ToolMessage;
    expect(toolMsg.role).toBe('tool');
    expect(toolMsg.results[0]).toMatchObject({ toolCallId: 'c1', content: 'written', isError: false });
    const types = h.events.map((e) => e.type);
    expect(types).toContain('approval_resolved');
    expect(types).toContain('tool_started');
    expect(types).toContain('tool_finished');
    expectInvariant((await persisted(h)).messages);
  });

  it('passes the deny reason to the model', async () => {
    const h = await setup([calls({ id: 'c1', name: 'write_file', input: { path: 'a.txt', text: 'x' } }), text('ok')]);
    await h.service.send(h.sessionId, 'write');
    const approval = approvalOf(await h.waitFor((e) => e.type === 'approval_requested'));
    await h.service.resolveApproval(h.sessionId, approval.id, { type: 'deny', reason: 'use b.txt instead' });
    await h.finished();
    expect(executed).toEqual([]);
    const toolMsg = h.provider.requests[1]!.messages.at(-1) as ToolMessage;
    expect(toolMsg.results[0]?.isError).toBe(true);
    expect(toolMsg.results[0]?.content).toContain('use b.txt instead');
  });

  it('remembers allow_always command rules', async () => {
    const h = await setup([
      calls({ id: 'c1', name: 'run_command', input: { command: 'npm test' } }),
      calls({ id: 'c2', name: 'run_command', input: { command: 'npm run build' } }),
      text('done'),
    ]);
    await h.service.send(h.sessionId, 'test');
    const approval = approvalOf(await h.waitFor((e) => e.type === 'approval_requested'));
    expect(approval.kind === 'command' && approval.suggestedRule).toEqual({ type: 'prefix', prefix: 'npm' });
    await h.service.resolveApproval(h.sessionId, approval.id, { type: 'allow_always', rule: { type: 'prefix', prefix: 'npm' } });
    await h.finished();
    expect(executed).toEqual(['cmd:npm test', 'cmd:npm run build']);
    expect(h.events.filter((e) => e.type === 'approval_requested')).toHaveLength(1);
    expect(h.events.some((e) => e.type === 'tool_output')).toBe(true);
    const updated = h.events.filter((e) => e.type === 'session_updated').at(-1);
    expect(updated?.type === 'session_updated' && updated.commandRules).toEqual([{ type: 'prefix', prefix: 'npm' }]);
    expect((await persisted(h)).commandRules).toEqual([{ type: 'prefix', prefix: 'npm' }]);
  });

  it('auto-approves file changes in accept_edits mode and switches mode on allow_always', async () => {
    const h = await setup([
      calls({ id: 'c1', name: 'write_file', input: { path: 'a', text: '' } }),
      calls({ id: 'c2', name: 'write_file', input: { path: 'b', text: '' } }),
      text('done'),
    ]);
    await h.service.send(h.sessionId, 'go');
    const approval = approvalOf(await h.waitFor((e) => e.type === 'approval_requested'));
    await h.service.resolveApproval(h.sessionId, approval.id, { type: 'allow_always' });
    await h.finished();
    expect(executed).toEqual(['write:a', 'write:b']);
    expect((await h.service.openSession(h.sessionId)).session.permissionMode).toBe('accept_edits');

    const h2 = await setup([calls({ id: 'c1', name: 'write_file', input: { path: 'z', text: '' } }), text('done')]);
    await h2.service.setPermissionMode(h2.sessionId, 'accept_edits');
    await h2.service.send(h2.sessionId, 'go');
    await h2.finished();
    expect(h2.events.some((e) => e.type === 'approval_requested')).toBe(false);
  });

  it('answers invalid input, unknown tools and tool exceptions with error results', async () => {
    const h = await setup([
      calls(
        { id: 'c1', name: 'read_file', inputError: 'Unexpected end of JSON' },
        { id: 'c2', name: 'read_file', input: { path: 42 } },
        { id: 'c3', name: 'nope' },
        { id: 'c4', name: 'boom' },
        { id: 'c5', name: 'read_file', input: { path: 'ok.txt' } },
      ),
      text('fine'),
    ]);
    await h.service.send(h.sessionId, 'go');
    await h.finished();
    expect(executed).toEqual(['read:ok.txt']);
    const results = (h.provider.requests[1]!.messages.at(-1) as ToolMessage).results;
    expect(results.map((r) => r.isError)).toEqual([true, true, true, true, false]);
    expect(results[0]?.content).toContain('could not be parsed');
    expect(results[1]?.content).toContain('path');
    expect(results[2]?.content).toContain('unknown tool "nope"');
    expect(results[2]?.content).toContain('read_file');
    expect(results[3]?.content).toContain('kaboom');
    // invalid calls are never started
    const started = h.events.flatMap((e) => (e.type === 'tool_started' ? [e.toolCallId] : []));
    expect(started).toEqual(['c4', 'c5']);
    expectInvariant((await persisted(h)).messages);
  });

  it('persists todos and emits todos_updated', async () => {
    const h = await setup([calls({ id: 'c1', name: 'todo_write', input: { items: ['a', 'b'] } }), text('ok')]);
    await h.service.send(h.sessionId, 'plan');
    await h.finished();
    expect(h.events.some((e) => e.type === 'todos_updated' && e.todos.length === 2)).toBe(true);
    expect((await persisted(h)).todos.map((t) => t.content)).toEqual(['a', 'b']);
  });

  it('cancels during streaming', async () => {
    const streaming: Step = (req, onEvent) =>
      new Promise((resolve) => {
        onEvent({ type: 'text', text: 'partial' });
        req.signal.addEventListener('abort', () => resolve({ parts: [{ type: 'text', text: 'partial' }], stopReason: 'cancelled' }));
      });
    const h = await setup([streaming]);
    await h.service.send(h.sessionId, 'go');
    await h.waitFor((e) => e.type === 'draft_text');
    await h.service.cancel(h.sessionId);
    expect((await h.finished()).reason).toBe('cancelled');
    const s = await persisted(h);
    expect(s.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(s.messages[1]).toMatchObject({ stopReason: 'cancelled', parts: [{ type: 'text', text: 'partial' }] });
    expect(h.provider.requests).toHaveLength(1);
  });

  it('cancels during a pending approval and answers the remaining calls', async () => {
    const h = await setup([
      calls({ id: 'c1', name: 'write_file', input: { path: 'a', text: '' } }, { id: 'c2', name: 'read_file', input: { path: 'x' } }),
    ]);
    await h.service.send(h.sessionId, 'go');
    await h.waitFor((e) => e.type === 'approval_requested');
    await h.service.cancel(h.sessionId);
    expect((await h.finished()).reason).toBe('cancelled');
    expect(executed).toEqual([]);
    expect(h.events.some((e) => e.type === 'approval_resolved')).toBe(true);
    const s = await persisted(h);
    expectInvariant(s.messages);
    const results = (s.messages.at(-1) as ToolMessage).results;
    expect(results.map((r) => r.isError)).toEqual([true, true]);
    expect(results[1]?.content).toBe('Cancelled by user');
    expect(h.provider.requests).toHaveLength(1);
    const snap = await h.service.openSession(h.sessionId);
    expect(snap.run.pendingApprovals).toEqual([]);
    expect(snap.run.lastEnd?.reason).toBe('cancelled');
  });

  it('reports provider errors', async () => {
    const h = await setup([
      () => ({ parts: [{ type: 'text', text: 'half' }], stopReason: 'error', error: { code: 'rate_limit', message: '429', status: 429 } }),
    ]);
    await h.service.send(h.sessionId, 'go');
    const fin = await h.finished();
    expect(fin.reason).toBe('error');
    expect(fin.error?.code).toBe('rate_limit');
    const s = await persisted(h);
    expect(s.messages[1]).toMatchObject({ role: 'assistant', stopReason: 'error', error: { code: 'rate_limit' } });
  });

  it('treats a throwing provider as an error', async () => {
    const h = await setup([
      () => {
        throw new Error('adapter bug');
      },
    ]);
    await h.service.send(h.sessionId, 'go');
    const fin = await h.finished();
    expect(fin).toMatchObject({ reason: 'error', error: { code: 'unknown', message: 'adapter bug' } });
  });

  it('maps reset / retry stream events', async () => {
    const h = await setup([
      (_req, onEvent) => {
        onEvent({ type: 'text', text: 'junk' });
        onEvent({ type: 'retry', notice: { attempt: 1, maxAttempts: 3, delayMs: 10, error: { code: 'overloaded', message: 'x' } } });
        onEvent({ type: 'reset' });
        onEvent({ type: 'thinking', text: 'hmm' });
        onEvent({ type: 'text', text: 'good' });
        return { parts: [{ type: 'text', text: 'good' }], stopReason: 'end' };
      },
    ]);
    await h.service.send(h.sessionId, 'go');
    await h.finished();
    const types = h.events.map((e) => e.type);
    expect(types).toContain('retrying');
    expect(types).toContain('draft_discarded');
    expect(types).toContain('draft_thinking');
  });

  it('stops after maxSteps', async () => {
    let i = 0;
    const loop: Step = (req, onEvent) => calls({ id: `loop${++i}`, name: 'read_file', input: { path: 'x' } })(req, onEvent);
    const h = await setup([], { settings: { maxSteps: 3 }, fallback: loop });
    await h.service.send(h.sessionId, 'go');
    expect((await h.finished()).reason).toBe('max_steps');
    expect(h.provider.requests).toHaveLength(3);
    expectInvariant((await persisted(h)).messages);
  });

  it('rejects a second send while busy, and validates model / provider / text', async () => {
    const h = await setup([calls({ id: 'c1', name: 'write_file', input: { path: 'a', text: '' } })]);
    await h.service.send(h.sessionId, 'go');
    await expect(h.service.send(h.sessionId, 'again')).rejects.toMatchObject({ info: { code: 'busy' } });
    await h.service.cancel(h.sessionId);
    await h.finished();
    await expect(h.service.send(h.sessionId, '   ')).rejects.toMatchObject({ info: { code: 'invalid_input' } });
    await expect(h.service.send('missing', 'x')).rejects.toBeInstanceOf(AiaError);

    const h2 = await setup([], { settings: { defaultModel: null } });
    await expect(h2.service.send(h2.sessionId, 'x')).rejects.toMatchObject({ info: { code: 'no_model' } });
    await expect(h2.service.setModel(h2.sessionId, { providerId: 'zzz', modelId: 'm' })).rejects.toMatchObject({ info: { code: 'no_provider' } });
    await expect(h2.service.createSession({ projectPath: join(projectDir, 'nope') })).rejects.toMatchObject({ info: { code: 'no_project' } });
  });

  it('strips replay from snapshots but keeps it for the provider', async () => {
    const h = await setup([
      () => ({ parts: [{ type: 'text', text: 'a' }], stopReason: 'end', replay: { kind: 'anthropic', model: 'm1', data: { secret: 1 } } }),
      text('b'),
    ]);
    await h.service.send(h.sessionId, 'one');
    await h.finished();
    const snap = await h.service.openSession(h.sessionId);
    expect(snap.session.messages.some((m) => m.role === 'assistant' && 'replay' in m)).toBe(false);
    h.events.length = 0;
    await h.service.send(h.sessionId, 'two');
    await h.finished();
    const sent = h.provider.requests[1]!.messages.find((m) => m.role === 'assistant');
    expect(sent && sent.role === 'assistant' && sent.replay).toEqual({ kind: 'anthropic', model: 'm1', data: { secret: 1 } });
  });

  it('lists, renames and removes sessions; reloads from a real store', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'aia-agent-data-'));
    try {
      const store = new FileSessionStore(dataDir);
      const settings = new MemorySettings({ ...defaultSettings('en'), providers: [PROVIDER], defaultModel: { providerId: 'p1', modelId: 'm1' } });
      const provider = new ScriptedProvider([text('hi')]);
      const service = createAgentService({ settings, sessions: store, providers: fakeRegistry(provider), tools: fakeTools() });
      const snap = await service.createSession({ projectPath: projectDir });
      const done = new Promise<void>((r) => service.onEvent((e) => e.type === 'run_finished' && r()));
      await service.send(snap.session.id, 'hello');
      await done;
      await service.renameSession(snap.session.id, 'Renamed');
      await service.dispose();

      const fresh = createAgentService({ settings, sessions: store, providers: fakeRegistry(provider), tools: fakeTools() });
      const list = await fresh.listSessions();
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ title: 'Renamed', messageCount: 2 });
      const reopened = await fresh.openSession(snap.session.id);
      expect(reopened.session.messages).toHaveLength(2);
      await fresh.removeSession(snap.session.id);
      expect(await fresh.listSessions()).toEqual([]);
      await expect(fresh.openSession(snap.session.id)).rejects.toMatchObject({ info: { code: 'not_found' } });
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

// ----------------------------------------------------------------- compaction

/** Text reply with explicit usage (and optional Anthropic-style replay data). */
const reply = (t: string, inputTokens = 100, replay?: unknown): Step => (_req, onEvent) => {
  onEvent({ type: 'text', text: t });
  return {
    parts: [{ type: 'text', text: t }],
    stopReason: 'end',
    usage: { inputTokens, outputTokens: 5 },
    ...(replay ? { replay: { kind: 'anthropic' as const, model: 'm1', data: replay } } : {}),
  };
};

const summaryReply = (t = 'SUMMARY TEXT'): Step => () => ({
  parts: [{ type: 'text', text: t }],
  stopReason: 'end',
  usage: { inputTokens: 300, outputTokens: 40 },
});

const contextTooLong: Step = () => ({
  parts: [],
  stopReason: 'error',
  error: { code: 'context_length', message: 'prompt is too long: 9000 tokens > 8192 maximum', status: 400 },
});

/** Window of the fake provider: 8192 tokens -> automatic compaction above 6144. */
const OVER_LIMIT = 7_000;

async function runTurn(h: Harness, text: string): Promise<Extract<AgentEvent, { type: 'run_finished' }>> {
  h.events.length = 0;
  await h.service.send(h.sessionId, text);
  return h.finished();
}

function userTexts(messages: ChatMessage[]): string[] {
  return messages.flatMap((m) => (m.role === 'user' ? [m.text] : []));
}

describe('context compaction', () => {
  it('compacts automatically before a request when the context is over the threshold', async () => {
    const h = await setup([reply('first answer', OVER_LIMIT), summaryReply(), reply('second answer')]);
    await runTurn(h, 'one OLD-REQUEST');
    const fin = await runTurn(h, 'two');
    expect(fin.reason).toBe('completed');

    const [, summaryReq, mainReq] = h.provider.requests;
    expect(summaryReq!.tools).toEqual([]);
    expect(summaryReq!.system).toContain('summarizing a conversation');
    expect(userTexts(summaryReq!.messages)[0]).toContain('OLD-REQUEST');
    expect(userTexts(summaryReq!.messages)[0]).toContain('first answer');
    const sent = mainReq!.messages;
    expect(sent.map((m) => m.role)).toEqual(['user', 'user']);
    expect((sent[0] as UserMessage).text).toMatch(/^\[Context summary\][\s\S]*SUMMARY TEXT/);
    expect(JSON.stringify(sent)).not.toContain('OLD-REQUEST');

    const types = h.events.map((e) => e.type);
    expect(types.indexOf('compaction_started')).toBeLessThan(types.indexOf('compaction_finished'));
    expect(types.indexOf('compaction_finished')).toBeLessThan(types.indexOf('draft_started'));
    const done = h.events.find((e) => e.type === 'compaction_finished');
    const snap = await h.service.openSession(h.sessionId);
    const msgs = snap.session.messages;
    expect(msgs.map((m) => (m.role === 'user' && m.kind === 'summary' ? 'summary' : m.role))).toEqual([
      'user',
      'assistant',
      'summary',
      'user',
      'assistant',
    ]);
    const summary = msgs[2] as UserMessage;
    expect(done && done.type === 'compaction_finished' && done.beforeMessageId).toBe(msgs[3]!.id);
    expect(summary.text).toBe('SUMMARY TEXT');
    expect(summary.compaction).toMatchObject({ trigger: 'auto', summarizedCount: 2, lastMessageId: msgs[3]!.id });
    expect(summary.compaction!.tokensBefore).toBeGreaterThan(OVER_LIMIT);
    expect(summary.compaction!.tokensAfter).toBeLessThan(summary.compaction!.tokensBefore);
    // summarization usage is counted in the totals
    expect(snap.session.usage.inputTokens).toBe(OVER_LIMIT + 300 + 100);
    expect(snap.run.compaction).toBeNull();
    // the next turn does not compact again (the old usage predates the summary)
    h.provider.steps.push(reply('third answer'));
    await runTurn(h, 'three');
    expect(h.provider.requests).toHaveLength(4);
    expect((await persisted(h)).messages.filter((m) => m.role === 'user' && m.kind === 'summary')).toHaveLength(1);
  });

  it('compacts between tool steps of one run without splitting tool calls from results', async () => {
    const longPath = 'p'.repeat(8_000);
    const bigCall: Step = (_req, onEvent) => {
      onEvent({ type: 'tool_call', index: 0, id: 'c1', name: 'read_file' });
      return {
        parts: [{ type: 'tool_call', id: 'c1', name: 'read_file', input: { path: longPath } }],
        stopReason: 'tool_use',
        usage: { inputTokens: OVER_LIMIT, outputTokens: 10 },
      };
    };
    const h = await setup([reply('hello'), bigCall, summaryReply('MID-RUN SUMMARY'), reply('done')]);
    await runTurn(h, 'first');
    const fin = await runTurn(h, 'please GO-REQUEST');
    expect(fin.reason).toBe('completed');
    expect(executed).toEqual([`read:${longPath}`]);
    const mainReq = h.provider.requests[3]!;
    expect(mainReq.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    const summaryText = (mainReq.messages[0] as UserMessage).text;
    expect(summaryText).toContain('MID-RUN SUMMARY');
    // the latest user request was summarized away, so it is kept verbatim
    expect(summaryText).toContain('please GO-REQUEST');
    expectInvariant(mainReq.messages);
    const snap = await h.service.openSession(h.sessionId);
    expectInvariant(snap.session.messages.filter((m) => !(m.role === 'user' && m.kind === 'summary')));
  });

  it('keeps provider replay data on kept messages and never sends summarized ones', async () => {
    const h = await setup([reply('a1', 100, ['REPLAY-A']), reply('a2', OVER_LIMIT, ['REPLAY-B']), summaryReply(), reply('a3')]);
    await runTurn(h, 'one');
    await runTurn(h, 'two');
    await runTurn(h, 'three');
    const sent = h.provider.requests[3]!.messages;
    expect(userTexts(sent).slice(1)).toEqual(['two', 'three']);
    const replays = sent.flatMap((m) => (m.role === 'assistant' && m.replay ? [m.replay.data] : []));
    expect(replays).toEqual([['REPLAY-B']]);
  });

  it('compacts once and retries when the provider reports a too-long context', async () => {
    const h = await setup([reply('first answer'), contextTooLong, summaryReply(), reply('after retry')]);
    await runTurn(h, 'one');
    const fin = await runTurn(h, 'two');
    expect(fin.reason).toBe('completed');
    expect(h.provider.requests).toHaveLength(4);
    expect(h.provider.requests[2]!.tools).toEqual([]);
    const snap = await h.service.openSession(h.sessionId);
    expect(snap.session.messages.some((m) => m.role === 'assistant' && m.error)).toBe(false);
    const summary = snap.session.messages.find((m) => m.role === 'user' && m.kind === 'summary') as UserMessage;
    expect(summary.compaction?.trigger).toBe('overflow');
    expect(h.events.filter((e) => e.type === 'draft_discarded')).toHaveLength(1);
  });

  it('surfaces the context error when there is nothing to compact or it happens again', async () => {
    const h = await setup([contextTooLong]);
    const fin = await runTurn(h, 'only message');
    expect(fin.reason).toBe('error');
    expect(fin.error?.code).toBe('context_length');
    expect(h.provider.requests).toHaveLength(1);

    const h2 = await setup([reply('first'), contextTooLong, summaryReply(), contextTooLong]);
    await runTurn(h2, 'one');
    const fin2 = await runTurn(h2, 'two');
    expect(fin2.error?.code).toBe('context_length');
    expect(h2.provider.requests).toHaveLength(4); // one compaction, one retry, no loop
  });

  it('leaves the session unchanged when summarization fails and continues the run', async () => {
    const failing: Step = () => ({ parts: [], stopReason: 'error', error: { code: 'network', message: 'offline' } });
    const h = await setup([reply('first answer', OVER_LIMIT), failing, reply('second answer', OVER_LIMIT)]);
    await runTurn(h, 'one');
    const fin = await runTurn(h, 'two');
    expect(fin.reason).toBe('completed');
    expect(h.events.some((e) => e.type === 'compaction_failed' && e.error.code === 'network')).toBe(true);
    expect(h.provider.requests[2]!.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    const snap = await h.service.openSession(h.sessionId);
    expect(snap.session.messages.some((m) => m.role === 'user' && m.kind === 'summary')).toBe(false);
    expect(snap.run.compaction).toMatchObject({ status: 'failed', error: { code: 'network' } });
  });

  it('can be cancelled while summarizing', async () => {
    const hanging: Step = (req) =>
      new Promise((resolve) => req.signal.addEventListener('abort', () => resolve({ parts: [], stopReason: 'cancelled' })));
    const h = await setup([reply('first answer', OVER_LIMIT), hanging]);
    await runTurn(h, 'one');
    h.events.length = 0;
    await h.service.send(h.sessionId, 'two');
    await h.waitFor((e) => e.type === 'compaction_started');
    await h.service.cancel(h.sessionId);
    const fin = await h.finished();
    expect(fin.reason).toBe('cancelled');
    expect(h.provider.requests).toHaveLength(2);
    const snap = await h.service.openSession(h.sessionId);
    expect(snap.session.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(snap.run.compaction).toBeNull();
  });

  it('does not compact when automatic compaction is off', async () => {
    const h = await setup([reply('first answer', OVER_LIMIT), contextTooLong], { settings: { autoCompact: false } });
    await runTurn(h, 'one');
    const fin = await runTurn(h, 'two');
    expect(fin.error?.code).toBe('context_length');
    expect(h.provider.requests).toHaveLength(2);
    expect(h.events.some((e) => e.type === 'compaction_started')).toBe(false);
  });

  it('honours the configured threshold', async () => {
    // 5000 of 8192 tokens (~61 %): below the default 80 %, above 50 %
    const h = await setup([reply('a', 5_000), reply('b')]);
    await runTurn(h, 'one');
    await runTurn(h, 'two');
    expect(h.provider.requests).toHaveLength(2);

    const low = await setup([reply('a', 5_000), summaryReply(), reply('b')], { settings: { compactThresholdPct: 50 } });
    await runTurn(low, 'one');
    await runTurn(low, 'two');
    expect(low.provider.requests).toHaveLength(3);
    expect(low.provider.requests[1]!.tools).toEqual([]);
  });

  it('compacts on demand, keeping the latest exchange', async () => {
    const h = await setup([reply('a1'), reply('a2'), summaryReply('MANUAL SUMMARY')]);
    await expect(h.service.compact(h.sessionId)).rejects.toMatchObject({ info: { code: 'invalid_input' } });
    await runTurn(h, 'one');
    await runTurn(h, 'two');
    h.events.length = 0;
    await h.service.compact(h.sessionId);
    const fin = await h.finished();
    expect(fin.reason).toBe('completed');
    expect(h.events.map((e) => e.type)).toEqual([
      'run_started',
      'compaction_started',
      'compaction_finished',
      'session_updated',
      'run_finished',
    ]);
    const snap = await h.service.openSession(h.sessionId);
    expect(snap.session.messages.map((m) => (m.role === 'user' && m.kind === 'summary' ? 'summary' : m.role))).toEqual([
      'user',
      'assistant',
      'summary',
      'user',
      'assistant',
    ]);
    expect((snap.session.messages[2] as UserMessage).compaction?.trigger).toBe('manual');
    expect(snap.session.contextTokens).toBe((snap.session.messages[2] as UserMessage).compaction?.tokensAfter);
    // nothing new to compact right after
    await expect(h.service.compact(h.sessionId)).rejects.toMatchObject({ info: { code: 'invalid_input' } });
  });

  it('rejects manual compaction while a run is active and cancels cleanly', async () => {
    const hanging: Step = (req) =>
      new Promise((resolve) => req.signal.addEventListener('abort', () => resolve({ parts: [], stopReason: 'cancelled' })));
    const h = await setup([reply('a1'), reply('a2'), hanging]);
    await runTurn(h, 'one');
    await runTurn(h, 'two');
    h.events.length = 0;
    await h.service.compact(h.sessionId);
    await h.waitFor((e) => e.type === 'compaction_started');
    await expect(h.service.send(h.sessionId, 'three')).rejects.toMatchObject({ info: { code: 'busy' } });
    await expect(h.service.compact(h.sessionId)).rejects.toMatchObject({ info: { code: 'busy' } });
    await h.service.cancel(h.sessionId);
    expect((await h.finished()).reason).toBe('cancelled');
    const snap = await h.service.openSession(h.sessionId);
    expect(snap.session.messages).toHaveLength(4);
  });

  it('persists the summary and restores it from a real store', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'aia-compact-data-'));
    try {
      const store = new FileSessionStore(dataDir);
      const settings = new MemorySettings({ ...defaultSettings('en'), providers: [PROVIDER], defaultModel: { providerId: 'p1', modelId: 'm1' } });
      const provider = new ScriptedProvider([reply('a1', OVER_LIMIT), summaryReply('STORED SUMMARY'), reply('a2'), reply('a3')]);
      const service = createAgentService({ settings, sessions: store, providers: fakeRegistry(provider), tools: fakeTools() });
      const snap = await service.createSession({ projectPath: projectDir });
      for (const text of ['one', 'two']) {
        const done = new Promise<void>((r) => {
          const off = service.onEvent((e) => {
            if (e.type === 'run_finished') {
              off();
              r();
            }
          });
        });
        await service.send(snap.session.id, text);
        await done;
      }
      await service.dispose();

      const fresh = createAgentService({ settings, sessions: store, providers: fakeRegistry(provider), tools: fakeTools() });
      const reopened = await fresh.openSession(snap.session.id);
      const summary = reopened.session.messages.find((m) => m.role === 'user' && m.kind === 'summary') as UserMessage;
      expect(summary.text).toBe('STORED SUMMARY');
      expect(summary.compaction?.trigger).toBe('auto');
      expect(reopened.session.messages).toHaveLength(5);
      const done = new Promise<void>((r) => fresh.onEvent((e) => e.type === 'run_finished' && r()));
      await fresh.send(snap.session.id, 'three');
      await done;
      expect(userTexts(provider.requests.at(-1)!.messages).slice(1)).toEqual(['two', 'three']);
      await fresh.dispose();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe('history helpers', () => {
  it('sends messages from the last summary onward', () => {
    const msgs: ChatMessage[] = [
      { id: '1', role: 'user', createdAt: 0, text: 'old' },
      { id: '2', role: 'user', createdAt: 0, text: 'summary', kind: 'summary' },
      { id: '3', role: 'user', createdAt: 0, text: 'new' },
    ];
    expect(contextMessages(msgs).map((m) => m.id)).toEqual(['2', '3']);
  });

  it('repairs interrupted tool calls', () => {
    const msgs: ChatMessage[] = [
      { id: '1', role: 'user', createdAt: 0, text: 'x' },
      {
        id: '2',
        role: 'assistant',
        createdAt: 0,
        model: { providerId: 'p', modelId: 'm' },
        stopReason: 'tool_use',
        parts: [
          { type: 'tool_call', id: 'a', name: 't', input: {} },
          { type: 'tool_call', id: 'b', name: 't', input: {} },
        ],
      },
      { id: '3', role: 'tool', createdAt: 0, results: [{ toolCallId: 'a', toolName: 't', content: 'ok', isError: false }] },
    ];
    const fixed = repairHistory(msgs, 5, () => 'new');
    expectInvariant(fixed);
    expect((fixed[2] as ToolMessage).results[1]?.isError).toBe(true);
    const missing = repairHistory(msgs.slice(0, 2), 5, () => 'new');
    expect(missing).toHaveLength(3);
    expectInvariant(missing);
  });
});

describe('system prompt', () => {
  it('includes environment, project and custom instructions', async () => {
    await writeFile(join(projectDir, 'AGENTS.md'), 'Use tabs.');
    const pi = await loadProjectInstructions(projectDir);
    expect(pi).toEqual({ file: 'AGENTS.md', text: 'Use tabs.' });
    const prompt = buildSystemPrompt({
      projectPath: 'C:\\proj',
      shell: 'pwsh',
      now: new Date(2026, 0, 2, 13, 45).getTime(),
      projectInstructions: pi,
      customInstructions: 'Be brief.',
    });
    expect(prompt).toContain('2026-01-02');
    expect(prompt).not.toContain('13:45');
    expect(prompt).toContain('PowerShell 7');
    expect(prompt).toContain('Use tabs.');
    expect(prompt).toContain('Be brief.');
    // keep it small for local models (~4 chars per token)
    expect(buildSystemPrompt({ projectPath: 'C:\\p', shell: 'powershell', now: 0 }).length).toBeLessThan(3600);
  });
});
