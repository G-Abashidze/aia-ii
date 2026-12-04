/**
 * Small helpers shared by the adapters.
 */
import { randomUUID } from 'node:crypto';
import type { AssistantPart, ToolCallPart } from '@shared/types';
import type { ProviderStreamEvent } from '../contracts';

export function joinUrl(base: string, path: string): string {
  return `${base.trim().replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

export function synthToolCallId(): string {
  return `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

/** Combines the caller's signal with a timeout. */
export function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const t = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, t]) : t;
}

/**
 * Lenient JSON object parser for tool arguments: tolerates code fences,
 * surrounding prose, trailing commas, single-quoted-free JSON5-ish trivia,
 * and double-encoded strings.
 */
export function parseJsonLenient(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const attempts: string[] = [];
  let t = text.trim();
  attempts.push(t);
  const fence = /^```(?:json|JSON)?\s*([\s\S]*?)\s*```$/.exec(t);
  if (fence?.[1] !== undefined) {
    t = fence[1].trim();
    attempts.push(t);
  }
  const first = t.indexOf('{');
  const last = t.lastIndexOf('}');
  if (first > 0 || (last !== -1 && last < t.length - 1)) {
    if (first !== -1 && last > first) attempts.push(t.slice(first, last + 1));
  }
  const withoutTrailingCommas = (s: string): string => s.replace(/,\s*([}\]])/g, '$1');
  for (const a of [...attempts]) attempts.push(withoutTrailingCommas(a));
  let lastErr = 'empty';
  for (const a of attempts) {
    if (!a) continue;
    try {
      let v: unknown = JSON.parse(a);
      if (typeof v === 'string') {
        const s = v.trim();
        if (s.startsWith('{')) {
          try {
            v = JSON.parse(s);
          } catch {
            /* keep string */
          }
        }
      }
      return { ok: true, value: v };
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
  }
  return { ok: false, error: lastErr };
}

/** Parses tool-call arguments (string or already-an-object) into a ToolCallPart input. */
export function parseToolArguments(raw: unknown): { input: Record<string, unknown>; inputError?: string } {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { input: raw as Record<string, unknown> };
  if (raw == null) return { input: {} };
  if (typeof raw !== 'string') return { input: {}, inputError: 'Tool arguments must be a JSON object' };
  if (raw.trim() === '') return { input: {} };
  const r = parseJsonLenient(raw);
  if (!r.ok) return { input: {}, inputError: `Invalid JSON in tool arguments: ${r.error}` };
  if (r.value && typeof r.value === 'object' && !Array.isArray(r.value)) {
    return { input: r.value as Record<string, unknown> };
  }
  if (r.value === null) return { input: {} };
  return { input: {}, inputError: 'Tool arguments must be a JSON object' };
}

interface ToolSlot {
  /** Sequential index exposed in events. */
  index: number;
  id: string;
  name: string;
  args: string;
  /** Arguments that arrived as an object (wins over `args`). */
  argsObject?: Record<string, unknown>;
}

/**
 * Accumulates streamed content into AssistantParts and emits events.
 * Tool calls get sequential indexes (0, 1, ...) in order of appearance.
 */
export class ResponseBuilder {
  private readonly items: Array<{ kind: 'text' | 'thinking'; text: string } | { kind: 'tool'; slot: ToolSlot }> = [];
  private readonly tools: ToolSlot[] = [];
  constructor(private readonly emit: (e: ProviderStreamEvent) => void) {}

  get hasContent(): boolean {
    return this.items.length > 0;
  }

  get toolCount(): number {
    return this.tools.length;
  }

  text(t: string): void {
    if (!t) return;
    const last = this.items[this.items.length - 1];
    if (last && last.kind === 'text') last.text += t;
    else this.items.push({ kind: 'text', text: t });
    this.emit({ type: 'text', text: t });
  }

  thinking(t: string): void {
    if (!t) return;
    const last = this.items[this.items.length - 1];
    if (last && last.kind === 'thinking') last.text += t;
    else this.items.push({ kind: 'thinking', text: t });
    this.emit({ type: 'thinking', text: t });
  }

  /** Starts a tool call; returns its sequential index. */
  startTool(id: string | undefined | null, name: string): number {
    const slot: ToolSlot = { index: this.tools.length, id: id || synthToolCallId(), name, args: '' };
    this.tools.push(slot);
    this.items.push({ kind: 'tool', slot });
    this.emit({ type: 'tool_call', index: slot.index, id: slot.id, name: slot.name });
    return slot.index;
  }

  toolArgs(index: number, delta: string): void {
    const slot = this.tools[index];
    if (!slot || !delta) return;
    slot.args += delta;
    this.emit({ type: 'tool_input', index, delta });
  }

  /** Arguments delivered as a complete object. */
  toolArgsObject(index: number, obj: Record<string, unknown>): void {
    const slot = this.tools[index];
    if (!slot) return;
    slot.argsObject = obj;
    const s = JSON.stringify(obj);
    slot.args = s;
    this.emit({ type: 'tool_input', index, delta: s });
  }

  toolSlot(index: number): { id: string; name: string; args: string } | undefined {
    return this.tools[index];
  }

  setToolName(index: number, name: string): void {
    const slot = this.tools[index];
    if (slot && !slot.name) slot.name = name;
  }

  parts(includeTools = true): AssistantPart[] {
    const out: AssistantPart[] = [];
    for (const it of this.items) {
      if (it.kind === 'tool') {
        if (!includeTools) continue;
        const parsed = it.slot.argsObject ? { input: it.slot.argsObject } : parseToolArguments(it.slot.args);
        const part: ToolCallPart = { type: 'tool_call', id: it.slot.id, name: it.slot.name, input: parsed.input };
        if (!it.slot.name) part.inputError = 'The model produced a tool call without a tool name';
        else if (parsed.inputError) part.inputError = parsed.inputError;
        out.push(part);
      } else if (it.kind === 'text') {
        out.push({ type: 'text', text: it.text });
      } else {
        out.push({ type: 'thinking', text: it.text });
      }
    }
    return out;
  }
}

/** Reads a response body as text without throwing. */
export async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return '';
  }
}

export function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
