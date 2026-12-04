import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '@shared/types';
import type { ChatRequest, ProviderStreamEvent } from '../contracts';
import { createOpenAIProvider, normalizeOpenAIModels, toOpenAIMessages } from './openai';
import { startServer, writeSse } from './testServer';
import type { Handler, TestServer } from './testServer';

let server: TestServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

async function setup(handler: Handler) {
  server = await startServer(handler);
  const provider = createOpenAIProvider({ baseUrl: `${server.url}/v1`, apiKey: 'sk-test', retryBaseDelayMs: 1 });
  return { server, provider };
}

function req(over: Partial<ChatRequest> = {}): ChatRequest {
  return {
    model: 'm1',
    system: 'sys',
    messages: [{ id: 'u1', role: 'user', createdAt: 0, text: 'hi' }],
    tools: [{ name: 'read_file', description: 'Read', inputSchema: { type: 'object', properties: {} } }],
    signal: new AbortController().signal,
    ...over,
  };
}

const delta = (d: Record<string, unknown>, finish: string | null = null) => ({
  choices: [{ index: 0, delta: d, finish_reason: finish }],
});

describe('OpenAI adapter', () => {
  it('streams text and reports usage', async () => {
    const { provider, server: s } = await setup(async (_r, res) => {
      await writeSse(res, [
        delta({ role: 'assistant', content: 'Hel' }),
        delta({ content: 'lo' }),
        delta({}, 'stop'),
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } } },
      ]);
    });
    const events: ProviderStreamEvent[] = [];
    const r = await provider.chat(req(), (e) => events.push(e));
    expect(r.stopReason).toBe('end');
    expect(r.parts).toEqual([{ type: 'text', text: 'Hello' }]);
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 4 });
    expect(events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text)).toEqual(['Hel', 'lo']);
    const body = s.requests[0]!.json as Record<string, unknown>;
    expect(s.requests[0]!.url).toBe('/v1/chat/completions');
    expect(s.requests[0]!.headers.authorization).toBe('Bearer sk-test');
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('max_tokens');
    expect((body.messages as unknown[])[0]).toEqual({ role: 'system', content: 'sys' });
    expect((body.tools as Array<{ function: { name: string } }>)[0]!.function.name).toBe('read_file');
  });

  it('assembles split tool-call deltas and treats finish_reason "stop" with tool calls as tool_use', async () => {
    const { provider } = await setup(async (_r, res) => {
      await writeSse(res, [
        delta({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '' } }] }),
        delta({ tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] }),
        delta({ tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] }),
        delta({ tool_calls: [{ index: 1, id: 'call_b', function: { name: 'read_file', arguments: '{"path":' } }] }),
        delta({ tool_calls: [{ index: 1, function: { arguments: '"b.txt"}' } }] }),
        delta({}, 'stop'),
      ]);
    });
    const events: ProviderStreamEvent[] = [];
    const r = await provider.chat(req(), (e) => events.push(e));
    expect(r.stopReason).toBe('tool_use');
    expect(r.parts).toEqual([
      { type: 'tool_call', id: 'call_a', name: 'read_file', input: { path: 'a.txt' } },
      { type: 'tool_call', id: 'call_b', name: 'read_file', input: { path: 'b.txt' } },
    ]);
    expect(events.filter((e) => e.type === 'tool_call')).toEqual([
      { type: 'tool_call', index: 0, id: 'call_a', name: 'read_file' },
      { type: 'tool_call', index: 1, id: 'call_b', name: 'read_file' },
    ]);
  });

  it('handles missing index/id, object arguments, whole arguments in one chunk and missing [DONE]', async () => {
    const { provider } = await setup(async (_r, res) => {
      await writeSse(
        res,
        [
          delta({ tool_calls: [{ function: { name: 'read_file', arguments: { path: 'x' } } }] }),
          delta({ tool_calls: [{ function: { name: 'list', arguments: '{"dir":"."}' } }] }),
          delta({}, 'tool_calls'),
        ],
        { done: false },
      );
    });
    const r = await provider.chat(req(), () => {});
    expect(r.stopReason).toBe('tool_use');
    expect(r.parts).toHaveLength(2);
    const [a, b] = r.parts as Array<{ id: string; name: string; input: unknown }>;
    expect(a!.name).toBe('read_file');
    expect(a!.input).toEqual({ path: 'x' });
    expect(b!.name).toBe('list');
    expect(b!.input).toEqual({ dir: '.' });
    expect(a!.id).toMatch(/^call_/);
    expect(a!.id).not.toBe(b!.id);
  });

  it('reports invalid tool JSON as inputError', async () => {
    const { provider } = await setup(async (_r, res) => {
      await writeSse(res, [delta({ tool_calls: [{ index: 0, id: 'c', function: { name: 'read_file', arguments: '{"path": ' } }] }, 'tool_calls')]);
    });
    const r = await provider.chat(req(), () => {});
    const p = r.parts[0] as { input: unknown; inputError?: string };
    expect(p.input).toEqual({});
    expect(p.inputError).toBeTruthy();
  });

  it('maps reasoning_content / reasoning deltas to thinking', async () => {
    const { provider } = await setup(async (_r, res) => {
      await writeSse(res, [delta({ reasoning_content: 'hmm ' }), delta({ reasoning: 'ok' }), delta({ content: 'Answer' }, 'stop')]);
    });
    const r = await provider.chat(req(), () => {});
    expect(r.parts).toEqual([
      { type: 'thinking', text: 'hmm ok' },
      { type: 'text', text: 'Answer' },
    ]);
  });

  it('maps a JSON error body with status 200', async () => {
    const { provider } = await setup((_r, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid API key provided', code: 401 } }));
    });
    const r = await provider.chat(req(), () => {});
    expect(r.stopReason).toBe('error');
    expect(r.error?.code).toBe('auth');
  });

  it('handles a mid-stream error chunk: keeps text, drops tool calls', async () => {
    const { provider } = await setup(async (_r, res) => {
      await writeSse(res, [
        delta({ content: 'partial' }),
        delta({ tool_calls: [{ index: 0, id: 'c', function: { name: 'read_file', arguments: '{}' } }] }),
        { error: { message: 'Upstream overloaded', code: 502 } },
      ]);
    });
    const r = await provider.chat(req(), () => {});
    expect(r.stopReason).toBe('error');
    expect(r.error?.code).toBe('server');
    expect(r.parts).toEqual([{ type: 'text', text: 'partial' }]);
  });

  it('retries once without optional fields when the server rejects them', async () => {
    const { provider, server: s } = await setup(async (r, res) => {
      const body = r.json as Record<string, unknown>;
      if (body.stream_options) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unrecognized request argument: stream_options' } }));
        return;
      }
      await writeSse(res, [delta({ content: 'ok' }, 'stop')]);
    });
    const r = await provider.chat(req({ maxOutputTokens: 100 }), () => {});
    expect(r.stopReason).toBe('end');
    expect(s.requests).toHaveLength(2);
    expect(s.requests[0]!.json).toHaveProperty('max_tokens', 100);
    expect(s.requests[1]!.json).not.toHaveProperty('stream_options');
  });

  it('maps 401 to auth without retrying', async () => {
    const { provider, server: s } = await setup((_r, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'bad key' } }));
    });
    const r = await provider.chat(req(), () => {});
    expect(r.error?.code).toBe('auth');
    expect(r.error?.status).toBe(401);
    expect(s.requests).toHaveLength(1);
  });

  it('retries 429 honoring retry-after and emits retry events', async () => {
    let n = 0;
    const { provider } = await setup(async (_r, res) => {
      if (n++ === 0) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'retry-after': '0' });
        res.end(JSON.stringify({ error: { message: 'Rate limit reached' } }));
        return;
      }
      await writeSse(res, [delta({ content: 'ok' }, 'stop')]);
    });
    const events: ProviderStreamEvent[] = [];
    const r = await provider.chat(req(), (e) => events.push(e));
    expect(r.stopReason).toBe('end');
    const retry = events.find((e) => e.type === 'retry');
    expect(retry).toBeTruthy();
    expect((retry as { notice: { error: { code: string }; delayMs: number } }).notice.error.code).toBe('rate_limit');
    expect((retry as { notice: { delayMs: number } }).notice.delayMs).toBe(0);
  });

  it('does not retry 429 quota errors', async () => {
    const { provider, server: s } = await setup((_r, res) => {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'You exceeded your current quota', code: 'insufficient_quota' } }));
    });
    const r = await provider.chat(req(), () => {});
    expect(r.error?.code).toBe('quota');
    expect(s.requests).toHaveLength(1);
  });

  it.each([
    ['OpenAI', { error: { message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 130512 tokens.", type: 'invalid_request_error', code: 'context_length_exceeded' } }],
    ['Gemini', { error: { message: 'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).', code: 400 } }],
    ['xAI', { error: { message: "This model's maximum prompt length is 131072 but the request contains 200000 tokens." } }],
    ['llama.cpp', { error: { code: 400, message: 'the request exceeds the available context size, try increasing it', type: 'exceed_context_size_error' } }],
    ['Groq', { error: { message: 'Please reduce the length of the messages or completion.', type: 'invalid_request_error' } }],
  ])('maps a %s context overflow to context_length without retrying', async (_name, body) => {
    const { provider, server: s } = await setup((_r, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    const r = await provider.chat(req(), () => {});
    expect(r.stopReason).toBe('error');
    expect(r.error?.code).toBe('context_length');
    expect(s.requests).toHaveLength(1);
  });

  it('maps a context overflow reported inside the stream', async () => {
    const { provider } = await setup(async (_r, res) => {
      await writeSse(res, [{ error: { message: 'Context length exceeded: 40000 > 32768', type: 'invalid_request_error' } }]);
    });
    const r = await provider.chat(req(), () => {});
    expect(r.error?.code).toBe('context_length');
  });

  it('detects "does not support tools"', async () => {
    const { provider } = await setup((_r, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'registry.ollama.ai/library/gemma:2b does not support tools' } }));
    });
    const r = await provider.chat(req(), () => {});
    expect(r.error?.code).toBe('tools_unsupported');
  });

  it('maps connection refused to network with a helpful message', async () => {
    const tmp = await startServer(() => {});
    const url = tmp.url;
    await tmp.close();
    const provider = createOpenAIProvider({ baseUrl: `${url}/v1`, retryBaseDelayMs: 1 });
    const events: ProviderStreamEvent[] = [];
    const r = await provider.chat(req(), (e) => events.push(e));
    expect(r.stopReason).toBe('error');
    expect(r.error?.code).toBe('network');
    expect(r.error?.message).toMatch(/connection refused/i);
    expect(events.filter((e) => e.type === 'retry')).toHaveLength(2);
  });

  it('returns cancelled when aborted mid-stream', async () => {
    const { provider } = await setup(async (_r, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify(delta({ content: 'start' }))}\n\n`);
      // never finishes
    });
    const ac = new AbortController();
    const r = await provider.chat(req({ signal: ac.signal }), (e) => {
      if (e.type === 'text') ac.abort();
    });
    expect(r.stopReason).toBe('cancelled');
    expect(r.parts).toEqual([{ type: 'text', text: 'start' }]);
  });

  it('uses max_completion_tokens for api.openai.com', async () => {
    let body: Record<string, unknown> = {};
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(`data: ${JSON.stringify(delta({ content: 'x' }, 'stop'))}\n\ndata: [DONE]\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as typeof fetch;
    const provider = createOpenAIProvider({ baseUrl: 'https://api.openai.com/v1', apiKey: 'k', fetch: fakeFetch });
    await provider.chat(req({ maxOutputTokens: 500 }), () => {});
    expect(body.max_completion_tokens).toBe(500);
    expect(body).not.toHaveProperty('max_tokens');
  });

  it('lists models (OpenRouter shape)', async () => {
    const { provider } = await setup((_r, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'a/b', name: 'A B', context_length: 128000, supported_parameters: ['tools'], top_provider: { max_completion_tokens: 4096 } },
            { id: 'c/d', context_length: 8000, supported_parameters: [] },
          ],
        }),
      );
    });
    const models = await provider.listModels();
    expect(models).toEqual([
      { id: 'a/b', label: 'A B', contextWindow: 128000, maxOutputTokens: 4096, supportsTools: true, source: 'fetched' },
      { id: 'c/d', contextWindow: 8000, supportsTools: false, source: 'fetched' },
    ]);
  });

  it('listModels throws AiaError on auth failure', async () => {
    const { provider } = await setup((_r, res) => {
      res.writeHead(401);
      res.end('unauthorized');
    });
    await expect(provider.listModels()).rejects.toMatchObject({ name: 'AiaError', info: { code: 'auth' } });
  });
});

describe('normalizeOpenAIModels', () => {
  it('accepts arrays and strips Gemini prefixes', () => {
    expect(normalizeOpenAIModels([{ id: 'models/gemini-x' }, 'plain'])).toEqual([
      { id: 'gemini-x', source: 'fetched' },
      { id: 'plain', source: 'fetched' },
    ]);
  });
});

describe('toOpenAIMessages', () => {
  it('converts history', () => {
    const msgs: ChatMessage[] = [
      { id: '1', role: 'user', createdAt: 0, text: 'summary of earlier', kind: 'summary' },
      {
        id: '2',
        role: 'assistant',
        createdAt: 0,
        model: { providerId: 'p', modelId: 'm' },
        stopReason: 'tool_use',
        parts: [
          { type: 'thinking', text: 'secret' },
          { type: 'text', text: 'Let me look' },
          { type: 'tool_call', id: 't1', name: 'read_file', input: { path: 'a' } },
          { type: 'tool_call', id: 't2', name: 'read_file', input: { path: 'b' } },
        ],
      },
      {
        id: '3',
        role: 'tool',
        createdAt: 0,
        results: [
          { toolCallId: 't1', toolName: 'read_file', content: 'A', isError: false },
          { toolCallId: 't2', toolName: 'read_file', content: 'B', isError: true },
        ],
      },
      { id: '4', role: 'assistant', createdAt: 0, model: { providerId: 'p', modelId: 'm' }, stopReason: 'error', parts: [] },
    ];
    expect(toOpenAIMessages('', msgs)).toEqual([
      { role: 'user', content: 'summary of earlier' },
      {
        role: 'assistant',
        content: 'Let me look',
        tool_calls: [
          { id: 't1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } },
          { id: 't2', type: 'function', function: { name: 'read_file', arguments: '{"path":"b"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 't1', content: 'A' },
      { role: 'tool', tool_call_id: 't2', content: 'B' },
    ]);
  });
});
