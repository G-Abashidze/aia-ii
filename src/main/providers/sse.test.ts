import { describe, expect, it } from 'vitest';
import { parseSse, readLines } from './sse';
import type { SseEvent } from './sse';
import { streamOf } from './testServer';

async function collect(chunks: Array<string | Uint8Array>): Promise<SseEvent[]> {
  const out: SseEvent[] = [];
  for await (const e of parseSse(streamOf(chunks))) out.push(e);
  return out;
}

describe('parseSse', () => {
  it('parses LF events', async () => {
    const ev = await collect(['data: {"a":1}\n\ndata: {"a":2}\n\n']);
    expect(ev.map((e) => e.data)).toEqual(['{"a":1}', '{"a":2}']);
  });

  it('parses CRLF and CR line endings, including CR/LF split across chunks', async () => {
    const ev = await collect(['data: one\r', '\n\r\ndata: two\r\rdata: three\r\n\r\n']);
    expect(ev.map((e) => e.data)).toEqual(['one', 'two', 'three']);
  });

  it('ignores comments and keep-alives', async () => {
    const ev = await collect([': OPENROUTER PROCESSING\n\n', ':ping\n', 'data: x\n\n']);
    expect(ev.map((e) => e.data)).toEqual(['x']);
  });

  it('joins multi-line data and keeps event/id fields', async () => {
    const ev = await collect(['event: message_start\nid: 7\ndata: line1\ndata: line2\n\n']);
    expect(ev).toEqual([{ event: 'message_start', id: '7', data: 'line1\nline2' }]);
  });

  it('handles multi-byte characters split across chunks', async () => {
    const bytes = new TextEncoder().encode('data: გამარჯობა 🙂\n\n');
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += 3) chunks.push(bytes.slice(i, i + 3));
    const ev = await collect(chunks);
    expect(ev[0]?.data).toBe('გამარჯობა 🙂');
  });

  it('yields [DONE] and a final event without trailing blank line', async () => {
    const ev = await collect(['data: {"x":1}\n\ndata: [DONE]']);
    expect(ev.map((e) => e.data)).toEqual(['{"x":1}', '[DONE]']);
  });

  it('accepts "data:" without a space and splits back-to-back JSON events', async () => {
    const ev = await collect(['data:{"a":1}\ndata:{"a":2}\n\n']);
    expect(ev.map((e) => e.data)).toEqual(['{"a":1}', '{"a":2}']);
  });

  it('handles events split at arbitrary chunk boundaries', async () => {
    const text = 'data: {"hello":"world"}\n\ndata: {"n":2}\n\n';
    const ev = await collect(text.split(''));
    expect(ev.map((e) => e.data)).toEqual(['{"hello":"world"}', '{"n":2}']);
  });
});

describe('readLines', () => {
  it('splits NDJSON lines', async () => {
    const out: string[] = [];
    for await (const l of readLines(streamOf(['{"a":1}\n{"b"', ':2}\n{"c":3}']))) out.push(l);
    expect(out).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });
});
