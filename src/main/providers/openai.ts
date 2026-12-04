/**
 * OpenAI-compatible Chat Completions adapter (OpenAI, OpenRouter, LM Studio,
 * Gemini, Groq, DeepSeek, Mistral, xAI, custom servers). Raw fetch.
 */
import type { ChatMessage, ErrorInfo, ModelInfo, StopReason, Usage } from '@shared/types';
import { AiaError } from '../contracts';
import type { ChatProvider, ChatRequest, ChatResponse, ProviderStreamEvent } from '../contracts';
import { httpError, isAbortError, parseRetryAfter, streamError, toErrorInfo, withRetry } from './errors';
import type { AttemptResult } from './errors';
import { parseSse } from './sse';
import { ResponseBuilder, joinUrl, num, safeText } from './util';

export interface OpenAIProviderOptions {
  baseUrl: string;
  apiKey?: string | null;
  fetch?: typeof fetch;
  /** Extra request headers. */
  headers?: Record<string, string>;
  /** Backoff base for retries (tests use small values). */
  retryBaseDelayMs?: number;
}

type OpenAIMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
    }
  | { role: 'tool'; tool_call_id: string; content: string };

/** Provider-neutral history -> Chat Completions messages. */
export function toOpenAIMessages(system: string, messages: ChatMessage[]): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  if (system.trim()) out.push({ role: 'system', content: system });
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.text });
    } else if (m.role === 'assistant') {
      const text = m.parts
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('');
      const calls = m.parts.filter((p) => p.type === 'tool_call');
      if (!text.trim() && calls.length === 0) continue;
      const msg: OpenAIMessage = { role: 'assistant', content: text.trim() ? text : null };
      if (calls.length > 0) {
        msg.tool_calls = calls.map((c) => ({
          id: c.id,
          type: 'function' as const,
          function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
        }));
      }
      out.push(msg);
    } else {
      for (const r of m.results) {
        out.push({ role: 'tool', tool_call_id: r.toolCallId, content: r.content });
      }
    }
  }
  return out;
}

function isOpenAIHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === 'api.openai.com';
  } catch {
    return false;
  }
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (typeof c === 'string') return c;
        if (c && typeof c === 'object') {
          const o = c as Record<string, unknown>;
          if (typeof o.text === 'string' && (o.type === undefined || o.type === 'text' || o.type === 'output_text'))
            return o.text;
        }
        return '';
      })
      .join('');
  }
  return '';
}

/** Tracks streamed tool-call deltas across chunks (by index or id). */
class ToolCallTracker {
  /** provider index -> builder index */
  private readonly byIndex = new Map<number, number>();
  private readonly byId = new Map<string, number>();
  private lastBuilderIndex = -1;
  /** Builder indexes whose id came from the server (not synthesized). */
  private readonly realIds = new Set<number>();
  constructor(private readonly b: ResponseBuilder) {}

  apply(delta: unknown): void {
    if (!delta || typeof delta !== 'object') return;
    const d = delta as Record<string, unknown>;
    const fn = (d.function && typeof d.function === 'object' ? d.function : {}) as Record<string, unknown>;
    const id = typeof d.id === 'string' && d.id ? d.id : undefined;
    const name = typeof fn.name === 'string' ? fn.name : undefined;
    const args = fn.arguments;
    const idx = typeof d.index === 'number' ? d.index : undefined;

    let target: number | undefined;
    if (id && this.byId.has(id)) {
      target = this.byId.get(id);
    } else if (idx !== undefined && this.byIndex.has(idx)) {
      target = this.byIndex.get(idx);
      // Same index reused for a different call (seen on some servers).
      const slot = target !== undefined ? this.b.toolSlot(target) : undefined;
      if (slot && target !== undefined) {
        if (id && slot.id !== id && this.idWasReal(target)) target = undefined;
        // A second complete call reusing the index (name repeated after arguments arrived).
        else if (!id && name && slot.name && slot.args.length > 0) target = undefined;
      }
    } else if (idx === undefined && !id && !name && this.lastBuilderIndex >= 0) {
      target = this.lastBuilderIndex; // continuation without index/id
    }

    if (target === undefined) {
      target = this.b.startTool(id, name ?? '');
      if (id) this.realIds.add(target);
      if (idx !== undefined) this.byIndex.set(idx, target);
      if (id) this.byId.set(id, target);
    } else {
      if (name) this.b.setToolName(target, name);
      if (id && !this.byId.has(id)) this.byId.set(id, target);
    }
    this.lastBuilderIndex = target;

    if (typeof args === 'string') this.b.toolArgs(target, args);
    else if (args && typeof args === 'object' && !Array.isArray(args))
      this.b.toolArgsObject(target, args as Record<string, unknown>);
  }

  private idWasReal(i: number): boolean {
    return this.realIds.has(i);
  }
}

function mapUsage(u: unknown): Usage | undefined {
  if (!u || typeof u !== 'object') return undefined;
  const o = u as Record<string, unknown>;
  const input = num(o.prompt_tokens) ?? num(o.input_tokens);
  const output = num(o.completion_tokens) ?? num(o.output_tokens);
  if (input === undefined && output === undefined) return undefined;
  const usage: Usage = { inputTokens: input ?? 0, outputTokens: output ?? 0 };
  const details = (o.prompt_tokens_details ?? o.input_tokens_details) as Record<string, unknown> | undefined;
  const cached = num(details?.cached_tokens) ?? num(o.prompt_cache_hit_tokens);
  if (cached !== undefined) usage.cacheReadTokens = cached;
  return usage;
}

function mapFinish(reason: string | null, hasTools: boolean): StopReason {
  if (reason === 'length' || reason === 'max_tokens') return 'max_tokens';
  if (reason === 'content_filter' || reason === 'refusal' || reason === 'safety') return 'refusal';
  if (hasTools) return 'tool_use';
  return 'end';
}

export function createOpenAIProvider(opts: OpenAIProviderOptions): ChatProvider {
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const baseUrl = opts.baseUrl;
  /** Set after the server rejected optional fields once. */
  let minimalBody = false;

  const headers = (): Record<string, string> => {
    const h: Record<string, string> = { 'Content-Type': 'application/json', ...opts.headers };
    if (opts.apiKey) h.Authorization = `Bearer ${opts.apiKey}`;
    return h;
  };

  function buildBody(req: ChatRequest, minimal: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: req.model,
      messages: toOpenAIMessages(req.system, req.messages),
      stream: true,
    };
    if (req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.inputSchema },
      }));
    }
    if (!minimal) {
      body.stream_options = { include_usage: true };
      if (req.maxOutputTokens) {
        if (isOpenAIHost(baseUrl)) body.max_completion_tokens = req.maxOutputTokens;
        else body.max_tokens = req.maxOutputTokens;
      }
    }
    return body;
  }

  async function attempt(req: ChatRequest, emit: (e: ProviderStreamEvent) => void): Promise<AttemptResult> {
    const url = joinUrl(baseUrl, 'chat/completions');
    const b = new ResponseBuilder(emit);
    const fail = (error: ErrorInfo, retryAfterMs?: number): AttemptResult => {
      const r: AttemptResult = { response: { parts: b.parts(false), stopReason: 'error', error } };
      if (retryAfterMs !== undefined) r.retryAfterMs = retryAfterMs;
      return r;
    };
    const cancelled = (): AttemptResult => ({ response: { parts: b.parts(false), stopReason: 'cancelled' } });

    try {
      let res = await doFetch(url, {
        method: 'POST',
        headers: { ...headers(), Accept: 'text/event-stream' },
        body: JSON.stringify(buildBody(req, minimalBody)),
        signal: req.signal,
      });
      if (!res.ok && (res.status === 400 || res.status === 422) && !minimalBody) {
        const text = await safeText(res);
        const info = httpError(res.status, text);
        // stream_options (and max_tokens) are optional: some servers reject them.
        if (info.code === 'invalid_request') {
          minimalBody = true;
          res = await doFetch(url, {
            method: 'POST',
            headers: { ...headers(), Accept: 'text/event-stream' },
            body: JSON.stringify(buildBody(req, true)),
            signal: req.signal,
          });
          if (!res.ok) {
            minimalBody = false; // the optional fields were not the problem
          }
        } else {
          return fail(info, parseRetryAfter(res.headers));
        }
      }
      if (!res.ok) {
        const text = await safeText(res);
        return fail(httpError(res.status, text), parseRetryAfter(res.headers));
      }

      const ctype = res.headers.get('content-type') ?? '';
      if (!res.body) return fail({ code: 'server', message: 'Empty response from the server', retryable: true });

      let finish: string | null = null;
      let usage: Usage | undefined;
      const tracker = new ToolCallTracker(b);
      let sawAnything = false;

      const handleChunk = (obj: unknown): ErrorInfo | null => {
        if (!obj || typeof obj !== 'object') return null;
        const o = obj as Record<string, unknown>;
        if (o.error) return streamError(o);
        sawAnything = true;
        const u = mapUsage(o.usage);
        if (u) usage = u;
        const choices = Array.isArray(o.choices) ? o.choices : [];
        const choice = choices[0] as Record<string, unknown> | undefined;
        if (!choice) return null;
        const delta = (choice.delta ?? choice.message) as Record<string, unknown> | undefined;
        if (delta) {
          const reasoning = delta.reasoning_content ?? delta.reasoning;
          if (typeof reasoning === 'string') b.thinking(reasoning);
          const text = contentToText(delta.content);
          if (text) b.text(text);
          if (Array.isArray(delta.tool_calls)) for (const tc of delta.tool_calls) tracker.apply(tc);
          else if (delta.function_call && typeof delta.function_call === 'object') {
            tracker.apply({ index: 0, function: delta.function_call });
          }
          if (typeof delta.refusal === 'string' && delta.refusal) b.text(delta.refusal);
        }
        if (typeof choice.finish_reason === 'string' && choice.finish_reason) finish = choice.finish_reason;
        if (choice.error) return streamError(choice);
        return null;
      };

      if (ctype.includes('application/json')) {
        // Server ignored stream:true (or returned an error body with 200).
        const text = await safeText(res);
        let obj: unknown;
        try {
          obj = JSON.parse(text);
        } catch {
          return fail({ code: 'server', message: 'Invalid JSON response from the server', detail: text.slice(0, 2000) });
        }
        const err = handleChunk(obj);
        if (err) return fail(err);
      } else {
        for await (const ev of parseSse(res.body)) {
          const data = ev.data.trim();
          if (!data) continue;
          if (data === '[DONE]') break;
          let obj: unknown;
          try {
            obj = JSON.parse(data);
          } catch {
            continue; // garbage line - ignore
          }
          if (ev.event === 'error' && obj && typeof obj === 'object' && !(obj as Record<string, unknown>).error) {
            obj = { error: obj };
          }
          const err = handleChunk(obj);
          if (err) return fail(err);
        }
      }

      if (req.signal.aborted) return cancelled();
      if (!sawAnything && !b.hasContent) {
        return fail({ code: 'server', message: 'The server returned an empty response', retryable: true });
      }
      const stopReason = mapFinish(finish, b.toolCount > 0);
      const response: ChatResponse = { parts: b.parts(true), stopReason };
      if (usage) response.usage = usage;
      return { response };
    } catch (err) {
      if (req.signal.aborted || isAbortError(err)) return cancelled();
      return fail(toErrorInfo(err, url));
    }
  }

  return {
    async chat(req, onEvent) {
      if (req.signal.aborted) return { parts: [], stopReason: 'cancelled' };
      const retryOpts = opts.retryBaseDelayMs !== undefined ? { baseDelayMs: opts.retryBaseDelayMs } : {};
      return withRetry(req.signal, onEvent, (emit) => attempt(req, emit), retryOpts);
    },

    async listModels(signal) {
      const url = joinUrl(baseUrl, 'models');
      let res: Response;
      try {
        const init: RequestInit = { method: 'GET', headers: headers() };
        if (signal) init.signal = signal;
        res = await doFetch(url, init);
      } catch (err) {
        throw new AiaError(toErrorInfo(err, url));
      }
      const text = await safeText(res);
      if (!res.ok) throw new AiaError(httpError(res.status, text));
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new AiaError({ code: 'server', message: 'The model list is not valid JSON', detail: text.slice(0, 2000) });
      }
      if (body && typeof body === 'object' && !Array.isArray(body) && (body as Record<string, unknown>).error) {
        throw new AiaError(streamError(body));
      }
      return normalizeOpenAIModels(body);
    },
  };
}

/** Normalizes `{data: [...]}`, `{models: [...]}` or `[...]` model listings. */
export function normalizeOpenAIModels(body: unknown): ModelInfo[] {
  let list: unknown[] = [];
  if (Array.isArray(body)) list = body;
  else if (body && typeof body === 'object') {
    const o = body as Record<string, unknown>;
    if (Array.isArray(o.data)) list = o.data;
    else if (Array.isArray(o.models)) list = o.models;
  }
  const seen = new Set<string>();
  const out: ModelInfo[] = [];
  for (const item of list) {
    let id: string | undefined;
    let o: Record<string, unknown> = {};
    if (typeof item === 'string') id = item;
    else if (item && typeof item === 'object') {
      o = item as Record<string, unknown>;
      id = typeof o.id === 'string' ? o.id : typeof o.name === 'string' ? o.name : undefined;
    }
    if (!id) continue;
    id = id.replace(/^models\//, '');
    if (seen.has(id)) continue;
    seen.add(id);
    const m: ModelInfo = { id, source: 'fetched' };
    const label = o.display_name ?? o.displayName ?? (typeof o.name === 'string' && o.name !== id ? o.name : undefined);
    if (typeof label === 'string' && label) m.label = label;
    const top = (o.top_provider ?? {}) as Record<string, unknown>;
    const ctx =
      num(o.context_length) ??
      num(o.context_window) ??
      num(o.max_context_length) ??
      num(o.max_model_len) ??
      num(o.inputTokenLimit) ??
      num(top.context_length);
    if (ctx) m.contextWindow = ctx;
    const maxOut = num(top.max_completion_tokens) ?? num(o.max_completion_tokens) ?? num(o.outputTokenLimit);
    if (maxOut) m.maxOutputTokens = maxOut;
    if (Array.isArray(o.supported_parameters)) m.supportsTools = o.supported_parameters.includes('tools');
    out.push(m);
  }
  return out;
}
