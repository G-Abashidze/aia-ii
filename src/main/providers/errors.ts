/**
 * Error mapping (HTTP / network / SDK -> ErrorInfo) and the retry helper shared
 * by all adapters.
 */
import type { ErrorCode, ErrorInfo, RetryNotice } from '@shared/types';
import { AiaError } from '../contracts';
import type { ChatResponse, ProviderStreamEvent } from '../contracts';

const MAX_DETAIL = 2000;

export function truncate(s: string, max = MAX_DETAIL): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Extracts a human message from a JSON (or plain text) error body. */
export function extractErrorMessage(body: unknown): string | null {
  if (body == null) return null;
  if (typeof body === 'string') {
    const t = body.trim();
    if (!t) return null;
    try {
      return extractErrorMessage(JSON.parse(t)) ?? truncate(t, 500);
    } catch {
      return truncate(t, 500);
    }
  }
  if (Array.isArray(body)) {
    for (const item of body) {
      const m = extractErrorMessage(item);
      if (m) return m;
    }
    return null;
  }
  if (typeof body === 'object') {
    const o = body as Record<string, unknown>;
    const err = o.error;
    if (typeof err === 'string' && err.trim()) return err.trim();
    if (err && typeof err === 'object') {
      const e = err as Record<string, unknown>;
      if (typeof e.message === 'string' && e.message.trim()) {
        // OpenRouter puts the upstream message in metadata.raw
        const meta = e.metadata as Record<string, unknown> | undefined;
        const raw = meta && typeof meta.raw === 'string' ? meta.raw : null;
        return raw && !e.message.includes(raw) ? `${e.message}: ${truncate(raw, 500)}` : e.message;
      }
      const inner = extractErrorMessage(err);
      if (inner) return inner;
    }
    if (typeof o.message === 'string' && o.message.trim()) return o.message;
    if (typeof o.detail === 'string' && o.detail.trim()) return o.detail;
  }
  return null;
}

/** Extracts a machine-readable error code/type from a JSON body, lower-cased. */
function extractErrorType(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const o = body as Record<string, unknown>;
  const parts: string[] = [];
  const err = o.error && typeof o.error === 'object' ? (o.error as Record<string, unknown>) : null;
  for (const src of [o, err]) {
    if (!src) continue;
    for (const k of ['type', 'code', 'status']) {
      const v = src[k];
      if (typeof v === 'string' || typeof v === 'number') parts.push(String(v));
    }
  }
  return parts.join(' ').toLowerCase();
}

/**
 * "The context is too long" across providers: OpenAI/DeepSeek/OpenRouter/Mistral
 * ("maximum context length"), Anthropic ("prompt is too long"), Gemini ("exceeds the
 * maximum number of tokens"), xAI ("maximum prompt length"), llama.cpp / LM Studio
 * ("exceeds the available context size", "context length of only"), Groq ("reduce the length").
 */
const CONTEXT_RE =
  /context[_ ]length|context window|context[_ ]size|maximum context|prompt is too long|too many tokens|context_length_exceeded|reduce the length|input is too long|maximum number of tokens|maximum prompt length|exceeds? (?:the )?(?:model'?s? )?(?:maximum )?(?:context|token)/i;
const TOOLS_RE =
  /does not support tools|doesn'?t support tools|tools? (?:are|is) not supported|tool use is not supported|not support (?:function|tool)|function calling is not|tool_use is not supported|tool calling is not supported|no endpoints found that support tool use/i;
const MODEL_RE =
  /model[_ ]not[_ ]found|model .{0,80}(?:does not exist|not found|is not available|unknown)|unknown model|invalid model|no such model|not a valid model|no endpoints found for/i;
const QUOTA_RE = /insufficient_quota|quota|billing|credit balance|credits|payment required|exceeded your current/i;

export function classifyMessage(text: string): ErrorCode | null {
  if (TOOLS_RE.test(text)) return 'tools_unsupported';
  if (CONTEXT_RE.test(text)) return 'context_length';
  if (MODEL_RE.test(text)) return 'model_not_found';
  return null;
}

/** Parses Retry-After / retry-after-ms headers into milliseconds. */
export function parseRetryAfter(headers: Headers | Record<string, string | null | undefined> | null | undefined): number | undefined {
  if (!headers) return undefined;
  const get = (k: string): string | null | undefined =>
    headers instanceof Headers ? headers.get(k) : (headers[k] ?? headers[k.toLowerCase()]);
  const ms = get('retry-after-ms');
  if (ms && Number.isFinite(Number(ms))) return Math.max(0, Number(ms));
  const ra = get('retry-after');
  if (!ra) return undefined;
  const secs = Number(ra);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(ra);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

/** Maps an HTTP error response to ErrorInfo. `body` may be text or parsed JSON. */
export function httpError(status: number, body: unknown): ErrorInfo {
  let parsed: unknown = body;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = body;
    }
  }
  const msg = extractErrorMessage(parsed) ?? `HTTP ${status}`;
  const type = extractErrorType(parsed);
  const detail = typeof body === 'string' ? truncate(body) : safeStringify(body);
  const all = `${type} ${msg}`;
  const base = { status, detail, message: msg };

  const special = classifyMessage(all);
  if (special === 'tools_unsupported') return { ...base, code: 'tools_unsupported', retryable: false };
  if (special === 'context_length' && status !== 429) return { ...base, code: 'context_length', retryable: false };

  switch (true) {
    case status === 401:
      return { ...base, code: 'auth', message: `Authentication failed (401): ${msg}`, retryable: false };
    case status === 402:
      return { ...base, code: 'quota', retryable: false };
    case status === 403:
      if (QUOTA_RE.test(all)) return { ...base, code: 'quota', retryable: false };
      return { ...base, code: 'permission', message: `Permission denied (403): ${msg}`, retryable: false };
    case status === 404:
      if (special === 'model_not_found' || /model/i.test(all))
        return { ...base, code: 'model_not_found', retryable: false };
      return { ...base, code: 'not_found', message: `Not found (404) - check the base URL. ${msg}`, retryable: false };
    case status === 408:
      return { ...base, code: 'timeout', retryable: true };
    case status === 413:
      return { ...base, code: 'context_length', retryable: false };
    case status === 429:
      if (/insufficient_quota|billing|credit|exceeded your current quota/i.test(all))
        return { ...base, code: 'quota', retryable: false };
      return { ...base, code: 'rate_limit', retryable: true };
    case status === 529 || /overloaded/i.test(type):
      return { ...base, code: 'overloaded', retryable: true };
    case status === 503:
      return { ...base, code: 'overloaded', retryable: true };
    case status >= 500:
      return { ...base, code: 'server', retryable: true };
    case status === 400 || status === 422:
      if (special === 'model_not_found') return { ...base, code: 'model_not_found', retryable: false };
      if (QUOTA_RE.test(type)) return { ...base, code: 'quota', retryable: false };
      return { ...base, code: 'invalid_request', retryable: false };
    default:
      return { ...base, code: 'unknown', retryable: false };
  }
}

/** Maps an error payload that arrived inside a 200 response / stream. */
export function streamError(payload: unknown): ErrorInfo {
  const o = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const err = o.error && typeof o.error === 'object' ? (o.error as Record<string, unknown>) : o;
  const codeField = err.code ?? err.status ?? o.status;
  const status = typeof codeField === 'number' && codeField >= 400 && codeField < 600 ? codeField : undefined;
  const type = extractErrorType(payload);
  if (status) return httpError(status, payload);
  // Infer a status from well known error types
  if (/rate_limit/.test(type)) return httpError(429, payload);
  if (/overloaded/.test(type)) return httpError(529, payload);
  if (/authentication/.test(type)) return httpError(401, payload);
  if (/permission/.test(type)) return httpError(403, payload);
  if (/not_found/.test(type)) return httpError(404, payload);
  if (/invalid_request/.test(type)) return httpError(400, payload);
  if (/server|internal|api_error/.test(type)) return httpError(500, payload);
  const msg = extractErrorMessage(payload) ?? 'The provider reported an error';
  const special = classifyMessage(`${type} ${msg}`);
  return {
    code: special ?? 'unknown',
    message: msg,
    detail: safeStringify(payload),
    retryable: false,
  };
}

const NET_CODES: Record<string, string> = {
  ECONNREFUSED: 'Connection refused',
  ENOTFOUND: 'Host not found',
  EAI_AGAIN: 'DNS lookup failed',
  ECONNRESET: 'Connection reset',
  EPIPE: 'Connection closed',
  ETIMEDOUT: 'Connection timed out',
  EHOSTUNREACH: 'Host unreachable',
  ENETUNREACH: 'Network unreachable',
  UND_ERR_CONNECT_TIMEOUT: 'Connection timed out',
  UND_ERR_SOCKET: 'Connection closed by the server',
  UND_ERR_HEADERS_TIMEOUT: 'The server did not respond in time',
  UND_ERR_BODY_TIMEOUT: 'The server stopped sending data',
  CERT_HAS_EXPIRED: 'TLS certificate expired',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'Self-signed TLS certificate',
  SELF_SIGNED_CERT_IN_CHAIN: 'Self-signed TLS certificate',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS certificate could not be verified',
};

function findErrorCode(err: unknown, depth = 0): string | undefined {
  if (!err || typeof err !== 'object' || depth > 4) return undefined;
  const e = err as { code?: unknown; cause?: unknown; errors?: unknown };
  if (typeof e.code === 'string' && e.code) return e.code;
  if (Array.isArray(e.errors)) {
    for (const sub of e.errors) {
      const c = findErrorCode(sub, depth + 1);
      if (c) return c;
    }
  }
  return findErrorCode(e.cause, depth + 1);
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'AbortError' || name === 'APIUserAbortError';
}

/** Maps a thrown fetch/network error to ErrorInfo. */
export function networkError(err: unknown, url?: string): ErrorInfo {
  const name = err && typeof err === 'object' ? (err as { name?: unknown }).name : undefined;
  if (name === 'TimeoutError') {
    return { code: 'timeout', message: `The request${url ? ` to ${url}` : ''} timed out`, retryable: true };
  }
  const code = findErrorCode(err);
  const raw = err instanceof Error ? err.message : String(err);
  const causeMsg =
    err instanceof Error && err.cause instanceof Error && err.cause.message ? err.cause.message : undefined;
  const where = url ? safeOrigin(url) : 'the server';
  if (code === 'ECONNREFUSED') {
    return {
      code: 'network',
      message: `Could not connect to ${where} (connection refused). Is the server running and is the address correct?`,
      detail: truncate([raw, causeMsg].filter(Boolean).join(': ')),
      retryable: true,
    };
  }
  if (code && /TIMEOUT|ETIMEDOUT/.test(code)) {
    return {
      code: 'timeout',
      message: `${NET_CODES[code] ?? 'Timed out'} while contacting ${where}`,
      detail: truncate([code, raw, causeMsg].filter(Boolean).join(': ')),
      retryable: true,
    };
  }
  const label = code ? (NET_CODES[code] ?? code) : 'Network error';
  return {
    code: 'network',
    message: `${label} while contacting ${where}${causeMsg && !code ? `: ${causeMsg}` : ''}`,
    detail: truncate([code, raw, causeMsg].filter(Boolean).join(': ')),
    retryable: !(code && /CERT|SIGNATURE/.test(code)),
  };
}

/** Any thrown value -> ErrorInfo. AiaError passes through. */
export function toErrorInfo(err: unknown, url?: string): ErrorInfo {
  if (err instanceof AiaError) return err.info;
  if (isAbortError(err)) return { code: 'cancelled', message: 'Cancelled' };
  if (err instanceof SyntaxError) {
    return { code: 'server', message: `Invalid response from the server: ${err.message}`, retryable: false };
  }
  return networkError(err, url);
}

function safeOrigin(url: string): string {
  try {
    const u = new URL(url);
    return u.origin;
  } catch {
    return url;
  }
}

function safeStringify(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  try {
    return truncate(typeof v === 'string' ? v : JSON.stringify(v));
  } catch {
    return undefined;
  }
}

// ------------------------------- retry --------------------------------------

export interface AttemptResult {
  response: ChatResponse;
  /** Server-requested delay before retrying (Retry-After). */
  retryAfterMs?: number;
}

export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  /** Retry-After values above this are not waited for (the error is returned). */
  maxDelayMs?: number;
}

/**
 * Runs `attempt` up to `maxAttempts` times. A failed attempt is retried only
 * when its error is retryable and no visible content (text / tool call) was
 * streamed. Emits `retry` before waiting and `reset` when the failed attempt
 * emitted anything at all.
 */
export async function withRetry(
  signal: AbortSignal,
  onEvent: (e: ProviderStreamEvent) => void,
  attempt: (emit: (e: ProviderStreamEvent) => void) => Promise<AttemptResult>,
  opts: RetryOptions = {},
): Promise<ChatResponse> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const baseDelay = opts.baseDelayMs ?? 1000;
  const maxDelay = opts.maxDelayMs ?? 60_000;
  for (let n = 1; ; n++) {
    let emittedAny = false;
    let emittedContent = false;
    const emit = (e: ProviderStreamEvent): void => {
      emittedAny = true;
      if (e.type === 'text' || e.type === 'tool_call' || e.type === 'tool_input') emittedContent = true;
      onEvent(e);
    };
    const { response, retryAfterMs } = await attempt(emit);
    if (response.stopReason !== 'error' || !response.error?.retryable) return response;
    if (emittedContent || n >= maxAttempts || signal.aborted) return response;
    const backoff = baseDelay * 2 ** (n - 1) + Math.floor(Math.random() * 250);
    const delayMs = retryAfterMs !== undefined ? Math.max(retryAfterMs, 0) : backoff;
    if (delayMs > maxDelay) return response;
    const notice: RetryNotice = { attempt: n + 1, maxAttempts, delayMs, error: response.error };
    if (emittedAny) onEvent({ type: 'reset' });
    onEvent({ type: 'retry', notice });
    const ok = await sleep(delayMs, signal);
    if (!ok) return { parts: [], stopReason: 'cancelled' };
  }
}

/** Resolves true after `ms`, false if the signal aborts first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
