// Scriptable mock LLM server for end-to-end tests.
//
// Speaks three wire protocols on one port:
//   OpenAI-compatible   POST {any}/v1/chat/completions (SSE)   GET {any}/v1/models
//   Ollama              POST {any}/api/chat (NDJSON)            GET {any}/api/tags
//   Anthropic Messages  POST {any}/v1/messages (SSE)            GET {any}/v1/models (with anthropic-version header)
//
// Conversations are scripted per turn. The last "real" user message selects a
// scenario by a marker like `[[multi]]`; the step is the number of assistant
// turns since that message. A scenario returns a Reply:
//   { text?, toolCalls?: [{ name, args }], chunk?, delayMs?, status?, body?, headers?, usage?: { input, output } }
// `status` turns the reply into an HTTP error (body is sent as JSON); `usage`
// overrides the reported token counts. Requests whose system prompt says
// "summarizing a conversation" (context compaction) use the `summary` scenario.
// When the request carries no native tools but the scenario wants tool calls,
// they are written as prompt-mode `<tool_call>` text blocks.
import { createServer } from 'node:http';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Splits a string into pieces of `size` code points. */
function pieces(text, size) {
  const chars = Array.from(text);
  const out = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''));
  return out;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === 'string' ? b : b && typeof b.text === 'string' ? b.text : ''))
      .join('');
  }
  return '';
}

/** The system prompt of a chat request in any protocol. */
export function systemText(protocol, body) {
  if (protocol === 'anthropic') {
    const s = body.system;
    return typeof s === 'string' ? s : Array.isArray(s) ? s.map((b) => b?.text ?? '').join('\n') : '';
  }
  return (body.messages ?? [])
    .filter((m) => m.role === 'system')
    .map((m) => textOf(m.content))
    .join('\n');
}

/**
 * Converts any protocol's history to [{ role: 'user'|'assistant'|'tool', text, toolName? }].
 */
export function normalize(protocol, body) {
  const out = [];
  for (const m of body.messages ?? []) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      out.push({ role: 'tool', text: textOf(m.content), toolName: m.tool_name, toolCallId: m.tool_call_id });
      continue;
    }
    if (m.role === 'assistant') {
      let text = textOf(m.content);
      if (Array.isArray(m.content)) {
        for (const b of m.content) if (b?.type === 'tool_use') text += `\n[tool_use ${b.name}]`;
      }
      if (Array.isArray(m.tool_calls)) for (const c of m.tool_calls) text += `\n[tool_call ${c.function?.name}]`;
      out.push({ role: 'assistant', text, raw: m });
      continue;
    }
    // user
    if (protocol === 'anthropic' && Array.isArray(m.content) && m.content.some((b) => b?.type === 'tool_result')) {
      for (const b of m.content) {
        if (b?.type === 'tool_result') {
          out.push({ role: 'tool', text: textOf(b.content), toolCallId: b.tool_use_id, isError: !!b.is_error });
        }
      }
      continue;
    }
    const text = textOf(m.content);
    if (text.trimStart().startsWith('<tool_response')) out.push({ role: 'tool', text });
    else out.push({ role: 'user', text });
  }
  return out;
}

export async function startMockLlm({ scenarios = {}, models = { openai: ['mock-gpt'], ollama: ['mock-llama'], anthropic: ['claude-mock-1'] }, log = false } = {}) {
  const modelsFor = (protocol) => (Array.isArray(models) ? models : (models[protocol] ?? []));
  const requests = [];
  /** Per-scenario state (attempt counters etc.). */
  const state = new Map();

  function pickReply(protocol, body) {
    // Context-compaction requests (tool-less, dedicated system prompt) go to the `summary` scenario.
    if (/summarizing a conversation/i.test(systemText(protocol, body))) {
      const marker = 'summary';
      if (!state.has(marker)) state.set(marker, {});
      const scenario = scenarios.summary ?? (() => ({ text: '## Goal\nMock summary.' }));
      const conv = normalize(protocol, body);
      return { marker, step: 0, reply: scenario({ protocol, step: 0, conv, body, state: state.get(marker) }) ?? { text: 'Summary.' } };
    }
    const conv = normalize(protocol, body);
    let lastUser = -1;
    for (let i = conv.length - 1; i >= 0; i--) {
      if (conv[i].role === 'user') {
        lastUser = i;
        break;
      }
    }
    const userText = lastUser >= 0 ? conv[lastUser].text : '';
    const marker = /\[\[([\w-]+)\]\]/.exec(userText)?.[1] ?? 'default';
    const after = conv.slice(lastUser + 1);
    const step = after.filter((m) => m.role === 'assistant').length;
    let lastAssistant = -1;
    for (let i = conv.length - 1; i >= 0; i--) {
      if (conv[i].role === 'assistant') {
        lastAssistant = i;
        break;
      }
    }
    const toolResults = lastAssistant > lastUser ? conv.slice(lastAssistant + 1).filter((m) => m.role === 'tool') : [];
    const scenario = scenarios[marker] ?? scenarios.default;
    if (!scenario) return { marker, step, reply: { text: `No scenario "${marker}".` } };
    if (!state.has(marker)) state.set(marker, {});
    const ctx = { protocol, step, conv, userText, toolResults, body, state: state.get(marker) };
    return { marker, step, reply: scenario(ctx) ?? { text: 'OK' } };
  }

  async function readBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    try {
      return raw ? JSON.parse(raw) : {};
    } catch {
      return { _raw: raw };
    }
  }

  function sendError(res, reply) {
    const headers = { 'content-type': 'application/json', ...(reply.headers ?? {}) };
    res.writeHead(reply.status, headers);
    res.end(JSON.stringify(reply.body ?? { error: { message: `HTTP ${reply.status}` } }));
  }

  /** Writes with backpressure-free pacing; resolves false when the client went away. */
  function makeWriter(res) {
    let closed = false;
    res.on('close', () => {
      closed = true;
    });
    return {
      get closed() {
        return closed;
      },
      write(s) {
        if (!closed) res.write(s);
        return !closed;
      },
    };
  }

  function promptModeText(reply) {
    let text = reply.text ?? '';
    for (const c of reply.toolCalls ?? []) {
      text += `${text ? '\n' : ''}<tool_call>\n${JSON.stringify({ name: c.name, arguments: c.args ?? {} })}\n</tool_call>`;
    }
    return text;
  }

  // ------------------------------------------------------------------ OpenAI

  async function openaiChat(res, body, reply) {
    const w = makeWriter(res);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const id = `chatcmpl-${Date.now()}`;
    const send = (delta, finish = null, extra = {}) =>
      w.write(
        `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`,
      );
    const nativeTools = Array.isArray(body.tools) && body.tools.length > 0;
    const text = nativeTools ? (reply.text ?? '') : promptModeText(reply);
    const chunk = reply.chunk ?? 6;
    const delay = reply.delayMs ?? 15;
    send({ role: 'assistant', content: '' });
    for (const p of text ? pieces(text, chunk) : []) {
      if (w.closed) return;
      send({ content: p });
      await sleep(delay);
    }
    const calls = nativeTools ? (reply.toolCalls ?? []) : [];
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i];
      const callId = `call_${Math.random().toString(36).slice(2, 10)}`;
      send({ tool_calls: [{ index: i, id: callId, type: 'function', function: { name: c.name, arguments: '' } }] });
      for (const p of pieces(JSON.stringify(c.args ?? {}), 7)) {
        if (w.closed) return;
        send({ tool_calls: [{ index: i, function: { arguments: p } }] });
        await sleep(delay);
      }
    }
    send({}, calls.length ? 'tool_calls' : 'stop');
    w.write(
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: body.model, choices: [], usage: { prompt_tokens: reply.usage?.input ?? 1200, completion_tokens: reply.usage?.output ?? 80, total_tokens: (reply.usage?.input ?? 1200) + (reply.usage?.output ?? 80) } })}\n\n`,
    );
    w.write('data: [DONE]\n\n');
    res.end();
  }

  // ------------------------------------------------------------------ Ollama

  async function ollamaChat(res, body, reply) {
    const w = makeWriter(res);
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    const nativeTools = Array.isArray(body.tools) && body.tools.length > 0;
    const text = nativeTools ? (reply.text ?? '') : promptModeText(reply);
    const line = (o) => w.write(`${JSON.stringify({ model: body.model, created_at: new Date().toISOString(), ...o })}\n`);
    for (const p of text ? pieces(text, reply.chunk ?? 6) : []) {
      if (w.closed) return;
      line({ message: { role: 'assistant', content: p }, done: false });
      await sleep(reply.delayMs ?? 15);
    }
    const calls = nativeTools ? (reply.toolCalls ?? []) : [];
    if (calls.length) {
      line({
        message: { role: 'assistant', content: '', tool_calls: calls.map((c) => ({ function: { name: c.name, arguments: c.args ?? {} } })) },
        done: false,
      });
    }
    line({
      message: { role: 'assistant', content: '' },
      done: true,
      done_reason: 'stop',
      prompt_eval_count: reply.usage?.input ?? 900,
      eval_count: reply.usage?.output ?? 40,
    });
    res.end();
  }

  // ------------------------------------------------------------------ Anthropic

  async function anthropicChat(res, body, reply) {
    const w = makeWriter(res);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': 'req_mock' });
    const ev = (type, data) => w.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const delay = reply.delayMs ?? 15;
    ev('message_start', {
      message: {
        id: `msg_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: reply.usage?.input ?? 1500, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    });
    let index = 0;
    if (reply.thinking) {
      ev('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } });
      ev('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: reply.thinking } });
      ev('content_block_delta', { index, delta: { type: 'signature_delta', signature: 'sig-mock-123' } });
      ev('content_block_stop', { index });
      index++;
    }
    if (reply.text) {
      ev('content_block_start', { index, content_block: { type: 'text', text: '' } });
      for (const p of pieces(reply.text, reply.chunk ?? 6)) {
        if (w.closed) return;
        ev('content_block_delta', { index, delta: { type: 'text_delta', text: p } });
        await sleep(delay);
      }
      ev('content_block_stop', { index });
      index++;
    }
    for (const c of reply.toolCalls ?? []) {
      const id = `toolu_${Math.random().toString(36).slice(2, 12)}`;
      ev('content_block_start', { index, content_block: { type: 'tool_use', id, name: c.name, input: {} } });
      for (const p of pieces(JSON.stringify(c.args ?? {}), 7)) {
        if (w.closed) return;
        ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: p } });
        await sleep(delay);
      }
      ev('content_block_stop', { index });
      index++;
    }
    ev('message_delta', {
      delta: { stop_reason: reply.toolCalls?.length ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 42 },
    });
    ev('message_stop', {});
    res.end();
  }

  // ------------------------------------------------------------------ server

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const body = req.method === 'POST' ? await readBody(req) : null;
    const isAnthropic = !!req.headers['anthropic-version'];
    const protocol = path.endsWith('/api/chat') || path.endsWith('/api/tags')
      ? 'ollama'
      : isAnthropic
        ? 'anthropic'
        : 'openai';
    const record = { protocol, method: req.method, path, headers: { ...req.headers }, body, time: Date.now() };
    requests.push(record);
    const models = modelsFor(protocol);
    try {
      if (req.method === 'GET' && path.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (protocol === 'anthropic') {
          res.end(
            JSON.stringify({
              data: models.map((id) => ({ type: 'model', id, display_name: id, created_at: '2026-01-01T00:00:00Z', max_input_tokens: 200000, max_tokens: 32000 })),
              has_more: false,
              first_id: models[0],
              last_id: models[models.length - 1],
            }),
          );
        } else {
          res.end(JSON.stringify({ object: 'list', data: models.map((id) => ({ id, object: 'model', owned_by: 'mock', context_length: 32768 })) }));
        }
        return;
      }
      if (req.method === 'GET' && path.endsWith('/api/tags')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ models: models.map((id) => ({ name: id, model: id, details: { parameter_size: '7B' } })) }));
        return;
      }
      if (req.method === 'GET' && path.endsWith('/api/version')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: '0.0.0-mock' }));
        return;
      }
      const isChat = req.method === 'POST' && (path.endsWith('/chat/completions') || path.endsWith('/api/chat') || path.endsWith('/v1/messages'));
      if (!isChat) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `No route ${req.method} ${path}` } }));
        return;
      }
      const { marker, step, reply } = pickReply(protocol, body);
      record.marker = marker;
      record.step = step;
      if (log) console.log(`[mock] ${protocol} ${marker}#${step} -> ${reply.status ?? 'stream'}`);
      if (reply.status) return sendError(res, reply);
      if (protocol === 'ollama') {
        // Ollama rejects `tools` for models without tool support.
        if (reply.rejectTools && Array.isArray(body.tools) && body.tools.length > 0) {
          return sendError(res, { status: 400, body: { error: `registry.ollama.ai/library/${body.model} does not support tools` } });
        }
        return await ollamaChat(res, body, reply);
      }
      if (reply.rejectTools && Array.isArray(body.tools) && body.tools.length > 0) {
        return sendError(res, { status: 400, body: { error: { message: `${body.model} does not support tools`, type: 'invalid_request_error' } } });
      }
      if (protocol === 'anthropic') return await anthropicChat(res, body, reply);
      return await openaiChat(res, body, reply);
    } catch (err) {
      console.error('[mock] handler failed', err);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: String(err) } }));
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    /** Chat requests (POST) for a scenario marker. */
    chats(marker) {
      return requests.filter((r) => r.method === 'POST' && (!marker || r.marker === marker));
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
