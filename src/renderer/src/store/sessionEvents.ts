/**
 * Pure state transitions for sessions driven by the agent event stream.
 * Kept free of React/zustand so it can be unit tested.
 */
import type { AgentEvent } from '@shared/ipc';
import { applyAgentEvent } from '@shared/runState';
import type { RunState, Session, SessionMeta, SessionSnapshot } from '@shared/types';

/** Sidebar indicator for any session, loaded or not. */
export interface SessionIndicator {
  running: boolean;
  pendingApprovalIds: string[];
}

export interface SessionsSlice {
  sessions: SessionMeta[];
  open: Record<string, SessionSnapshot>;
  indicators: Record<string, SessionIndicator>;
}

export const IDLE_INDICATOR: SessionIndicator = { running: false, pendingApprovalIds: [] };

export function indicatorFromRun(run: RunState): SessionIndicator {
  return { running: run.running, pendingApprovalIds: run.pendingApprovals.map((a) => a.id) };
}

export function toMeta(s: Session | SessionMeta): SessionMeta {
  return {
    id: s.id,
    title: s.title,
    projectPath: s.projectPath,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    model: s.model,
    messageCount: s.messageCount,
  };
}

export function sortSessions(list: SessionMeta[]): SessionMeta[] {
  return [...list].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function upsertMeta(list: SessionMeta[], meta: SessionMeta): SessionMeta[] {
  const idx = list.findIndex((s) => s.id === meta.id);
  if (idx === -1) return sortSessions([...list, meta]);
  const next = [...list];
  next[idx] = meta;
  return sortSessions(next);
}

function sameIndicator(a: SessionIndicator | undefined, b: SessionIndicator): boolean {
  if (!a) return !b.running && b.pendingApprovalIds.length === 0;
  return (
    a.running === b.running &&
    a.pendingApprovalIds.length === b.pendingApprovalIds.length &&
    a.pendingApprovalIds.every((id, i) => id === b.pendingApprovalIds[i])
  );
}

function nextIndicator(prev: SessionIndicator | undefined, event: AgentEvent): SessionIndicator {
  const cur = prev ?? IDLE_INDICATOR;
  switch (event.type) {
    case 'run_started':
      return { running: true, pendingApprovalIds: [] };
    case 'run_finished':
      return IDLE_INDICATOR;
    case 'approval_requested':
      return {
        running: true,
        pendingApprovalIds: cur.pendingApprovalIds.includes(event.approval.id)
          ? cur.pendingApprovalIds
          : [...cur.pendingApprovalIds, event.approval.id],
      };
    case 'approval_resolved':
      return { ...cur, pendingApprovalIds: cur.pendingApprovalIds.filter((id) => id !== event.approvalId) };
    case 'draft_started':
    case 'draft_text':
    case 'draft_thinking':
    case 'draft_tool_call':
    case 'draft_tool_input':
    case 'retrying':
    case 'compaction_started':
    case 'tool_started':
    case 'tool_output':
    case 'tool_finished':
      return cur.running ? cur : { ...cur, running: true };
    default:
      return cur;
  }
}

function patchSession(snap: SessionSnapshot, event: AgentEvent): Session {
  const s = snap.session;
  switch (event.type) {
    case 'message_added': {
      if (s.messages.some((m) => m.id === event.message.id)) return s;
      const messages = [...s.messages, event.message];
      return { ...s, messages, messageCount: Math.max(s.messageCount + 1, messages.length) };
    }
    case 'compaction_finished': {
      if (s.messages.some((m) => m.id === event.message.id)) return s;
      const idx = event.beforeMessageId ? s.messages.findIndex((m) => m.id === event.beforeMessageId) : -1;
      const messages =
        idx === -1 ? [...s.messages, event.message] : [...s.messages.slice(0, idx), event.message, ...s.messages.slice(idx)];
      return { ...s, messages, messageCount: Math.max(s.messageCount + 1, messages.length) };
    }
    case 'todos_updated':
      return { ...s, todos: event.todos };
    case 'session_updated':
      return {
        ...s,
        ...toMeta(event.meta),
        usage: event.usage,
        contextTokens: event.contextTokens,
        permissionMode: event.permissionMode,
        commandRules: event.commandRules,
      };
    default:
      return s;
  }
}

/** Applies one agent event. Returns the same object when nothing changed. */
export function reduceAgentEvent(state: SessionsSlice, event: AgentEvent): SessionsSlice {
  const id = event.sessionId;
  let { sessions, open, indicators } = state;

  const snap = open[id];
  if (snap) {
    const run = applyAgentEvent(snap.run, event);
    const session = patchSession(snap, event);
    if (run !== snap.run || session !== snap.session) {
      open = { ...open, [id]: { session, run } };
    }
  }

  if (event.type === 'session_updated') {
    sessions = upsertMeta(sessions, toMeta(event.meta));
  }

  const ind = nextIndicator(indicators[id], event);
  if (!sameIndicator(indicators[id], ind)) indicators = { ...indicators, [id]: ind };

  if (sessions === state.sessions && open === state.open && indicators === state.indicators) return state;
  return { sessions, open, indicators };
}

/** Stores a snapshot from sessions:open / sessions:create (authoritative). */
export function applySnapshot(state: SessionsSlice, snap: SessionSnapshot): SessionsSlice {
  const id = snap.session.id;
  return {
    sessions: upsertMeta(state.sessions, toMeta(snap.session)),
    open: { ...state.open, [id]: snap },
    indicators: { ...state.indicators, [id]: indicatorFromRun(snap.run) },
  };
}

export function removeSession(state: SessionsSlice, sessionId: string): SessionsSlice {
  const { [sessionId]: _o, ...open } = state.open;
  const { [sessionId]: _i, ...indicators } = state.indicators;
  return { sessions: state.sessions.filter((s) => s.id !== sessionId), open, indicators };
}

export function renameSession(state: SessionsSlice, sessionId: string, title: string): SessionsSlice {
  const snap = state.open[sessionId];
  return {
    ...state,
    sessions: state.sessions.map((s) => (s.id === sessionId ? { ...s, title } : s)),
    open: snap ? { ...state.open, [sessionId]: { ...snap, session: { ...snap.session, title } } } : state.open,
  };
}
