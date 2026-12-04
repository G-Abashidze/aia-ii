/**
 * Tolerant stream readers: Server-Sent Events and newline-delimited lines (NDJSON).
 *
 * Handles CRLF / LF / CR line endings, comment lines (": OPENROUTER PROCESSING"),
 * multi-line `data:` fields, multi-byte UTF-8 characters split across chunks,
 * and a final event without the terminating blank line. `[DONE]` is yielded as
 * a normal event (`data === '[DONE]'`); callers decide what to do with it.
 */

export interface SseEvent {
  /** `event:` field; undefined when absent (= "message"). */
  event?: string;
  data: string;
  id?: string;
}

/** Yields decoded text lines (without terminators) from a byte stream. */
export async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  // true when the previous chunk ended in '\r' (a following '\n' belongs to it).
  let pendingCR = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      let text = decoder.decode(value, { stream: true });
      if (pendingCR && text.startsWith('\n')) text = text.slice(1);
      pendingCR = false;
      buffer += text;
      let start = 0;
      for (let i = 0; i < buffer.length; i++) {
        const ch = buffer.charCodeAt(i);
        if (ch === 10 /* \n */ || ch === 13 /* \r */) {
          yield buffer.slice(start, i);
          if (ch === 13) {
            if (i + 1 < buffer.length) {
              if (buffer.charCodeAt(i + 1) === 10) i++;
            } else {
              pendingCR = true;
            }
          }
          start = i + 1;
        }
      }
      buffer = buffer.slice(start);
    }
    buffer += decoder.decode();
    if (buffer.length > 0) yield buffer;
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

/** Parses an SSE byte stream into events. */
export async function* parseSse(stream: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  let dataLines: string[] = [];
  let hasData = false;
  let event: string | undefined;
  let id: string | undefined;

  const flush = (): SseEvent | null => {
    if (!hasData) {
      event = undefined;
      return null;
    }
    const out: SseEvent = { data: dataLines.join('\n') };
    if (event !== undefined) out.event = event;
    if (id !== undefined) out.id = id;
    dataLines = [];
    hasData = false;
    event = undefined;
    return out;
  };

  for await (const line of readLines(stream)) {
    if (line === '') {
      const ev = flush();
      if (ev) yield ev;
      continue;
    }
    if (line.startsWith(':')) continue; // comment / keep-alive
    const colon = line.indexOf(':');
    let field: string;
    let value: string;
    if (colon === -1) {
      field = line;
      value = '';
    } else {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
    }
    switch (field) {
      case 'data':
        // Tolerate servers that omit the blank line between events: a new
        // complete JSON object right after another one starts a new event.
        if (hasData && looksLikeCompleteJson(dataLines.join('\n')) && looksLikeJsonStart(value)) {
          const ev = flush();
          if (ev) yield ev;
        }
        dataLines.push(value);
        hasData = true;
        break;
      case 'event':
        event = value;
        break;
      case 'id':
        id = value;
        break;
      default:
        // retry / unknown fields are ignored. Some broken servers send raw JSON
        // lines without "data:" - accept them.
        if (colon === -1 || looksLikeJsonStart(line)) {
          if (looksLikeJsonStart(line)) {
            if (hasData) {
              const ev = flush();
              if (ev) yield ev;
            }
            dataLines.push(line);
            hasData = true;
          }
        }
        break;
    }
  }
  const last = flush();
  if (last) yield last;
}

function looksLikeJsonStart(s: string): boolean {
  const t = s.trimStart();
  return t.startsWith('{') || t.startsWith('[');
}

function looksLikeCompleteJson(s: string): boolean {
  const t = s.trim();
  if (!(t.startsWith('{') || t.startsWith('['))) return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    return false;
  }
}
