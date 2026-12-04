/**
 * Anthropic Messages API adapter (official SDK).
 *
 * - Streams with adaptive thinking (summarized) on models that support it.
 * - Assistant turns are replayed verbatim from `replay.data` (the final message
 *   content array incl. thinking signatures) when available.
 * - All tool results of one turn are sent in ONE user message.
 * - Top-level `cache_control` enables automatic prompt caching.
 */
import Anthropic from '@anthropic-ai/sdk';
import type { ChatMessage, ErrorInfo, ModelInfo, StopReason, Usage } from '@shared/types';
import { AiaError } from '../contracts';
import type { ChatProvider, ChatRequest, ChatResponse, ProviderStreamEvent, ToolSpec } from '../contracts';
import { httpError, networkError, parseRetryAfter, streamError, toErrorInfo, withRetry } from './errors';
import type { AttemptResult } from './errors';
import { ResponseBuilder, parseToolArguments } from './util';

export interface AnthropicProviderOptions {
  apiKey?: string | null;
  /** Custom base URL (proxy / compatible server). Default https://api.anthropic.com */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Known model metadata (caps max_tokens). */
  getModelInfo?: (modelId: string) => ModelInfo | undefined;
  retryBaseDelayMs?: number;
}

export const DEFAULT_MAX_TOKENS = 64_000;

/**
 * Adaptive thinking is accepted on Claude 4.6+ (Opus/Sonnet 4.6, 4.7, 4.8),
 * every Claude 5.x model (Opus, Sonnet, Haiku) and Fable/Mythos. For anything
 * else (Haiku 4.5, older or unknown ids) `thinking` is omitted, which every
 * model accepts.
 */
export function supportsAdaptiveThinking(model: string): boolean {
  const m = model.toLowerCase();
  if (/claude-(?:fable|mythos)/.test(m)) return true;
  if (/claude-(?:opus|sonnet|haiku)-(?:[5-9]|\d{2,})(?:\b|-|$)/.test(m)) return true;
  if (/claude-(?:opus|sonnet)-4-(?:[6-9]|\d{2,})(?:\b|-|$)/.test(m)) return true;
  return false;
}

/** Output cap for known older models when the Models API did not tell us. */
function knownOutputCap(model: string): number | undefined {
  const m = model.toLowerCase();
  if (/claude-3-(?:haiku|opus|sonnet)/.test(m)) return 4096;
  if (/claude-3-5-/.test(m)) return 8192;
  if (/claude-opus-4-(?:0|1)(?:\b|-|$)|claude-opus-4-20/.test(m)) return 32_000;
  return undefined;
}

export function resolveMaxTokens(model: string, requested: number | undefined, info?: ModelInfo): number {
  const cap = info?.maxOutputTokens ?? knownOutputCap(model);
  const wanted = requested ?? DEFAULT_MAX_TOKENS;
  return cap ? Math.min(wanted, cap) : wanted;
}

export function toAnthropicTools(tools: ToolSpec[]): Anthropic.Tool[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: { type: 'object', ...t.inputSchema } as Anthropic.Tool.InputSchema,
    eager_input_streaming: true,
  }));
}

/** Provider-neutral history -> Anthropic MessageParams. */
export function toAnthropicMessages(messages: ChatMessage[]): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.text.trim() ? m.text : '(empty message)' });
    } else if (m.role === 'assistant') {
      if (m.replay?.kind === 'anthropic' && Array.isArray(m.replay.data) && m.replay.data.length > 0) {
        out.push({ role: 'assistant', content: m.replay.data as Anthropic.ContentBlockParam[] });
        continue;
      }
      const content: Anthropic.ContentBlockParam[] = [];
      for (const p of m.parts) {
        if (p.type === 'text') {
          if (p.text.trim()) content.push({ type: 'text', text: p.text });
        } else if (p.type === 'tool_call') {
          content.push({ type: 'tool_use', id: p.id, name: p.name, input: p.input ?? {} });
        }
        // Neutral thinking parts have no signature and cannot be replayed.
      }
      if (content.length > 0) out.push({ role: 'assistant', content });
    } else {
      if (m.results.length === 0) continue;
      const content: Anthropic.ToolResultBlockParam[] = m.results.map((r) => ({
        type: 'tool_result',
        tool_use_id: r.toolCallId,
        content: r.content || '(no output)',
        ...(r.isError ? { is_error: true } : {}),
      }));
      out.push({ role: 'user', content });
    }
  }
  return out;
}

export function buildAnthropicParams(
  req: ChatRequest,
  info?: ModelInfo,
): Anthropic.MessageCreateParamsStreaming {
  const params: Anthropic.MessageCreateParamsStreaming = {
    model: req.model,
    max_tokens: resolveMaxTokens(req.model, req.maxOutputTokens, info),
    messages: toAnthropicMessages(req.messages),
    stream: true,
    cache_control: { type: 'ephemeral' },
  };
  if (req.system.trim()) params.system = [{ type: 'text', text: req.system }];
  if (req.tools.length > 0) params.tools = toAnthropicTools(req.tools);
  if (supportsAdaptiveThinking(req.model)) params.thinking = { type: 'adaptive', display: 'summarized' };
  return params;
}

function mapStop(reason: string | null | undefined, hasTools: boolean): StopReason {
  switch (reason) {
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_tokens';
    case 'refusal':
      return 'refusal';
    case 'tool_use':
      return 'tool_use';
    default:
      // end_turn, stop_sequence, pause_turn (only produced by server tools,
      // which this app does not declare)
      return hasTools ? 'tool_use' : 'end';
  }
}

/** Maps anything thrown by the SDK to ErrorInfo (+ retry-after). */
export function anthropicError(err: unknown, url?: string): { info: ErrorInfo; retryAfterMs?: number } {
  if (err instanceof Anthropic.APIUserAbortError) return { info: { code: 'cancelled', message: 'Cancelled' } };
  if (err instanceof Anthropic.APIConnectionTimeoutError) {
    return { info: { code: 'timeout', message: 'The request to Anthropic timed out', retryable: true } };
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return { info: networkError(err.cause ?? err, url) };
  }
  if (err instanceof Anthropic.APIError) {
    const retryAfterMs = parseRetryAfter(err.headers);
    const body = err.error ?? err.message;
    const info = err.status ? httpError(err.status, body) : streamError(body);
    if (err.requestID) info.detail = `${info.detail ?? ''}${info.detail ? '\n' : ''}request-id: ${err.requestID}`;
    return retryAfterMs !== undefined ? { info, retryAfterMs } : { info };
  }
  return { info: toErrorInfo(err, url) };
}

type Block = Record<string, unknown> & { type: string };

export function createAnthropicProvider(opts: AnthropicProviderOptions): ChatProvider {
  const clientOpts: ConstructorParameters<typeof Anthropic>[0] = {
    apiKey: opts.apiKey ?? null,
    maxRetries: 0, // retries are done by withRetry (emits retry events)
    timeout: 10 * 60 * 1000,
  };
  if (opts.baseUrl?.trim()) clientOpts.baseURL = opts.baseUrl.trim().replace(/\/+$/, '');
  if (opts.fetch) clientOpts.fetch = opts.fetch;
  const client = new Anthropic(clientOpts);
  const url = clientOpts.baseURL ?? 'https://api.anthropic.com';

  async function attempt(req: ChatRequest, emit: (e: ProviderStreamEvent) => void): Promise<AttemptResult> {
    const b = new ResponseBuilder(emit);
    const blocks: Block[] = [];
    const toolJson = new Map<number, string>(); // block index -> raw json
    const toolIdx = new Map<number, number>(); // block index -> builder tool index
    let stopReason: string | null = null;
    const usageAcc = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, seen: false };
    const applyUsage = (u: unknown): void => {
      if (!u || typeof u !== 'object') return;
      const o = u as Record<string, unknown>;
      const n = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
      if (n(o.input_tokens) !== undefined) usageAcc.input = n(o.input_tokens)!;
      if (n(o.output_tokens) !== undefined) usageAcc.output = n(o.output_tokens)!;
      if (n(o.cache_read_input_tokens) !== undefined) usageAcc.cacheRead = n(o.cache_read_input_tokens)!;
      if (n(o.cache_creation_input_tokens) !== undefined) usageAcc.cacheWrite = n(o.cache_creation_input_tokens)!;
      usageAcc.seen = true;
    };
    const cancelled = (): AttemptResult => ({ response: { parts: b.parts(false), stopReason: 'cancelled' } });

    try {
      const params = buildAnthropicParams(req, opts.getModelInfo?.(req.model));
      const stream = await client.messages.create(params, { signal: req.signal });
      for await (const ev of stream) {
        switch (ev.type) {
          case 'message_start':
            applyUsage(ev.message.usage);
            break;
          case 'content_block_start': {
            const cb = { ...(ev.content_block as unknown as Block) };
            if (cb.type === 'tool_use') {
              toolJson.set(ev.index, '');
              toolIdx.set(ev.index, b.startTool(String(cb.id ?? ''), String(cb.name ?? '')));
            } else if (cb.type === 'text' && typeof cb.text === 'string' && cb.text) {
              b.text(cb.text);
            } else if (cb.type === 'thinking' && typeof cb.thinking === 'string' && cb.thinking) {
              b.thinking(cb.thinking);
            }
            blocks[ev.index] = cb;
            break;
          }
          case 'content_block_delta': {
            const blk = blocks[ev.index];
            const d = ev.delta;
            if (d.type === 'text_delta') {
              if (blk) blk.text = `${typeof blk.text === 'string' ? blk.text : ''}${d.text}`;
              b.text(d.text);
            } else if (d.type === 'thinking_delta') {
              if (blk) blk.thinking = `${typeof blk.thinking === 'string' ? blk.thinking : ''}${d.thinking}`;
              b.thinking(d.thinking);
            } else if (d.type === 'signature_delta') {
              if (blk) blk.signature = `${typeof blk.signature === 'string' ? blk.signature : ''}${d.signature}`;
            } else if (d.type === 'input_json_delta') {
              toolJson.set(ev.index, (toolJson.get(ev.index) ?? '') + d.partial_json);
              const ti = toolIdx.get(ev.index);
              if (ti !== undefined) b.toolArgs(ti, d.partial_json);
            } else if (d.type === 'citations_delta') {
              if (blk) {
                const list = Array.isArray(blk.citations) ? (blk.citations as unknown[]) : [];
                blk.citations = [...list, d.citation];
              }
            }
            break;
          }
          case 'content_block_stop': {
            const blk = blocks[ev.index];
            if (blk?.type === 'tool_use') {
              const parsed = parseToolArguments(toolJson.get(ev.index) ?? '');
              blk.input = parsed.input;
            }
            break;
          }
          case 'message_delta':
            if (ev.delta.stop_reason) stopReason = ev.delta.stop_reason;
            applyUsage(ev.usage);
            break;
          default:
            break;
        }
      }
    } catch (err) {
      if (req.signal.aborted) return cancelled();
      const { info, retryAfterMs } = anthropicError(err, url);
      if (info.code === 'cancelled') return cancelled();
      const r: AttemptResult = { response: { parts: b.parts(false), stopReason: 'error', error: info } };
      if (retryAfterMs !== undefined) r.retryAfterMs = retryAfterMs;
      return r;
    }
    if (req.signal.aborted) return cancelled();

    const response: ChatResponse = {
      parts: b.parts(true),
      stopReason: mapStop(stopReason, b.toolCount > 0),
    };
    if (usageAcc.seen) {
      const usage: Usage = {
        inputTokens: usageAcc.input + usageAcc.cacheRead + usageAcc.cacheWrite,
        outputTokens: usageAcc.output,
      };
      if (usageAcc.cacheRead) usage.cacheReadTokens = usageAcc.cacheRead;
      if (usageAcc.cacheWrite) usage.cacheWriteTokens = usageAcc.cacheWrite;
      response.usage = usage;
    }
    const content = blocks.filter((x): x is Block => x !== undefined);
    if (content.length > 0) response.replay = { kind: 'anthropic', model: req.model, data: content };
    return { response };
  }

  return {
    async chat(req, onEvent) {
      if (req.signal.aborted) return { parts: [], stopReason: 'cancelled' };
      const retryOpts = opts.retryBaseDelayMs !== undefined ? { baseDelayMs: opts.retryBaseDelayMs } : {};
      return withRetry(req.signal, onEvent, (emit) => attempt(req, emit), retryOpts);
    },

    async listModels(signal) {
      const out: ModelInfo[] = [];
      try {
        const reqOpts = signal ? { signal } : {};
        for await (const m of client.models.list({ limit: 1000 }, reqOpts)) {
          if (m.lifecycle === 'retired') continue;
          const info: ModelInfo = { id: m.id, source: 'fetched' };
          if (m.display_name) info.label = m.display_name;
          if (typeof m.max_input_tokens === 'number') info.contextWindow = m.max_input_tokens;
          if (typeof m.max_tokens === 'number') info.maxOutputTokens = m.max_tokens;
          info.supportsTools = true;
          out.push(info);
        }
      } catch (err) {
        throw new AiaError(anthropicError(err, url).info);
      }
      return out;
    },
  };
}
