/**
 * Context compaction: pure helpers shared by the agent (main process) and the
 * renderer. Older messages are replaced - for the model only - by a summary
 * message (`UserMessage.kind === 'summary'`) inserted where the kept tail starts.
 * The full history stays in the session for the UI.
 */
import type { ChatMessage, ModelInfo, ProviderConfig, TodoItem, UserMessage } from './types';

export const COMPACT_THRESHOLD_DEFAULT = 80;
export const COMPACT_THRESHOLD_MIN = 50;
export const COMPACT_THRESHOLD_MAX = 95;

/** Share of the compaction limit the kept (verbatim) tail may use. */
export const TAIL_SHARE = 0.3;
/** Output budget for the summary itself. */
export const SUMMARY_MAX_OUTPUT = 4096;
/** Reply room assumed when the model's output limit is unknown. */
const DEFAULT_RESERVE = 8192;

/** Index of the last summary message (the start of what the model sees), or 0. */
export function contextStart(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user' && m.kind === 'summary') return i;
  }
  return 0;
}

/** Messages to send to the model: from the last compaction summary onward. */
export function contextMessages(messages: ChatMessage[]): ChatMessage[] {
  const start = contextStart(messages);
  return start === 0 ? messages : messages.slice(start);
}

// ---------------------------------------------------------------------------
// Size estimates
// ---------------------------------------------------------------------------

/**
 * Rough token count from UTF-8 size (~3.5 bytes per token). Errs on the high
 * side for non-Latin scripts such as Georgian (3 bytes per character).
 */
export function estimateTextTokens(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    bytes += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c < 0xdc00 ? 1 : 3;
  }
  return Math.ceil(bytes / 3.5);
}

export function estimateMessageTokens(m: ChatMessage): number {
  const overhead = 4;
  if (m.role === 'user') return overhead + estimateTextTokens(m.text);
  if (m.role === 'tool') {
    return m.results.reduce((sum, r) => sum + 8 + estimateTextTokens(r.content), overhead);
  }
  let n = overhead;
  for (const p of m.parts) {
    if (p.type === 'tool_call') n += 8 + estimateTextTokens(p.name) + estimateTextTokens(JSON.stringify(p.input ?? {}));
    else n += estimateTextTokens(p.text);
  }
  return n;
}

function sumTokens(messages: ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
}

/**
 * Estimated prompt size of `context` (as returned by contextMessages).
 * Uses the last trustworthy reported usage (input + output tokens) plus an
 * estimate for the messages added after it; falls back to a character-based
 * estimate (`overheadTokens` covers the system prompt and tool definitions).
 */
export function estimateContextTokens(context: ChatMessage[], overheadTokens: number): number {
  let trustedFrom = 0;
  const first = context[0];
  if (first && first.role === 'user' && first.kind === 'summary' && first.compaction) {
    const boundary = first.compaction.lastMessageId;
    const idx = boundary ? context.findIndex((m) => m.id === boundary) : 0;
    trustedFrom = idx >= 0 ? idx + 1 : context.length;
  }
  for (let i = context.length - 1; i >= trustedFrom; i--) {
    const m = context[i]!;
    if (m.role === 'assistant' && m.usage && m.usage.inputTokens > 0) {
      return m.usage.inputTokens + (m.usage.outputTokens || 0) + sumTokens(context.slice(i + 1));
    }
  }
  return overheadTokens + sumTokens(context);
}

// ---------------------------------------------------------------------------
// Context window and threshold
// ---------------------------------------------------------------------------

/** Conservative window when neither the provider nor the model list tells us. */
export function defaultContextWindow(provider: Pick<ProviderConfig, 'preset' | 'kind'> | null | undefined): number {
  if (!provider) return 32_000;
  if (provider.preset === 'ollama' || provider.preset === 'lmstudio' || provider.kind === 'ollama') return 8_192;
  if (provider.kind === 'anthropic') return 200_000;
  if (provider.preset === 'custom') return 32_000;
  return 128_000;
}

export interface ContextBudget {
  /** Total context window (tokens). */
  window: number;
  /** Room kept free for the reply. */
  reserve: number;
  /** Estimated prompt size above which automatic compaction runs. */
  limit: number;
}

export function contextBudget(
  provider: ProviderConfig | null | undefined,
  modelId: string,
  thresholdPct: number,
): ContextBudget {
  const model: ModelInfo | undefined = provider?.models.find((m) => m.id === modelId);
  const window = provider?.contextLength || model?.contextWindow || defaultContextWindow(provider);
  const reserve = Math.min(model?.maxOutputTokens ?? DEFAULT_RESERVE, Math.floor(window / 4));
  const pct = Math.min(COMPACT_THRESHOLD_MAX, Math.max(COMPACT_THRESHOLD_MIN, thresholdPct || COMPACT_THRESHOLD_DEFAULT));
  const limit = Math.max(1, Math.min(Math.floor((window * pct) / 100), window - reserve));
  return { window, reserve, limit };
}

// ---------------------------------------------------------------------------
// Cut point
// ---------------------------------------------------------------------------

/**
 * Chooses where the verbatim tail starts (an index into `context`), or null
 * when there is nothing worth compacting. Rules:
 *  - the tail never starts with a tool message, so a tool call is never
 *    separated from its result;
 *  - the summarized part holds at least two messages besides an earlier summary;
 *  - the tail is non-empty and, when possible, at most `tailBudget` tokens
 *    (the earliest fitting cut keeps the most context);
 *  - manual compaction keeps at most the latest exchange (from the last user message).
 */
export function selectCut(context: ChatMessage[], opts: { tailBudget: number; manual?: boolean }): number | null {
  const first = context[0];
  const hasSummary = !!first && first.role === 'user' && first.kind === 'summary';
  const minCut = hasSummary ? 3 : 2;
  let lower = minCut;
  if (opts.manual) {
    const lastUser = lastUserIndex(context);
    if (lastUser > lower) lower = lastUser;
  }
  const candidates: number[] = [];
  for (let i = lower; i < context.length; i++) {
    if (context[i]!.role !== 'tool') candidates.push(i);
  }
  if (candidates.length === 0) return null;
  // Tail sizes from the end.
  const suffix = new Array<number>(context.length + 1).fill(0);
  for (let i = context.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1]! + estimateMessageTokens(context[i]!);
  for (const c of candidates) if (suffix[c]! <= opts.tailBudget) return c;
  return candidates[candidates.length - 1]!;
}

/** Index of the last real (non-summary) user message, or -1. */
export function lastUserIndex(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'user' && m.kind !== 'summary') return i;
  }
  return -1;
}

/** Whether a manual compaction would do anything (used to enable the UI action). */
export function canCompact(messages: ChatMessage[]): boolean {
  return selectCut(contextMessages(messages), { tailBudget: Number.POSITIVE_INFINITY, manual: true }) !== null;
}

// ---------------------------------------------------------------------------
// Summarization request
// ---------------------------------------------------------------------------

export const SUMMARY_SYSTEM_PROMPT = [
  'You are summarizing a conversation between a user and an AI coding agent so that the agent can continue the work without the original messages.',
  'You cannot call tools. Reply with the summary only, in Markdown, without any preamble.',
].join('\n');

const SUMMARY_INSTRUCTIONS = `Write a concise but complete working summary of the transcript above. Use these sections (skip a section only if there is nothing for it):

## Goal
What the user wants overall and what "done" looks like.
## Decisions and constraints
Choices made, approaches rejected, and why.
## Files
Every file read, created or changed, with its current state (what was changed, what is still pending).
## Commands
Commands that were run and their outcomes (including errors and test results).
## Open tasks
Remaining todos and known problems.
## User preferences
Instructions about style, tools or behaviour the user asked for.
## Next step
Exactly what to do next.

Be specific: keep paths, names, numbers, error messages and short code fragments that matter. Leave out pleasantries and anything already resolved and irrelevant. Write in the language the user writes in. Stay under about 900 words.`;

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${text.slice(0, head)}\n[… ${text.length - max} characters omitted …]\n${text.slice(text.length - tail)}`;
}

function renderMessage(m: ChatMessage): string {
  if (m.role === 'user') {
    return m.kind === 'summary' ? `### Summary of the earlier conversation\n${m.text}` : `### User\n${m.text}`;
  }
  if (m.role === 'assistant') {
    const lines: string[] = [];
    for (const p of m.parts) {
      if (p.type === 'text' && p.text.trim()) lines.push(p.text.trim());
      else if (p.type === 'tool_call') lines.push(`[tool call] ${p.name} ${clip(JSON.stringify(p.input ?? {}), 1500)}`);
    }
    if (m.error) lines.push(`[request failed: ${m.error.message}]`);
    return `### Assistant\n${lines.join('\n') || '(no text)'}`;
  }
  return m.results
    .map((r) => `### Tool result: ${r.toolName}${r.isError ? ' (error)' : ''}\n${clip(r.content, 3000)}`)
    .join('\n\n');
}

/**
 * Renders messages as a plain-text transcript that fits in about `maxTokens`
 * (the oldest part after the first entry is dropped first).
 */
export function renderTranscript(messages: ChatMessage[], maxTokens: number): string {
  const entries = messages.map(renderMessage);
  const sizes = entries.map(estimateTextTokens);
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total <= maxTokens) return entries.join('\n\n');
  const keepFirst = sizes[0]! <= maxTokens / 3;
  let used = keepFirst ? sizes[0]! : 0;
  const tail: string[] = [];
  let i = entries.length - 1;
  const stop = keepFirst ? 1 : 0;
  for (; i >= stop; i--) {
    if (used + sizes[i]! > maxTokens) break;
    used += sizes[i]!;
    tail.unshift(entries[i]!);
  }
  if (tail.length === 0 && i >= stop) tail.unshift(clip(entries[i]!, Math.max(200, Math.floor((maxTokens - used) * 3))));
  const omitted = entries.length - tail.length - (keepFirst ? 1 : 0);
  return [...(keepFirst ? [entries[0]!] : []), ...(omitted > 0 ? [`[… ${omitted} messages omitted …]`] : []), ...tail].join('\n\n');
}

export function buildSummaryPrompt(transcript: string, todos: TodoItem[] = []): string {
  const todoText = todos.length
    ? `\n\n<task_list>\n${todos.map((t) => `- [${t.status}] ${t.content}`).join('\n')}\n</task_list>`
    : '';
  return `<transcript>\n${transcript}\n</transcript>${todoText}\n\n${SUMMARY_INSTRUCTIONS}`;
}

/** Appends the latest user request verbatim when it was summarized away. */
export function summaryWithLatestRequest(summary: string, latest: UserMessage | null): string {
  if (!latest) return summary;
  return `${summary}\n\n---\n\n**Latest user request (verbatim):**\n\n${latest.text}`;
}

/** How a summary message is presented to the model. */
export function frameSummary(text: string): string {
  return `[Context summary] The earlier part of this conversation was compacted to save context. This is a summary of it; continue the work from here.\n\n${text}`;
}
