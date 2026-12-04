import { describe, expect, it } from 'vitest';
import {
  canCompact,
  contextBudget,
  contextMessages,
  defaultContextWindow,
  estimateContextTokens,
  estimateTextTokens,
  renderTranscript,
  selectCut,
  summaryWithLatestRequest,
} from './compaction';
import { applyAgentEvent, emptyRunState } from './runState';
import type { AssistantMessage, ChatMessage, ProviderConfig, ToolMessage, UserMessage } from './types';

const user = (id: string, text = `user ${id}`): UserMessage => ({ id, role: 'user', createdAt: 0, text });
const summary = (id: string, lastMessageId: string | null = null): UserMessage => ({
  id,
  role: 'user',
  createdAt: 0,
  text: 'previous summary',
  kind: 'summary',
  compaction: { trigger: 'auto', tokensBefore: 100, tokensAfter: 10, summarizedCount: 2, lastMessageId },
});
const asst = (id: string, text = `answer ${id}`, usage?: AssistantMessage['usage']): AssistantMessage => ({
  id,
  role: 'assistant',
  createdAt: 0,
  parts: [{ type: 'text', text }],
  model: { providerId: 'p', modelId: 'm' },
  stopReason: 'end',
  ...(usage ? { usage } : {}),
});
const call = (id: string): AssistantMessage => ({
  id,
  role: 'assistant',
  createdAt: 0,
  parts: [{ type: 'tool_call', id: `c-${id}`, name: 'read_file', input: { path: 'a.txt' } }],
  model: { providerId: 'p', modelId: 'm' },
  stopReason: 'tool_use',
});
const result = (id: string, content = 'ok'): ToolMessage => ({
  id,
  role: 'tool',
  createdAt: 0,
  results: [{ toolCallId: `c-${id}`, toolName: 'read_file', content, isError: false }],
});

const provider = (patch: Partial<ProviderConfig> = {}): ProviderConfig => ({
  id: 'p',
  preset: 'openai',
  kind: 'openai',
  name: 'P',
  baseUrl: 'http://x',
  hasApiKey: true,
  apiKeyHint: null,
  models: [],
  modelsFetchedAt: null,
  toolMode: 'auto',
  contextLength: null,
  createdAt: 0,
  ...patch,
});

describe('selectCut', () => {
  it('never starts the tail with a tool message', () => {
    const ctx: ChatMessage[] = [user('u1'), call('a1'), result('t1'), call('a2'), result('t2'), call('a3'), result('t3')];
    for (const budget of [0, 10, 30, 60, 1_000_000]) {
      const cut = selectCut(ctx, { tailBudget: budget });
      expect(cut).not.toBeNull();
      expect(ctx[cut!]!.role).not.toBe('tool');
    }
  });

  it('keeps as much as fits in the tail budget, but at least the last message group', () => {
    const big = 'x'.repeat(3500); // ~1000 tokens
    const ctx: ChatMessage[] = [user('u1', big), asst('a1', big), user('u2', big), asst('a2', big), user('u3', 'short')];
    expect(selectCut(ctx, { tailBudget: 1_000_000 })).toBe(2); // the summary must replace >= 2 messages
    expect(selectCut(ctx, { tailBudget: 2_000 })).toBe(3);
    expect(selectCut(ctx, { tailBudget: 50 })).toBe(4);
    expect(selectCut(ctx, { tailBudget: 0 })).toBe(4); // nothing fits: keep only the latest message
  });

  it('summarizes an earlier summary together with newer messages', () => {
    const ctx: ChatMessage[] = [summary('s1'), user('u2'), asst('a2'), user('u3')];
    expect(selectCut(ctx, { tailBudget: 1_000_000 })).toBe(3);
    expect(selectCut([summary('s1'), user('u2'), asst('a2')], { tailBudget: 1_000_000 })).toBeNull();
  });

  it('returns null when there is too little to compact', () => {
    expect(selectCut([], { tailBudget: 100 })).toBeNull();
    expect(selectCut([user('u1'), asst('a1')], { tailBudget: 100 })).toBeNull();
    // only tool messages after the minimum cut -> no valid cut
    expect(selectCut([user('u1'), call('a1'), result('t1')], { tailBudget: 0 })).toBeNull();
  });

  it('manual compaction keeps at most the latest exchange', () => {
    const ctx: ChatMessage[] = [user('u1'), asst('a1'), user('u2'), asst('a2'), user('u3'), call('a3'), result('t3'), asst('a4')];
    expect(selectCut(ctx, { tailBudget: 1_000_000, manual: true })).toBe(4);
    expect(selectCut(ctx, { tailBudget: 1_000_000 })).toBe(2);
    expect(canCompact(ctx)).toBe(true);
    expect(canCompact([user('u1'), asst('a1')])).toBe(false);
    expect(canCompact([user('u0'), asst('a0'), summary('s1'), user('u1'), asst('a1')])).toBe(false);
    expect(canCompact([user('u0'), asst('a0'), summary('s1'), user('u1'), asst('a1'), user('u2'), asst('a2')])).toBe(true);
  });
});

describe('context size and threshold', () => {
  it('estimates tokens conservatively for Georgian text', () => {
    expect(estimateTextTokens('abcd'.repeat(100))).toBeGreaterThanOrEqual(100);
    expect(estimateTextTokens('გამარჯობა')).toBeGreaterThanOrEqual(7);
    expect(estimateTextTokens('')).toBe(0);
  });

  it('uses the last reported usage plus an estimate for newer messages', () => {
    const ctx: ChatMessage[] = [user('u1'), asst('a1', 'x', { inputTokens: 5000, outputTokens: 200 }), user('u2', 'y'.repeat(350))];
    const est = estimateContextTokens(ctx, 999);
    expect(est).toBeGreaterThan(5200 + 90);
    expect(est).toBeLessThan(5200 + 120);
  });

  it('falls back to a character estimate (with overhead) without usage', () => {
    const ctx: ChatMessage[] = [user('u1', 'z'.repeat(700))];
    const est = estimateContextTokens(ctx, 1000);
    expect(est).toBeGreaterThan(1200);
    expect(est).toBeLessThan(1220);
  });

  it('ignores usage reported before the last compaction', () => {
    const ctx: ChatMessage[] = [summary('s', 'a1'), asst('a1', 'x', { inputTokens: 90_000, outputTokens: 10 }), user('u2')];
    expect(estimateContextTokens(ctx, 500)).toBeLessThan(1_000);
    const later = [...ctx, asst('a2', 'y', { inputTokens: 3_000, outputTokens: 10 })];
    expect(estimateContextTokens(later, 500)).toBe(3_010);
  });

  it('derives the window from provider, model or a default and leaves room for the reply', () => {
    const withModel = provider({ models: [{ id: 'm', contextWindow: 100_000, maxOutputTokens: 4_000, source: 'fetched' }] });
    expect(contextBudget(withModel, 'm', 80)).toEqual({ window: 100_000, reserve: 4_000, limit: 80_000 });
    expect(contextBudget(withModel, 'm', 99).limit).toBe(95_000); // clamped to 95 %
    const ollama = provider({ preset: 'ollama', kind: 'ollama', contextLength: 16_384 });
    expect(contextBudget(ollama, 'llama', 90)).toEqual({ window: 16_384, reserve: 4_096, limit: 12_288 });
    expect(contextBudget(provider({ preset: 'lmstudio' }), 'x', 80).window).toBe(8_192);
    expect(defaultContextWindow(provider({ preset: 'anthropic', kind: 'anthropic' }))).toBe(200_000);
    expect(defaultContextWindow(null)).toBe(32_000);
  });
});

describe('summary helpers', () => {
  it('sends only messages from the last summary on', () => {
    const msgs: ChatMessage[] = [user('u1'), summary('s1'), user('u2'), summary('s2'), user('u3')];
    expect(contextMessages(msgs).map((m) => m.id)).toEqual(['s2', 'u3']);
  });

  it('renders a transcript that fits the budget, keeping the first and the latest entries', () => {
    const msgs: ChatMessage[] = [summary('s'), ...Array.from({ length: 40 }, (_, i) => user(`u${i}`, `message ${i} ${'w'.repeat(400)}`))];
    const text = renderTranscript(msgs, 1_000);
    expect(estimateTextTokens(text)).toBeLessThan(1_100);
    expect(text).toContain('previous summary');
    expect(text).toContain('message 39');
    expect(text).toMatch(/messages omitted/);
    expect(renderTranscript([call('a1'), result('a1', 'R'.repeat(10_000))], 100_000)).toMatch(/characters omitted/);
  });

  it('appends the latest request verbatim when it was summarized', () => {
    expect(summaryWithLatestRequest('S', null)).toBe('S');
    expect(summaryWithLatestRequest('S', user('u', 'fix the bug'))).toContain('fix the bug');
  });
});

describe('run state for compaction events', () => {
  it('tracks running, failed and cancelled compactions', () => {
    let s = applyAgentEvent(emptyRunState(), { sessionId: 'x', type: 'run_started', runId: 'r' });
    s = applyAgentEvent(s, { sessionId: 'x', type: 'compaction_started', trigger: 'auto' });
    expect(s.compaction).toEqual({ status: 'running', trigger: 'auto' });
    const done = applyAgentEvent(s, { sessionId: 'x', type: 'compaction_finished', message: summary('s'), beforeMessageId: null });
    expect(done.compaction).toBeNull();
    const cancelled = applyAgentEvent(s, {
      sessionId: 'x',
      type: 'compaction_failed',
      trigger: 'auto',
      error: { code: 'cancelled', message: 'c' },
    });
    expect(cancelled.compaction).toBeNull();
    const failed = applyAgentEvent(s, { sessionId: 'x', type: 'compaction_failed', trigger: 'manual', error: { code: 'network', message: 'n' } });
    expect(failed.compaction).toMatchObject({ status: 'failed', trigger: 'manual' });
    const finished = applyAgentEvent(failed, { sessionId: 'x', type: 'run_finished', runId: 'r', reason: 'completed' });
    expect(finished.compaction?.status).toBe('failed');
    expect(applyAgentEvent(s, { sessionId: 'x', type: 'run_finished', runId: 'r', reason: 'cancelled' }).compaction).toBeNull();
    expect(applyAgentEvent(finished, { sessionId: 'x', type: 'run_started', runId: 'r2' }).compaction).toBeNull();
  });
});
