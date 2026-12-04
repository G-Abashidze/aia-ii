/**
 * Native Ollama adapter: POST {baseUrl}/api/chat with an NDJSON stream.
 */
import type { ChatMessage, ErrorInfo, ModelInfo, StopReason, Usage } from '@shared/types';
import { AiaError } from '../contracts';
import type { ChatProvider, ChatRequest, ChatResponse, ProviderStreamEvent } from '../contracts';
import { httpError, isAbortError, streamError, toErrorInfo, withRetry } from './errors';
import type { AttemptResult } from './errors';
import { readLines } from './sse';
import { ResponseBuilder, joinUrl, num, parseJsonLenient, safeText } from './util';

export interface OllamaProviderOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  /** Some reverse proxies in front of Ollama require a key. */
  apiKey?: string | null;
  /** num_ctx used when the request does not specify contextLength. */
  contextLength?: number | null;
  retryBaseDelayMs?: number;
}

type OllamaMessage =
  | { role: 'system' | 'user'; content: string }
  | {
      role: 'assistant';
      content: string;
      tool_calls?: Array<{ function: { name: string; arguments: Record<string, unknown> } }>;
    }
  | { role: 'tool'; content: string; tool_name: string };

export function toOllamaMessages(system: string, messages: ChatMessage[]): OllamaMessage[] {
  const out: OllamaMessage[] = [];
  if (system.trim()) out.push({ role: 'system', content: system });
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.text });
    else if (m.role === 'assistant') {
      const text = m.parts
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('');
      const calls = m.parts.filter((p) => p.type === 'tool_call');
      if (!text.trim() && calls.length === 0) continue;
      const msg: OllamaMessage = { role: 'assistant', content: text };
      if (calls.length > 0) msg.tool_calls = calls.map((c) => ({ function: { name: c.name, arguments: c.input ?? {} } }));
      out.push(msg);
    } else {
      for (const r of m.results) out.push({ role: 'tool', content: r.content, tool_name: r.toolName });
    }
  }
  return out;
}

function mapDone(reason: unknown, hasTools: boolean): StopReason {
  if (reason === 'length') return 'max_tokens';
  if (hasTools) return 'tool_use';
  return 'end';
}

export function createOllamaProvider(opts: OllamaProviderOptions): ChatProvider {
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const headers = (): Record<string, string> => {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.apiKey) h.Authorization = `Bearer ${opts.apiKey}`;
    return h;
  };

  async function attempt(req: ChatRequest, emit: (e: ProviderStreamEvent) => void): Promise<AttemptResult> {
    const url = joinUrl(opts.baseUrl, 'api/chat');
    const b = new ResponseBuilder(emit);
    const fail = (error: ErrorInfo): AttemptResult => ({
      response: { parts: b.parts(false), stopReason: 'error', error },
    });
    const cancelled = (): AttemptResult => ({ response: { parts: b.parts(false), stopReason: 'cancelled' } });

    const body: Record<string, unknown> = {
      model: req.model,
      messages: toOllamaMessages(req.system, req.messages),
      stream: true,
    };
    if (req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.inputSchema },
      }));
    }
    const options: Record<string, unknown> = {};
    const ctx = req.contextLength !== undefined ? req.contextLength : opts.contextLength;
    if (ctx) options.num_ctx = ctx;
    if (req.maxOutputTokens) options.num_predict = req.maxOutputTokens;
    if (Object.keys(options).length > 0) body.options = options;

    try {
      const res = await doFetch(url, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(body),
        signal: req.signal,
      });
      if (!res.ok) return fail(ollamaHttpError(res.status, await safeText(res)));
      if (!res.body) return fail({ code: 'server', message: 'Empty response from Ollama', retryable: true });

      let doneReason: unknown = null;
      let usage: Usage | undefined;
      let sawAnything = false;
      for await (const line of readLines(res.body)) {
        const t = line.trim();
        if (!t) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(t) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (obj.error) return fail(ollamaStreamError(obj));
        sawAnything = true;
        const msg = (obj.message ?? {}) as Record<string, unknown>;
        if (typeof msg.thinking === 'string') b.thinking(msg.thinking);
        if (typeof msg.content === 'string') b.text(msg.content);
        if (Array.isArray(msg.tool_calls)) {
          for (const tc of msg.tool_calls) {
            if (!tc || typeof tc !== 'object') continue;
            const tco = tc as Record<string, unknown>;
            const fn = (tco.function ?? {}) as Record<string, unknown>;
            const name = typeof fn.name === 'string' ? fn.name : '';
            const id = typeof tco.id === 'string' ? tco.id : undefined;
            const idx = b.startTool(id, name);
            const args = fn.arguments;
            if (args && typeof args === 'object' && !Array.isArray(args)) {
              b.toolArgsObject(idx, args as Record<string, unknown>);
            } else if (typeof args === 'string') {
              const parsed = parseJsonLenient(args);
              if (parsed.ok && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
                b.toolArgsObject(idx, parsed.value as Record<string, unknown>);
              } else {
                b.toolArgs(idx, args);
              }
            }
          }
        }
        if (obj.done === true) {
          doneReason = obj.done_reason ?? null;
          const input = num(obj.prompt_eval_count);
          const output = num(obj.eval_count);
          if (input !== undefined || output !== undefined) usage = { inputTokens: input ?? 0, outputTokens: output ?? 0 };
          break;
        }
      }
      if (req.signal.aborted) return cancelled();
      if (!sawAnything) return fail({ code: 'server', message: 'Ollama returned an empty response', retryable: true });
      const response: ChatResponse = { parts: b.parts(true), stopReason: mapDone(doneReason, b.toolCount > 0) };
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
      const url = joinUrl(opts.baseUrl, 'api/tags');
      let res: Response;
      try {
        const init: RequestInit = { method: 'GET', headers: headers() };
        if (signal) init.signal = signal;
        res = await doFetch(url, init);
      } catch (err) {
        throw new AiaError(toErrorInfo(err, url));
      }
      const text = await safeText(res);
      if (!res.ok) throw new AiaError(ollamaHttpError(res.status, text));
      try {
        return normalizeOllamaTags(JSON.parse(text));
      } catch {
        throw new AiaError({ code: 'server', message: 'The Ollama model list is not valid JSON', detail: text.slice(0, 2000) });
      }
    },
  };
}

export function normalizeOllamaTags(body: unknown): ModelInfo[] {
  const list =
    body && typeof body === 'object' && Array.isArray((body as Record<string, unknown>).models)
      ? ((body as Record<string, unknown>).models as unknown[])
      : [];
  const out: ModelInfo[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const id = typeof o.model === 'string' ? o.model : typeof o.name === 'string' ? o.name : undefined;
    if (!id) continue;
    const m: ModelInfo = { id, source: 'fetched' };
    const details = (o.details ?? {}) as Record<string, unknown>;
    if (typeof details.parameter_size === 'string') m.label = `${id} (${details.parameter_size})`;
    out.push(m);
  }
  return out;
}

function ollamaHttpError(status: number, text: string): ErrorInfo {
  const info = httpError(status, text);
  // Ollama: 404 {"error":"model \"x\" not found, try pulling it first"}
  if (status === 404 && /not found/i.test(info.message)) {
    return { ...info, code: 'model_not_found' };
  }
  return info;
}

function ollamaStreamError(obj: Record<string, unknown>): ErrorInfo {
  const info = streamError(obj);
  if (info.code === 'unknown' && typeof obj.error === 'string' && /not found/i.test(obj.error)) {
    return { ...info, code: 'model_not_found' };
  }
  return info;
}
