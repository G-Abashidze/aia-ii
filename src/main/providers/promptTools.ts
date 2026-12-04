/**
 * Prompt-based tool calling for models without native function calling.
 *
 * Tools are described in the system prompt; the model writes Hermes-style
 * blocks:  <tool_call>{"name": "...", "arguments": {...}}</tool_call>
 * which are parsed out of the streamed text and turned into tool calls.
 */
import type { ChatMessage, UserMessage } from '@shared/types';
import type { ChatProvider, ChatRequest, ChatResponse, ProviderStreamEvent, ToolSpec } from '../contracts';
import { ResponseBuilder, parseJsonLenient } from './util';

const CALL_OPEN = '<tool_call>';
const CALL_CLOSE = '</tool_call>';
const RESP_OPEN = '<tool_response';
const RESP_CLOSE = '</tool_response>';

export function buildToolManual(tools: ToolSpec[]): string {
  const specs = tools
    .map((t) => JSON.stringify({ name: t.name, description: t.description, parameters: t.inputSchema }))
    .join('\n');
  return [
    '# Tools',
    '',
    'You can call tools. To call a tool, write a block in exactly this format:',
    '',
    '<tool_call>',
    '{"name": "tool_name", "arguments": {"argument_name": "value"}}',
    '</tool_call>',
    '',
    'Rules:',
    '- "arguments" must be a valid JSON object that matches the tool\'s parameters schema.',
    '- You may call several tools in one reply; put each call in its own <tool_call> block.',
    '- After your tool calls, stop writing. The results arrive in the next message inside <tool_response> blocks. Never write <tool_response> blocks yourself.',
    '- When no tool is needed, answer normally without any <tool_call> block.',
    '',
    'Available tools:',
    '<tools>',
    specs,
    '</tools>',
  ].join('\n');
}

function renderCall(name: string, input: Record<string, unknown>): string {
  return `${CALL_OPEN}\n${JSON.stringify({ name, arguments: input })}\n${CALL_CLOSE}`;
}

/** Rewrites native tool calls/results in the history as plain text. */
export function toPromptHistory(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    if (m.role === 'user') out.push(m);
    else if (m.role === 'assistant') {
      const pieces: string[] = [];
      for (const p of m.parts) {
        if (p.type === 'text') pieces.push(p.text);
        else if (p.type === 'tool_call') pieces.push(renderCall(p.name, p.input));
      }
      const text = pieces.join('\n').trim();
      if (!text) continue;
      const { replay: _replay, ...rest } = m;
      out.push({ ...rest, parts: [{ type: 'text', text }] });
    } else {
      const text = m.results
        .map(
          (r) =>
            `<tool_response name="${r.toolName}" id="${r.toolCallId}"${r.isError ? ' error="true"' : ''}>\n${r.content}\n${RESP_CLOSE}`,
        )
        .join('\n');
      const u: UserMessage = { id: m.id, role: 'user', createdAt: m.createdAt, text };
      out.push(u);
    }
  }
  return out;
}

export interface ParsedCall {
  name: string;
  /** Parsed arguments, or the raw text when unparseable. */
  args: Record<string, unknown> | string;
}

/** Parses the content of one <tool_call> block. Returns [] when nothing usable is found. */
export function parseToolCallContent(content: string): ParsedCall[] {
  const r = parseJsonLenient(content);
  if (r.ok) {
    const items = Array.isArray(r.value) ? r.value : [r.value];
    const calls: ParsedCall[] = [];
    for (const it of items) {
      if (!it || typeof it !== 'object') continue;
      const o = it as Record<string, unknown>;
      const fn = o.function && typeof o.function === 'object' ? (o.function as Record<string, unknown>) : null;
      const name = [o.name, o.tool, o.tool_name, fn?.name, typeof o.function === 'string' ? o.function : undefined].find(
        (x): x is string => typeof x === 'string' && x.length > 0,
      );
      if (!name) continue;
      let args: unknown = o.arguments ?? o.parameters ?? o.input ?? o.args ?? fn?.arguments ?? fn?.parameters ?? {};
      if (typeof args === 'string') {
        const pa = parseJsonLenient(args);
        args = pa.ok && pa.value && typeof pa.value === 'object' && !Array.isArray(pa.value) ? pa.value : args;
      }
      if (args === null) args = {};
      calls.push({
        name,
        args: typeof args === 'string' ? args : typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : JSON.stringify(args),
      });
    }
    return calls;
  }
  // Unparseable: salvage the name so the model gets an error result it can act on.
  const nm = /"(?:name|tool)"\s*:\s*"([^"]+)"/.exec(content);
  if (nm?.[1]) {
    const am = /"(?:arguments|parameters|input)"\s*:\s*([\s\S]*)$/.exec(content);
    let raw = am?.[1]?.trim() ?? content;
    raw = raw.replace(/\}\s*$/, '').trim() || raw; // drop the outer object's closing brace
    return [{ name: nm[1], args: raw }];
  }
  return [];
}

/** Longest suffix of `s` that is a proper prefix of one of `tags`. */
function partialTagSuffix(s: string, tags: string[]): number {
  const max = Math.min(s.length, Math.max(...tags.map((t) => t.length - 1)));
  for (let len = max; len > 0; len--) {
    const suf = s.slice(s.length - len);
    if (tags.some((t) => t.startsWith(suf))) return len;
  }
  return 0;
}

/**
 * Incremental parser: feed text chunks, get text / tool calls out. Tag text is
 * never emitted as text; `<tool_response>` blocks hallucinated by the model are dropped.
 */
export class ToolCallStreamParser {
  private mode: 'text' | 'call' | 'response' = 'text';
  private buf = '';
  constructor(
    private readonly onText: (t: string) => void,
    private readonly onCall: (c: ParsedCall) => void,
  ) {}

  feed(chunk: string): void {
    this.buf += chunk;
    for (;;) {
      if (this.mode === 'text') {
        const ci = this.buf.indexOf(CALL_OPEN);
        const ri = this.buf.indexOf(RESP_OPEN);
        const i = ci === -1 ? ri : ri === -1 ? ci : Math.min(ci, ri);
        if (i !== -1) {
          if (i > 0) this.onText(this.buf.slice(0, i));
          if (i === ci) {
            this.buf = this.buf.slice(i + CALL_OPEN.length);
            this.mode = 'call';
          } else {
            this.buf = this.buf.slice(i + RESP_OPEN.length);
            this.mode = 'response';
          }
          continue;
        }
        const keep = partialTagSuffix(this.buf, [CALL_OPEN, RESP_OPEN]);
        const emit = this.buf.slice(0, this.buf.length - keep);
        if (emit) this.onText(emit);
        this.buf = this.buf.slice(this.buf.length - keep);
        return;
      }
      if (this.mode === 'call') {
        const close = this.buf.indexOf(CALL_CLOSE);
        const reopen = this.buf.indexOf(CALL_OPEN);
        if (close !== -1 && (reopen === -1 || close < reopen)) {
          this.finishCall(this.buf.slice(0, close));
          this.buf = this.buf.slice(close + CALL_CLOSE.length);
          this.mode = 'text';
          continue;
        }
        if (reopen !== -1) {
          // missing closing tag before the next call
          this.finishCall(this.buf.slice(0, reopen));
          this.buf = this.buf.slice(reopen + CALL_OPEN.length);
          continue;
        }
        return;
      }
      // response
      const close = this.buf.indexOf(RESP_CLOSE);
      if (close !== -1) {
        this.buf = this.buf.slice(close + RESP_CLOSE.length);
        this.mode = 'text';
        continue;
      }
      const keep = partialTagSuffix(this.buf, [RESP_CLOSE]);
      this.buf = this.buf.slice(this.buf.length - keep);
      return;
    }
  }

  end(): void {
    if (this.mode === 'text') {
      if (this.buf) this.onText(this.buf);
    } else if (this.mode === 'call') {
      const content = this.buf.trim();
      if (content) {
        const calls = parseToolCallContent(content);
        if (calls.length > 0) calls.forEach((c) => this.onCall(c));
        else this.onText(CALL_OPEN + this.buf);
      }
    }
    this.buf = '';
    this.mode = 'text';
  }

  private finishCall(content: string): void {
    const calls = parseToolCallContent(content);
    if (calls.length === 0) {
      if (content.trim()) this.onText(`${CALL_OPEN}${content}${CALL_CLOSE}`);
      return;
    }
    for (const c of calls) this.onCall(c);
  }
}

/** Wraps a provider so tools are described in the prompt instead of sent natively. */
export function withPromptTools(inner: ChatProvider): ChatProvider {
  return {
    listModels: (signal) => inner.listModels(signal),
    async chat(req, onEvent) {
      if (req.tools.length === 0) return inner.chat(req, onEvent);
      const manual = buildToolManual(req.tools);
      const innerReq: ChatRequest = {
        ...req,
        system: req.system.trim() ? `${req.system}\n\n${manual}` : manual,
        messages: toPromptHistory(req.messages),
        tools: [],
      };
      let builder!: ResponseBuilder;
      let parser!: ToolCallStreamParser;
      const fresh = (): void => {
        builder = new ResponseBuilder(onEvent);
        parser = new ToolCallStreamParser(
          (t) => builder.text(t),
          (c) => {
            const idx = builder.startTool(undefined, c.name);
            if (typeof c.args === 'string') builder.toolArgs(idx, c.args);
            else builder.toolArgsObject(idx, c.args);
          },
        );
      };
      fresh();
      const handle = (e: ProviderStreamEvent): void => {
        switch (e.type) {
          case 'text':
            parser.feed(e.text);
            break;
          case 'thinking':
            builder.thinking(e.text);
            break;
          case 'reset':
            onEvent(e);
            fresh();
            break;
          case 'retry':
            onEvent(e);
            break;
          default:
            // Native tool events cannot occur (tools: []); ignore defensively.
            break;
        }
      };
      const res = await inner.chat(innerReq, handle);
      parser.end();
      const failed = res.stopReason === 'error' || res.stopReason === 'cancelled';
      const out: ChatResponse = {
        parts: builder.parts(!failed),
        stopReason: failed
          ? res.stopReason
          : builder.toolCount > 0 && res.stopReason !== 'max_tokens'
            ? 'tool_use'
            : res.stopReason === 'tool_use'
              ? 'end'
              : res.stopReason,
      };
      if (res.usage) out.usage = res.usage;
      if (res.error) out.error = res.error;
      return out;
    },
  };
}

/**
 * Tool mode 'auto': native first; on `tools_unsupported` retry the same request
 * in prompt mode and remember that for this provider+model.
 */
export function withAutoToolFallback(
  inner: ChatProvider,
  opts: { keyPrefix: string; memory: Set<string> },
): ChatProvider {
  const prompt = withPromptTools(inner);
  return {
    listModels: (signal) => inner.listModels(signal),
    async chat(req, onEvent) {
      const key = `${opts.keyPrefix}\u0000${req.model}`;
      if (req.tools.length === 0) return inner.chat(req, onEvent);
      if (opts.memory.has(key)) return prompt.chat(req, onEvent);
      let emitted = false;
      const res = await inner.chat(req, (e) => {
        emitted = true;
        onEvent(e);
      });
      if (res.stopReason === 'error' && res.error?.code === 'tools_unsupported' && !req.signal.aborted) {
        opts.memory.add(key);
        if (emitted) onEvent({ type: 'reset' });
        return prompt.chat(req, onEvent);
      }
      return res;
    },
  };
}
