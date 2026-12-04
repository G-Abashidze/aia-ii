import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { convertEol, decodeText, detectEol, looksBinary, readTextFile, TextFileError, writeTextFile } from './textFiles';
import { makeTempDir, removeDir } from './testUtils';

describe('textFiles', () => {
  let dir: string;
  beforeAll(() => {
    dir = makeTempDir();
  });
  afterAll(() => removeDir(dir));

  it('detects line endings', () => {
    expect(detectEol('a\r\nb\r\nc')).toBe('\r\n');
    expect(detectEol('a\nb\n')).toBe('\n');
    expect(detectEol('single line')).toBe('\n');
    expect(convertEol('a\nb\r\nc', '\r\n')).toBe('a\r\nb\r\nc');
    expect(convertEol('a\r\nb\n', '\n')).toBe('a\nb\n');
  });

  it('detects binary content', () => {
    expect(looksBinary(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))).toBe(true);
    expect(looksBinary(Buffer.from('plain text\r\n\tგამარჯობა', 'utf8'))).toBe(false);
    expect(() => decodeText(Buffer.from([1, 2, 3, 0, 5]))).toThrow(TextFileError);
  });

  it('round-trips UTF-8 with BOM and keeps the BOM', async () => {
    const f = path.join(dir, 'bom.txt');
    writeFileSync(f, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('გამარჯობა\r\nworld\r\n')]));
    const file = await readTextFile(f);
    expect(file.encoding).toBe('utf8bom');
    expect(file.eol).toBe('\r\n');
    expect(file.text.startsWith('გამარჯობა')).toBe(true);
    await writeTextFile(f, file.text.replace('world', 'მსოფლიო'), { encoding: file.encoding });
    const raw = readFileSync(f);
    expect([...raw.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(raw.subarray(3).toString('utf8')).toBe('გამარჯობა\r\nმსოფლიო\r\n');
  });

  it('round-trips UTF-16 LE and BE', async () => {
    const le = path.join(dir, 'le.txt');
    writeFileSync(le, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello\r\nწ', 'utf16le')]));
    const file = await readTextFile(le);
    expect(file.encoding).toBe('utf16le');
    expect(file.text).toBe('hello\r\nწ');
    await writeTextFile(le, 'bye', { encoding: 'utf16le' });
    expect(readFileSync(le)).toEqual(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('bye', 'utf16le')]));

    const beBytes = Buffer.from('hi', 'utf16le');
    beBytes.swap16();
    const be = path.join(dir, 'be.txt');
    writeFileSync(be, Buffer.concat([Buffer.from([0xfe, 0xff]), beBytes]));
    const beFile = await readTextFile(be);
    expect(beFile).toMatchObject({ encoding: 'utf16be', text: 'hi' });
    await writeTextFile(be, beFile.text + '!', { encoding: 'utf16be' });
    expect([...readFileSync(be)]).toEqual([0xfe, 0xff, 0, 0x68, 0, 0x69, 0, 0x21]);
  });

  it('keeps legacy 8-bit bytes intact', async () => {
    const f = path.join(dir, 'latin.txt');
    const bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café\n" in Windows-1252
    writeFileSync(f, bytes);
    const file = await readTextFile(f);
    expect(file.encoding).toBe('latin1');
    await writeTextFile(f, file.text, { encoding: file.encoding });
    expect(readFileSync(f)).toEqual(bytes);
  });

  it('reports size limits, missing files and directories', async () => {
    const f = path.join(dir, 'big.txt');
    writeFileSync(f, 'x'.repeat(2000));
    await expect(readTextFile(f, 1000)).rejects.toMatchObject({ code: 'too_large' });
    await expect(readTextFile(path.join(dir, 'missing.txt'))).rejects.toMatchObject({ code: 'not_found' });
    await expect(readTextFile(dir)).rejects.toMatchObject({ code: 'is_directory' });
  });

  it('creates parent folders and can convert line endings on write', async () => {
    const f = path.join(dir, 'deep', 'er', 'x.txt');
    await writeTextFile(f, 'a\nb\n', { eol: '\r\n' });
    expect(readFileSync(f, 'utf8')).toBe('a\r\nb\r\n');
  });
});
