import { describe, expect, it } from 'vitest';
import { buildFileDiff } from './diff';

const lines = (n: number, f: (i: number) => string = (i) => `line ${i}`) =>
  Array.from({ length: n }, (_, i) => f(i + 1)).join('\n') + '\n';

describe('buildFileDiff', () => {
  it('numbers lines on both sides', () => {
    const before = lines(10);
    const after = before.replace('line 5\n', 'line five\nline 5.5\n');
    const d = buildFileDiff('src/a.txt', before, after);
    expect(d).toMatchObject({ path: 'src/a.txt', isNew: false, additions: 2, deletions: 1, truncated: false });
    expect(d.hunks).toHaveLength(1);
    const h = d.hunks[0]!;
    expect(h).toMatchObject({ oldStart: 2, oldLines: 7, newStart: 2, newLines: 8 });
    expect(h.lines[0]).toEqual({ type: 'context', text: 'line 2', oldLine: 2, newLine: 2 });
    expect(h.lines.find((l) => l.type === 'del')).toEqual({ type: 'del', text: 'line 5', oldLine: 5 });
    expect(h.lines.filter((l) => l.type === 'add')).toEqual([
      { type: 'add', text: 'line five', newLine: 5 },
      { type: 'add', text: 'line 5.5', newLine: 6 },
    ]);
    expect(h.lines.at(-1)).toEqual({ type: 'context', text: 'line 8', oldLine: 8, newLine: 9 });
  });

  it('describes new files', () => {
    const d = buildFileDiff('new.txt', null, 'a\nb\n');
    expect(d.isNew).toBe(true);
    expect(d.additions).toBe(2);
    expect(d.deletions).toBe(0);
    expect(d.hunks[0]!.lines).toEqual([
      { type: 'add', text: 'a', newLine: 1 },
      { type: 'add', text: 'b', newLine: 2 },
    ]);
  });

  it('ignores line-ending-only differences and identical content', () => {
    expect(buildFileDiff('x', 'a\r\nb\r\n', 'a\nb\n').hunks).toEqual([]);
    const d = buildFileDiff('x', 'a\r\nb\r\n', 'a\r\nc\r\n');
    expect(d.additions).toBe(1);
    expect(d.deletions).toBe(1);
    expect(d.hunks[0]!.lines.some((l) => l.text.includes('\r'))).toBe(false);
  });

  it('produces separate hunks for distant changes', () => {
    const before = lines(40);
    const after = before.replace('line 3\n', 'LINE 3\n').replace('line 35\n', 'LINE 35\n');
    const d = buildFileDiff('x', before, after);
    expect(d.hunks).toHaveLength(2);
    expect(d.hunks[1]!.lines.find((l) => l.type === 'add')).toMatchObject({ text: 'LINE 35', newLine: 35 });
  });

  it('caps the rendered lines but keeps exact counts', () => {
    const d = buildFileDiff('big', null, lines(5000), { maxLines: 100 });
    expect(d.additions).toBe(5000);
    expect(d.truncated).toBe(true);
    expect(d.hunks.reduce((n, h) => n + h.lines.length, 0)).toBe(100);
  });

  it('handles a missing trailing newline', () => {
    const d = buildFileDiff('x', 'a\nb', 'a\nb\nc');
    expect(d.additions).toBe(2);
    expect(d.deletions).toBe(1);
    expect(d.hunks[0]!.lines.every((l) => !l.text.startsWith('\\'))).toBe(true);
  });
});
