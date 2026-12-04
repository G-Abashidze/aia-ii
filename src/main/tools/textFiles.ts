/**
 * Text file I/O that keeps a file's encoding (BOM / UTF-16) and line endings intact.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export type TextEncodingKind = 'utf8' | 'utf8bom' | 'utf16le' | 'utf16be' | 'latin1';
export type Eol = '\n' | '\r\n';

export interface TextFile {
  text: string;
  encoding: TextEncodingKind;
  eol: Eol;
  size: number;
}

export type TextFileErrorCode = 'not_found' | 'is_directory' | 'too_large' | 'binary';

export class TextFileError extends Error {
  readonly code: TextFileErrorCode;
  constructor(code: TextFileErrorCode, message: string) {
    super(message);
    this.name = 'TextFileError';
    this.code = code;
  }
}

/** Default maximum size of a file read as text. */
export const MAX_TEXT_FILE_BYTES = 10 * 1024 * 1024;

/** Heuristic binary detection on (the start of) a buffer without a UTF-16 BOM. */
export function looksBinary(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8192);
  if (n === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < n; i++) {
    const b = buf[i]!;
    if (b === 0) return true;
    // Control characters other than \t \n \v \f \r and ESC.
    if (b < 32 && b !== 9 && b !== 10 && b !== 11 && b !== 12 && b !== 13 && b !== 27) suspicious++;
  }
  return suspicious / n > 0.1;
}

function swap16(buf: Buffer): Buffer {
  const out = Buffer.from(buf.subarray(0, buf.length - (buf.length % 2)));
  out.swap16();
  return out;
}

const utf8Fatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Decodes bytes, detecting BOMs. Throws TextFileError('binary') for binary content. */
export function decodeText(buf: Buffer): { text: string; encoding: TextEncodingKind } {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString('utf8'), encoding: 'utf8bom' };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: buf.subarray(2).toString('utf16le'), encoding: 'utf16le' };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { text: swap16(buf.subarray(2)).toString('utf16le'), encoding: 'utf16be' };
  }
  if (looksBinary(buf)) throw new TextFileError('binary', 'The file appears to be binary, not text.');
  try {
    return { text: utf8Fatal.decode(buf), encoding: 'utf8' };
  } catch {
    // Legacy 8-bit encoding: latin1 maps bytes 1:1 so unchanged bytes round-trip exactly.
    return { text: buf.toString('latin1'), encoding: 'latin1' };
  }
}

export function encodeText(text: string, encoding: TextEncodingKind): Buffer {
  switch (encoding) {
    case 'utf8bom':
      return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]);
    case 'utf16le':
      return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    case 'utf16be':
      return Buffer.concat([Buffer.from([0xfe, 0xff]), swap16(Buffer.from(text, 'utf16le'))]);
    case 'latin1':
      // Characters outside latin1 cannot be represented: fall back to UTF-8.
      // eslint-disable-next-line no-control-regex
      return /[^\u0000-ÿ]/.test(text) ? Buffer.from(text, 'utf8') : Buffer.from(text, 'latin1');
    default:
      return Buffer.from(text, 'utf8');
  }
}

/** Dominant line ending of a text (LF when there are no line breaks). */
export function detectEol(text: string): Eol {
  let crlf = 0;
  let lf = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
    else lf++;
  }
  return crlf > lf ? '\r\n' : '\n';
}

/** Converts all line endings to `eol`. */
export function convertEol(text: string, eol: Eol): string {
  const lf = text.replace(/\r\n/g, '\n');
  return eol === '\n' ? lf : lf.replace(/\n/g, '\r\n');
}

export async function readTextFile(abs: string, maxBytes = MAX_TEXT_FILE_BYTES): Promise<TextFile> {
  let stat;
  try {
    stat = await fs.stat(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') {
      throw new TextFileError('not_found', 'File not found.');
    }
    throw err;
  }
  if (stat.isDirectory()) throw new TextFileError('is_directory', 'The path is a directory, not a file.');
  if (stat.size > maxBytes) {
    throw new TextFileError(
      'too_large',
      `The file is too large (${formatBytes(stat.size)}; limit ${formatBytes(maxBytes)}).`,
    );
  }
  const buf = await fs.readFile(abs);
  const { text, encoding } = decodeText(buf);
  return { text, encoding, eol: detectEol(text), size: stat.size };
}

/** Reads a text file or returns null when it does not exist. */
export async function readTextFileIfExists(abs: string, maxBytes = MAX_TEXT_FILE_BYTES): Promise<TextFile | null> {
  try {
    return await readTextFile(abs, maxBytes);
  } catch (err) {
    if (err instanceof TextFileError && err.code === 'not_found') return null;
    throw err;
  }
}

export interface WriteTextOptions {
  encoding?: TextEncodingKind;
  /** When given, all line endings are converted to it. */
  eol?: Eol;
}

/**
 * Writes text (creating parent folders). Writes to a temp file and renames it
 * over the target; falls back to a direct write when the rename is refused
 * (file locked by another program, symlinked target...).
 */
export async function writeTextFile(abs: string, text: string, options: WriteTextOptions = {}): Promise<void> {
  const content = options.eol ? convertEol(text, options.eol) : text;
  const data = encodeText(content, options.encoding ?? 'utf8');
  await fs.mkdir(path.dirname(abs), { recursive: true });

  let isLink = false;
  try {
    isLink = (await fs.lstat(abs)).isSymbolicLink();
  } catch {
    /* does not exist */
  }
  if (isLink) {
    await fs.writeFile(abs, data);
    return;
  }

  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.aia-${randomBytes(4).toString('hex')}.tmp`);
  try {
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, abs);
  } catch {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    await fs.writeFile(abs, data);
  }
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
