import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@shared/ipc';
import { emptyRunState } from '@shared/runState';
import type { CommandApproval, Session, SessionMeta, SessionSnapshot, UserMessage } from '@shared/types';
import { applySnapshot, reduceAgentEvent, removeSession, renameSession, type SessionsSlice } from './sessionEvents';

function meta(id: string, updatedAt = 1): SessionMeta {
  return { id, title: id, projectPath: 'C:\\p', createdAt: 0, updatedAt, model: null, messageCount: 0 };
}

function session(id: string): Session {
  return {
    ...meta(id),
    messages: [],
    todos: [],
    permissionMode: 'ask',
    commandRules: [],
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    contextTokens: null,
  };
}

function snapshot(id: string): SessionSnapshot {
  return { session: session(id), run: emptyRunState() };
}

const empty: SessionsSlice = { sessions: [], open: {}, indicators: {} };

function approval(id: string, sessionId: string): CommandApproval {
  return {
    id,
    sessionId,
    toolCallId: 'tc1',
    toolName: 'run_command',
    createdAt: 0,
    kind: 'command',
    command: 'npm test',
    cwd: 'C:\\p',
    shell: 'powershell',
    timeoutMs: 1000,
    suggestedRule: { type: 'prefix', prefix: 'npm test' },
  };
}

function run(state: SessionsSlice, ...events: AgentEvent[]): SessionsSlice {
  return events.reduce(reduceAgentEvent, state);
}

describe('reduceAgentEvent', () => {
  it('appends messages to open sessions (deduplicated) and clears the draft', () => {
    let s = applySnapshot(empty, snapshot('a'));
    s = run(
      s,
      { sessionId: 'a', type: 'run_started', runId: 'r1' },
      { sessionId: 'a', type: 'draft_started', messageId: 'm1', model: { providerId: 'p', modelId: 'x' } },
      { sessionId: 'a', type: 'draft_text', text: 'Hel' },
      { sessionId: 'a', type: 'draft_text', text: 'lo' },
    );
    expect(s.open.a?.run.draft?.parts).toEqual([{ type: 'text', text: 'Hello' }]);
    const message = {
      id: 'm1',
      role: 'assistant' as const,
      createdAt: 1,
      parts: [{ type: 'text' as const, text: 'Hello' }],
      model: { providerId: 'p', modelId: 'x' },
      stopReason: 'end' as const,
    };
    s = run(s, { sessionId: 'a', type: 'message_added', message }, { sessionId: 'a', type: 'message_added', message });
    expect(s.open.a?.session.messages).toHaveLength(1);
    expect(s.open.a?.run.draft).toBeNull();
    expect(s.indicators.a?.running).toBe(true);
  });

  it('patches todos and metadata', () => {
    let s = applySnapshot(empty, snapshot('a'));
    s = run(s, { sessionId: 'a', type: 'todos_updated', todos: [{ id: '1', content: 'x', status: 'pending' }] });
    expect(s.open.a?.session.todos).toHaveLength(1);
    s = run(s, {
      sessionId: 'a',
      type: 'session_updated',
      meta: { ...meta('a', 5), title: 'Renamed' },
      usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
      contextTokens: 1234,
      permissionMode: 'accept_edits',
      commandRules: [{ type: 'exact', command: 'ls' }],
    });
    expect(s.open.a?.session.title).toBe('Renamed');
    expect(s.open.a?.session.contextTokens).toBe(1234);
    expect(s.open.a?.session.permissionMode).toBe('accept_edits');
    expect(s.open.a?.session.todos).toHaveLength(1);
    expect(s.sessions[0]?.title).toBe('Renamed');
  });

  it('tracks indicators for sessions that are not loaded', () => {
    let s: SessionsSlice = { ...empty, sessions: [meta('b')] };
    s = run(s, { sessionId: 'b', type: 'run_started', runId: 'r' });
    expect(s.indicators.b).toEqual({ running: true, pendingApprovalIds: [] });
    expect(s.open.b).toBeUndefined();
    s = run(s, { sessionId: 'b', type: 'approval_requested', approval: approval('ap1', 'b') });
    expect(s.indicators.b?.pendingApprovalIds).toEqual(['ap1']);
    s = run(s, { sessionId: 'b', type: 'approval_resolved', approvalId: 'ap1' });
    expect(s.indicators.b?.pendingApprovalIds).toEqual([]);
    s = run(s, { sessionId: 'b', type: 'run_finished', runId: 'r', reason: 'completed' });
    expect(s.indicators.b?.running).toBe(false);
  });

  it('returns the same state when nothing changes', () => {
    const s: SessionsSlice = { ...empty, sessions: [meta('c')] };
    expect(reduceAgentEvent(s, { sessionId: 'c', type: 'draft_discarded' })).toBe(s);
  });

  it('feeds open sessions through applyAgentEvent', () => {
    let s = applySnapshot(empty, snapshot('a'));
    s = run(
      s,
      { sessionId: 'a', type: 'run_started', runId: 'r' },
      { sessionId: 'a', type: 'approval_requested', approval: approval('ap1', 'a') },
    );
    expect(s.open.a?.run.pendingApprovals).toHaveLength(1);
    expect(s.open.a?.run.liveTools.tc1?.status).toBe('awaiting_approval');
    s = run(s, { sessionId: 'a', type: 'run_finished', runId: 'r', reason: 'error', error: { code: 'auth', message: 'x' } });
    expect(s.open.a?.run.lastEnd).toEqual({ reason: 'error', error: { code: 'auth', message: 'x' } });
    expect(s.indicators.a).toEqual({ running: false, pendingApprovalIds: [] });
  });

  it('inserts compaction summaries before the kept tail and tracks compaction state', () => {
    const user = (id: string): UserMessage => ({ id, role: 'user', createdAt: 0, text: id });
    let s = applySnapshot(empty, { ...snapshot('a'), session: { ...session('a'), messages: [user('u1'), user('u2'), user('u3')], messageCount: 3 } });
    s = run(s, { sessionId: 'a', type: 'run_started', runId: 'r' }, { sessionId: 'a', type: 'compaction_started', trigger: 'manual' });
    expect(s.open.a?.run.compaction).toEqual({ status: 'running', trigger: 'manual' });
    expect(s.indicators.a?.running).toBe(true);
    const summary: UserMessage = {
      id: 'sum',
      role: 'user',
      createdAt: 1,
      text: 'S',
      kind: 'summary',
      compaction: { trigger: 'manual', tokensBefore: 10, tokensAfter: 5, summarizedCount: 2, lastMessageId: 'u3' },
    };
    const done: AgentEvent = { sessionId: 'a', type: 'compaction_finished', message: summary, beforeMessageId: 'u3' };
    s = run(s, done, done);
    expect(s.open.a?.session.messages.map((m) => m.id)).toEqual(['u1', 'u2', 'sum', 'u3']);
    expect(s.open.a?.session.messageCount).toBe(4);
    expect(s.open.a?.run.compaction).toBeNull();
    // Unknown anchor (or null) appends.
    s = run(s, { ...done, message: { ...summary, id: 'sum2' }, beforeMessageId: null });
    expect(s.open.a?.session.messages.at(-1)?.id).toBe('sum2');
    s = run(s, {
      sessionId: 'a',
      type: 'compaction_failed',
      trigger: 'auto',
      error: { code: 'network', message: 'offline' },
    });
    expect(s.open.a?.run.compaction).toMatchObject({ status: 'failed', error: { code: 'network' } });
    s = run(s, { sessionId: 'a', type: 'run_finished', runId: 'r', reason: 'completed' });
    expect(s.open.a?.run.compaction?.status).toBe('failed');
    expect(s.indicators.a?.running).toBe(false);
  });

  it('sorts the list by updatedAt and supports rename/remove', () => {
    let s = applySnapshot(empty, snapshot('a'));
    s = applySnapshot(s, { ...snapshot('b'), session: { ...session('b'), updatedAt: 10 } });
    expect(s.sessions.map((m) => m.id)).toEqual(['b', 'a']);
    s = renameSession(s, 'a', 'New');
    expect(s.open.a?.session.title).toBe('New');
    s = removeSession(s, 'a');
    expect(s.sessions.map((m) => m.id)).toEqual(['b']);
    expect(s.open.a).toBeUndefined();
  });
});
