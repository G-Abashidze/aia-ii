import { describe, expect, it } from 'vitest';
import type { ChatMessage, ErrorInfo } from '@shared/types';
import type { ChatProvider, ChatRequest, ChatResponse, ProviderStreamEvent } from '../contracts';
import { ToolCallStreamParser, parseToolCallContent, toPromptHistory, withAutoToolFallback, withPromptTools } from './promptTools';
import type { ParsedCall } from './promptTools';

function run(chunks: string[]): { text: string; calls: ParsedCall[] } {
  let text = '';
  const calls: ParsedCall[] = [];
  const p = new ToolCallStreamParser(
    (t) => (text += t),
    (c) => calls.push(c),
  );
  for (const c of chunks) p.feed(c);
  p.end();
  return { text, calls };
}

describe('ToolCallStreamParser', () => {
  it('parses a call split across chunks without leaking tag text', () => {
    const s = 'I will read it.\n<tool_call>\n{"name": "read_file", "arguments": {"path": "a.txt"}}\n</tool_call>';
    const r = run(s.split(''));
    expect(r.text).toBe('I will read it.\n');
    expect(r.calls).toEqual([{ name: 'read_file', args: { path: 'a.txt' } }]);
  });

  it('parses multiple calls and drops hallucinated tool responses', () => {
    const r = run([
      '<tool_call>{"name":"a","arguments":{}}</tool_call>\n<tool_ca',
      'll>{"name":"b","parameters":{"x":1,}}</tool_call><tool_response>fake</tool_',
      'response>',
    ]);
    expect(r.calls).toEqual([
      { name: 'a', args: {} },
      { name: 'b', args: { x: 1 } },
    ]);
    expect(r.text).toBe('\n');
  });

  it('handles a missing closing tag at the end and code fences inside', () => {
    const r = run(['<tool_call>\n```json\n{"name":"x","arguments":"{\\"q\\":2}"}\n```\n']);
    expect(r.calls).toEqual([{ name: 'x', args: { q: 2 } }]);
  });

  it('keeps "<" characters that are not tags', () => {
    const r = run(['a < b and <tool', 'box> c']);
    expect(r.text).toBe('a < b and <toolbox> c');
    expect(r.calls).toEqual([]);
  });

  it('salvages the name from unparseable JSON', () => {
    const calls = parseToolCallContent('{"name": "write", "arguments": {"path": "a", "content": "unterminated}');
    expect(calls[0]?.name).toBe('write');
    expect(typeof calls[0]?.args).toBe('string');
  });
});

describe('toPromptHistory', () => {
  it('renders tool calls and results as text', () => {
    const msgs: ChatMessage[] = [
      {
        id: 'a',
        role: 'assistant',
        createdAt: 1,
        model: { providerId: 'p', modelId: 'm' },
        stopReason: 'tool_use',
        parts: [
          { type: 'text', text: 'Looking' },
          { type: 'tool_call', id: 'c1', name: 'read_file', input: { path: 'a' } },
        ],
        replay: { kind: 'anthropic', model: 'm', data: [] },
      },
      { id: 't', role: 'tool', createdAt: 2, results: [{ toolCallId: 'c1', toolName: 'read_file', content: 'DATA', isError: false }] },
    ];
    const out = toPromptHistory(msgs);
    expect(out[0]).toMatchObject({ role: 'assistant', parts: [{ type: 'text', text: 'Looking\n<tool_call>\n{"name":"read_file","arguments":{"path":"a"}}\n</tool_call>' }] });
    expect(out[0]).not.toHaveProperty('replay');
    expect(out[1]).toMatchObject({ role: 'user', text: '<tool_response name="read_file" id="c1">\nDATA\n</tool_response>' });
  });
});

function fakeProvider(
  respond: (req: ChatRequest, onEvent: (e: ProviderStreamEvent) => void) => ChatResponse,
): ChatProvider & { calls: ChatRequest[] } {
  const calls: ChatRequest[] = [];
  return {
    calls,
    async chat(req, onEvent) {
      calls.push(req);
      return respond(req, onEvent);
    },
    async listModels() {
      return [];
    },
  };
}

const baseReq = (): ChatRequest => ({
  model: 'm',
  system: 'SYS',
  messages: [{ id: 'u', role: 'user', createdAt: 0, text: 'go' }],
  tools: [{ name: 'read_file', description: 'Read', inputSchema: { type: 'object' } }],
  signal: new AbortController().signal,
});

const streamText = (chunks: string[]) => (_req: ChatRequest, onEvent: (e: ProviderStreamEvent) => void): ChatResponse => {
  for (const c of chunks) onEvent({ type: 'text', text: c });
  return { parts: [{ type: 'text', text: chunks.join('') }], stopReason: 'end', usage: { inputTokens: 1, outputTokens: 2 } };
};

describe('withPromptTools', () => {
  it('moves tools into the prompt and returns parsed tool calls', async () => {
    const inner = fakeProvider(streamText(['Ok ', '<tool_call>{"name":"read_file",', '"arguments":{"path":"x"}}</tool_call>']));
    const events: ProviderStreamEvent[] = [];
    const r = await withPromptTools(inner).chat(baseReq(), (e) => events.push(e));
    expect(inner.calls[0]!.tools).toEqual([]);
    expect(inner.calls[0]!.system).toContain('SYS');
    expect(inner.calls[0]!.system).toContain('<tool_call>');
    expect(inner.calls[0]!.system).toContain('"read_file"');
    expect(r.stopReason).toBe('tool_use');
    expect(r.parts[0]).toEqual({ type: 'text', text: 'Ok ' });
    expect(r.parts[1]).toMatchObject({ type: 'tool_call', name: 'read_file', input: { path: 'x' } });
    expect(r.usage).toEqual({ inputTokens: 1, outputTokens: 2 });
    expect(events.map((e) => e.type)).toEqual(['text', 'tool_call', 'tool_input']);
    expect(r.replay).toBeUndefined();
  });
});

describe('withAutoToolFallback', () => {
  it('falls back to prompt mode on tools_unsupported and remembers it', async () => {
    const err: ErrorInfo = { code: 'tools_unsupported', message: 'does not support tools' };
    const inner = fakeProvider((req, onEvent) => {
      if (req.tools.length > 0) return { parts: [], stopReason: 'error', error: err };
      return streamText(['<tool_call>{"name":"read_file","arguments":{}}</tool_call>'])(req, onEvent);
    });
    const memory = new Set<string>();
    const p = withAutoToolFallback(inner, { keyPrefix: 'prov', memory });
    const r1 = await p.chat(baseReq(), () => {});
    expect(r1.stopReason).toBe('tool_use');
    expect(inner.calls).toHaveLength(2);
    expect(memory.size).toBe(1);
    await p.chat(baseReq(), () => {});
    expect(inner.calls).toHaveLength(3); // went straight to prompt mode
    expect(inner.calls[2]!.tools).toEqual([]);
  });
});
