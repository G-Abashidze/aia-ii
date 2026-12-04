/**
 * Pure reducer for the transient run state. Used by the main process (to answer
 * sessions:open with an up-to-date snapshot) and by the renderer (to follow the
 * event stream), so both always agree.
 */
import type { AgentEvent } from './ipc';
import type { DraftPart, RunState } from './types';

/** Live command output kept per tool call (characters). */
export const LIVE_OUTPUT_CAP = 200_000;

export function emptyRunState(): RunState {
  return {
    running: false,
    runId: null,
    draft: null,
    pendingApprovals: [],
    liveTools: {},
    retry: null,
    lastEnd: null,
    compaction: null,
  };
}

function appendDelta(parts: DraftPart[], type: 'text' | 'thinking', text: string): DraftPart[] {
  const last = parts[parts.length - 1];
  if (last && last.type === type) {
    return [...parts.slice(0, -1), { type, text: last.text + text }];
  }
  return [...parts, { type, text }];
}

export function applyAgentEvent(state: RunState, event: AgentEvent): RunState {
  switch (event.type) {
    case 'run_started':
      return { ...emptyRunState(), running: true, runId: event.runId };
    case 'draft_started':
      return { ...state, retry: null, draft: { messageId: event.messageId, model: event.model, parts: [] } };
    case 'draft_text':
    case 'draft_thinking': {
      if (!state.draft) return state;
      const type = event.type === 'draft_text' ? 'text' : 'thinking';
      return { ...state, draft: { ...state.draft, parts: appendDelta(state.draft.parts, type, event.text) } };
    }
    case 'draft_tool_call': {
      if (!state.draft) return state;
      const part: DraftPart = { type: 'tool_call', index: event.index, id: event.id, name: event.name, inputText: '' };
      return { ...state, draft: { ...state.draft, parts: [...state.draft.parts, part] } };
    }
    case 'draft_tool_input': {
      if (!state.draft) return state;
      const parts = state.draft.parts.map((p) =>
        p.type === 'tool_call' && p.index === event.index ? { ...p, inputText: p.inputText + event.delta } : p,
      );
      return { ...state, draft: { ...state.draft, parts } };
    }
    case 'draft_discarded':
      return { ...state, draft: null };
    case 'retrying':
      return { ...state, retry: event.notice };
    case 'message_added': {
      if (event.message.role === 'assistant') return { ...state, draft: null, retry: null };
      if (event.message.role === 'tool') {
        const liveTools = { ...state.liveTools };
        for (const r of event.message.results) delete liveTools[r.toolCallId];
        return { ...state, liveTools };
      }
      return state;
    }
    case 'approval_requested': {
      const id = event.approval.toolCallId;
      const prev = state.liveTools[id];
      return {
        ...state,
        pendingApprovals: [...state.pendingApprovals, event.approval],
        liveTools: { ...state.liveTools, [id]: { toolCallId: id, output: prev?.output ?? '', status: 'awaiting_approval' } },
      };
    }
    case 'approval_resolved': {
      const approval = state.pendingApprovals.find((a) => a.id === event.approvalId);
      const liveTools = { ...state.liveTools };
      if (approval) {
        const prev = liveTools[approval.toolCallId];
        if (prev) liveTools[approval.toolCallId] = { ...prev, status: 'running' };
      }
      return { ...state, liveTools, pendingApprovals: state.pendingApprovals.filter((a) => a.id !== event.approvalId) };
    }
    case 'tool_started': {
      const prev = state.liveTools[event.toolCallId];
      return {
        ...state,
        liveTools: {
          ...state.liveTools,
          [event.toolCallId]: { toolCallId: event.toolCallId, output: prev?.output ?? '', status: prev?.status ?? 'running' },
        },
      };
    }
    case 'tool_output': {
      const prev = state.liveTools[event.toolCallId] ?? { toolCallId: event.toolCallId, output: '', status: 'running' as const };
      let output = prev.output + event.chunk;
      if (output.length > LIVE_OUTPUT_CAP) output = output.slice(output.length - LIVE_OUTPUT_CAP);
      return { ...state, liveTools: { ...state.liveTools, [event.toolCallId]: { ...prev, output } } };
    }
    case 'tool_finished': {
      const prev = state.liveTools[event.toolCallId] ?? { toolCallId: event.toolCallId, output: '', status: 'running' as const };
      return { ...state, liveTools: { ...state.liveTools, [event.toolCallId]: { ...prev, result: event.result } } };
    }
    case 'run_finished':
      return {
        ...state,
        running: false,
        runId: null,
        draft: null,
        pendingApprovals: [],
        liveTools: {},
        retry: null,
        lastEnd: { reason: event.reason, ...(event.error ? { error: event.error } : {}) },
        // A failure notice stays visible; an interrupted compaction does not.
        compaction: state.compaction?.status === 'failed' ? state.compaction : null,
      };
    case 'compaction_started':
      return { ...state, retry: null, compaction: { status: 'running', trigger: event.trigger } };
    case 'compaction_finished':
      return { ...state, retry: null, compaction: null };
    case 'compaction_failed':
      return {
        ...state,
        retry: null,
        compaction:
          event.error.code === 'cancelled' ? null : { status: 'failed', trigger: event.trigger, error: event.error },
      };
    case 'todos_updated':
    case 'session_updated':
      return state;
  }
}
