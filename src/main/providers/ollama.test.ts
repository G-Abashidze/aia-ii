import type http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatRequest, ProviderStreamEvent } from '../contracts';
import { createOllamaProvider, toOllamaMessages } from './ollama';
import { startServer } from './testServer';
import type { Handler, TestServer } from './testServer';

let server: TestServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

async function setup(handler: Handler, contextLength?: number) {
  server = await startServer(handler);
  return createOllamaProvider({ baseUrl: server.url, retryBaseDelayMs: 1, contextLength: contextLength ?? null });
}

function ndjson(res: http.ServerResponse, lines: unknown[]): void {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
  for (const l of lines) res.write(`${JSON.stringify(l)}\n`);
  res.end();
}

function req(over: Partial<ChatRequest> = {}): ChatRequest {
  return {
    model: 'qwen3:8b',
    system: 'sys',
    messages: [{ id: 'u', role: 'user', createdAt: 0, text: 'hi' }],
    tools: [{ name: 'list', description: 'List', inputSchema: { type: 'object', properties: {} } }],
    signal: new AbortController().signal,
    ...over,
  };
}

describe('Ollama adapter', () => {
  it('streams thinking, text, tool calls (object args, no ids) and usage', async () => {
    const provider = await setup((_r, res) =>
      ndjson(res, [
        { model: 'qwen3:8b', message: { role: 'assistant', content: '', thinking: 'think' }, done: false },
        { model: 'qwen3:8b', message: { role: 'assistant', content: 'Sure' }, done: false },
        {
          model: 'qwen3:8b',
          message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list', arguments: { dir: '.' } } }] },
          done: false,
        },
        { model: 'qwen3:8b', message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 30, eval_count: 7 },
      ]),
    4096);
    const events: ProviderStreamEvent[] = [];
    const r = await provider.chat(req({ contextLength: 8192 }), (e) => events.push(e));
    expect(r.stopReason).toBe('tool_use');
    expect(r.parts[0]).toEqual({ type: 'thinking', text: 'think' });
    expect(r.parts[1]).toEqual({ type: 'text', text: 'Sure' });
    const call = r.parts[2] as { type: string; id: string; name: string; input: unknown };
    expect(call).toMatchObject({ type: 'tool_call', name: 'list', input: { dir: '.' } });
    expect(call.id).toMatch(/^call_/);
    expect(r.usage).toEqual({ inputTokens: 30, outputTokens: 7 });
    const body = server!.requests[0]!.json as Record<string, unknown>;
    expect(server!.requests[0]!.url).toBe('/api/chat');
    expect(body.options).toEqual({ num_ctx: 8192 });
    expect(body.stream).toBe(true);
    expect(Array.isArray(body.tools)).toBe(true);
  });

  it('uses the configured context length when the request has none', async () => {
    const provider = await setup((_r, res) => ndjson(res, [{ message: { content: 'x' }, done: true, done_reason: 'stop' }]), 4096);
    await provider.chat(req(), () => {});
    expect((server!.requests[0]!.json as Record<string, unknown>).options).toEqual({ num_ctx: 4096 });
  });

  it('detects "does not support tools"', async () => {
    const provider = await setup((_r, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'registry.ollama.ai/library/gemma2:2b does not support tools' }));
    });
    const r = await provider.chat(req(), () => {});
    expect(r.stopReason).toBe('error');
    expect(r.error?.code).toBe('tools_unsupported');
  });

  it('maps model not found', async () => {
    const provider = await setup((_r, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'model "nope" not found, try pulling it first' }));
    });
    const r = await provider.chat(req(), () => {});
    expect(r.error?.code).toBe('model_not_found');
  });

  it('maps a context overflow to context_length', async () => {
    const provider = await setup((_r, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'the input length exceeds the context length' }));
    });
    const r = await provider.chat(req(), () => {});
    expect(r.error?.code).toBe('context_length');
    const streamed = await setup((_r, res) => ndjson(res, [{ error: 'input length exceeds the context length (4096)' }]));
    expect((await streamed.chat(req(), () => {})).error?.code).toBe('context_length');
  });

  it('handles an in-stream error line', async () => {
    const provider = await setup((_r, res) => ndjson(res, [{ message: { content: 'a' }, done: false }, { error: 'something broke' }]));
    const r = await provider.chat(req(), () => {});
    expect(r.stopReason).toBe('error');
    expect(r.parts).toEqual([{ type: 'text', text: 'a' }]);
  });

  it('lists models via /api/tags', async () => {
    const provider = await setup((_r, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'llama3:8b', model: 'llama3:8b', details: { parameter_size: '8B' } }] }));
    });
    expect(await provider.listModels()).toEqual([{ id: 'llama3:8b', label: 'llama3:8b (8B)', source: 'fetched' }]);
  });

  it('converts tool history', () => {
    expect(
      toOllamaMessages('', [
        {
          id: 'a',
          role: 'assistant',
          createdAt: 0,
          model: { providerId: 'p', modelId: 'm' },
          stopReason: 'tool_use',
          parts: [{ type: 'tool_call', id: 'c1', name: 'list', input: { dir: '.' } }],
        },
        { id: 't', role: 'tool', createdAt: 0, results: [{ toolCallId: 'c1', toolName: 'list', content: 'x', isError: false }] },
      ]),
    ).toEqual([
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'list', arguments: { dir: '.' } } }] },
      { role: 'tool', content: 'x', tool_name: 'list' },
    ]);
  });
});
