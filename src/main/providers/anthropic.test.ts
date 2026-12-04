import type http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '@shared/types';
import type { ChatRequest, ProviderStreamEvent } from '../contracts';
import {
  buildAnthropicParams,
  createAnthropicProvider,
  resolveMaxTokens,
  supportsAdaptiveThinking,
  toAnthropicMessages,
} from './anthropic';
import { startServer } from './testServer';
import type { Handler, TestServer } from './testServer';

const model = { providerId: 'p', modelId: 'claude-opus-5-5' };

function req(over: Partial<ChatRequest> = {}): ChatRequest {
  return {
    model: 'claude-opus-5-5',
    system: 'You are helpful',
    messages: [{ id: 'u1', role: 'user', createdAt: 0, text: 'hi' }],
    tools: [{ name: 'read_file', description: 'Read a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }],
    signal: new AbortController().signal,
    ...over,
  };
}

describe('anthropic conversion', () => {
  it('replays verbatim content and converts neutral parts otherwise', () => {
    const replayData = [
      { type: 'thinking', thinking: 'summary', signature: 'sig' },
      { type: 'tool_use', id: 'tu1', name: 'read_file', input: { path: 'a' } },
    ];
    const msgs: ChatMessage[] = [
      { id: '1', role: 'user', createdAt: 0, text: 'do it' },
      {
        id: '2',
        role: 'assistant',
        createdAt: 0,
        model,
        stopReason: 'tool_use',
        parts: [{ type: 'tool_call', id: 'tu1', name: 'read_file', input: { path: 'a' } }],
        replay: { kind: 'anthropic', model: 'claude-opus-5-5', data: replayData },
      },
      {
        id: '3',
        role: 'tool',
        createdAt: 0,
        results: [
          { toolCallId: 'tu1', toolName: 'read_file', content: 'A', isError: false },
          { toolCallId: 'tu2', toolName: 'read_file', content: '', isError: true },
        ],
      },
      {
        id: '4',
        role: 'assistant',
        createdAt: 0,
        model,
        stopReason: 'end',
        parts: [
          { type: 'thinking', text: 'no signature' },
          { type: 'text', text: 'Done' },
        ],
        replay: { kind: 'openai', model: 'x', data: {} },
      },
      { id: '5', role: 'assistant', createdAt: 0, model, stopReason: 'error', parts: [] },
      { id: '6', role: 'user', createdAt: 0, text: 'summary', kind: 'summary' },
    ];
    const out = toAnthropicMessages(msgs);
    expect(out).toEqual([
      { role: 'user', content: 'do it' },
      { role: 'assistant', content: replayData },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu1', content: 'A' },
          { type: 'tool_result', tool_use_id: 'tu2', content: '(no output)', is_error: true },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
      { role: 'user', content: 'summary' },
    ]);
    // verbatim: the same array object is sent back
    expect(out[1]!.content).toBe(replayData);
  });

  it('builds params: adaptive thinking, caching, eager streaming, no temperature', () => {
    const p = buildAnthropicParams(req());
    expect(p.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(p.cache_control).toEqual({ type: 'ephemeral' });
    expect(p.max_tokens).toBe(64000);
    expect(p.tools?.[0]).toMatchObject({ name: 'read_file', eager_input_streaming: true });
    expect(p).not.toHaveProperty('temperature');
    expect(p).not.toHaveProperty('tool_choice');
    expect(p.system).toEqual([{ type: 'text', text: 'You are helpful' }]);
  });

  it('thinking policy and max_tokens caps', () => {
    for (const m of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-opus-4-8'])
      expect(supportsAdaptiveThinking(m)).toBe(true);
    for (const m of ['claude-haiku-4-5', 'claude-3-5-sonnet-20241022', 'claude-sonnet-4-5', 'claude-opus-4-1', 'my-proxy-model'])
      expect(supportsAdaptiveThinking(m)).toBe(false);
    expect(buildAnthropicParams(req({ model: 'claude-haiku-4-5' }))).not.toHaveProperty('thinking');
    expect(resolveMaxTokens('claude-opus-5-5', undefined, { id: 'x', source: 'fetched', maxOutputTokens: 32000 })).toBe(32000);
    expect(resolveMaxTokens('claude-3-5-haiku-20241022', undefined)).toBe(8192);
    expect(resolveMaxTokens('claude-opus-5-5', 1000)).toBe(1000);
  });
});

function sse(res: http.ServerResponse, events: Array<Record<string, unknown>>): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const e of events) res.write(`event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
}

const messageStart = {
  type: 'message_start',
  message: {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 },
  },
};

describe('anthropic adapter (mock server)', () => {
  let server: TestServer | null = null;
  afterEach(async () => {
    await server?.close();
    server = null;
  });
  async function setup(handler: Handler) {
    server = await startServer(handler);
    return createAnthropicProvider({ apiKey: 'sk-ant-test', baseUrl: server.url, retryBaseDelayMs: 1 });
  }

  it('streams thinking, text and tool use; returns replay', async () => {
    const provider = await setup((_r, res) =>
      sse(res, [
        messageStart,
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Plan' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'SIG' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Reading.' } },
        { type: 'content_block_stop', index: 1 },
        { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} } },
        { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
        { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"a.txt"}' } },
        { type: 'content_block_stop', index: 2 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 42 } },
        { type: 'message_stop' },
      ]),
    );
    const events: ProviderStreamEvent[] = [];
    const r = await provider.chat(req(), (e) => events.push(e));
    expect(r.stopReason).toBe('tool_use');
    expect(r.parts).toEqual([
      { type: 'thinking', text: 'Plan' },
      { type: 'text', text: 'Reading.' },
      { type: 'tool_call', id: 'toolu_1', name: 'read_file', input: { path: 'a.txt' } },
    ]);
    expect(r.usage).toEqual({ inputTokens: 115, outputTokens: 42, cacheReadTokens: 100, cacheWriteTokens: 5 });
    expect(r.replay).toEqual({
      kind: 'anthropic',
      model: 'claude-opus-5-5',
      data: [
        { type: 'thinking', thinking: 'Plan', signature: 'SIG' },
        { type: 'text', text: 'Reading.' },
        { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.txt' } },
      ],
    });
    expect(events.map((e) => e.type)).toEqual(['thinking', 'text', 'tool_call', 'tool_input', 'tool_input']);
    const body = server!.requests[0]!.json as Record<string, unknown>;
    expect(server!.requests[0]!.url).toBe('/v1/messages');
    expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(body.stream).toBe(true);
  });

  it('maps refusal and max_tokens stop reasons', async () => {
    let reason = 'refusal';
    const provider = await setup((_r, res) =>
      sse(res, [
        messageStart,
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]),
    );
    expect((await provider.chat(req(), () => {})).stopReason).toBe('refusal');
    reason = 'max_tokens';
    expect((await provider.chat(req(), () => {})).stopReason).toBe('max_tokens');
  });

  it('maps 401 to auth and retries 529', async () => {
    let n = 0;
    const provider = await setup((_r, res) => {
      n++;
      if (n === 1) {
        res.writeHead(529, { 'Content-Type': 'application/json', 'retry-after': '0' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
      } else {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
      }
    });
    const events: ProviderStreamEvent[] = [];
    const r = await provider.chat(req(), (e) => events.push(e));
    expect(events.find((e) => e.type === 'retry')).toMatchObject({ notice: { error: { code: 'overloaded' } } });
    expect(r.stopReason).toBe('error');
    expect(r.error?.code).toBe('auth');
  });

  it('maps "prompt is too long" and 413 to context_length without retrying', async () => {
    let n = 0;
    const provider = await setup((_r, res) => {
      n++;
      if (n === 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 210000 tokens > 200000 maximum' } }));
      } else {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'request_too_large', message: 'Request exceeds the maximum allowed number of bytes.' } }));
      }
    });
    const r = await provider.chat(req(), () => {});
    expect(r.error?.code).toBe('context_length');
    expect(n).toBe(1);
    expect((await provider.chat(req(), () => {})).error?.code).toBe('context_length');
  });

  it('handles a mid-stream error event', async () => {
    const provider = await setup((_r, res) =>
      sse(res, [
        messageStart,
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } },
        { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
      ]),
    );
    const r = await provider.chat(req(), () => {});
    expect(r.stopReason).toBe('error');
    expect(r.error?.code).toBe('overloaded');
    expect(r.parts).toEqual([{ type: 'text', text: 'partial' }]);
  });

  it('lists models via the Models API', async () => {
    const provider = await setup((_r, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', created_at: '2026-01-01T00:00:00Z', max_input_tokens: 1000000, max_tokens: 128000, lifecycle: 'active' },
          ],
          has_more: false,
          first_id: 'claude-opus-5-5',
          last_id: 'claude-opus-5-5',
        }),
      );
    });
    const models = await provider.listModels();
    expect(models).toEqual([
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', contextWindow: 1000000, maxOutputTokens: 128000, supportsTools: true, source: 'fetched' },
    ]);
  });

  it('returns cancelled on abort', async () => {
    const provider = await setup((_r, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: message_start\ndata: ${JSON.stringify(messageStart)}\n\n`);
      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'go' } })}\n\n`,
      );
    });
    const ac = new AbortController();
    const r = await provider.chat(req({ signal: ac.signal }), (e) => {
      if (e.type === 'text') ac.abort();
    });
    expect(r.stopReason).toBe('cancelled');
    expect(r.replay).toBeUndefined();
  });
});
