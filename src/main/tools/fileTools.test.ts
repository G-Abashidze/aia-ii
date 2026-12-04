import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FileChangeApproval } from '@shared/types';
import { editFileTool } from './editFile';
import { readFileTool } from './readFile';
import { todoWriteTool } from './todoWrite';
import { writeFileTool } from './writeFile';
import { fakeContext, makeTempDir, removeDir, type FakeContext } from './testUtils';

let root: string;
let ctx: FakeContext;
const file = (rel: string) => path.join(root, ...rel.split('/'));

beforeEach(() => {
  root = makeTempDir();
  ctx = fakeContext(root);
});
afterEach(() => removeDir(root));

describe('read_file', () => {
  it('returns numbered lines and display info', async () => {
    writeFileSync(file('a.txt'), 'one\r\ntwo\r\nthree\r\n');
    const r = await readFileTool.execute({ path: 'a.txt' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe('1\tone\n2\ttwo\n3\tthree');
    expect(r.display).toEqual({ kind: 'file_read', path: 'a.txt', startLine: 1, endLine: 3, totalLines: 3 });
  });

  it('supports offset/limit and tells how to continue', async () => {
    writeFileSync(file('b.txt'), Array.from({ length: 50 }, (_, i) => `L${i + 1}`).join('\n'));
    const r = await readFileTool.execute({ path: 'b.txt', offset: 10, limit: 5 }, ctx);
    expect(r.content.split('\n').slice(0, 5)).toEqual(['10\tL10', '11\tL11', '12\tL12', '13\tL13', '14\tL14']);
    expect(r.content).toContain('offset=15');
    expect(r.display).toMatchObject({ startLine: 10, endLine: 14, totalLines: 50 });
  });

  it('truncates very long lines', async () => {
    writeFileSync(file('long.txt'), 'x'.repeat(5000));
    const r = await readFileTool.execute({ path: 'long.txt' }, ctx);
    expect(r.content.length).toBeLessThan(2200);
    expect(r.content).toContain('line truncated');
  });

  it('gives clear errors', async () => {
    expect((await readFileTool.execute({ path: 'nope.txt' }, ctx)).content).toMatch(/not found/i);
    mkdirSync(file('dir'));
    expect((await readFileTool.execute({ path: 'dir' }, ctx)).content).toMatch(/list_dir/);
    writeFileSync(file('bin.dat'), Buffer.from([0, 1, 2, 3]));
    expect((await readFileTool.execute({ path: 'bin.dat' }, ctx)).content).toMatch(/binary/);
    const outside = await readFileTool.execute({ path: '../x.txt' }, ctx);
    expect(outside.isError).toBe(true);
    expect(outside.content).toMatch(/outside the project/);
  });

  it('reads empty files', async () => {
    writeFileSync(file('empty.txt'), '');
    const r = await readFileTool.execute({ path: 'empty.txt' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/empty/);
  });
});

describe('write_file', () => {
  it('creates files with parent folders after approval', async () => {
    const r = await writeFileTool.execute({ path: 'src/new/file.ts', content: 'export const a = 1;\n' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(readFileSync(file('src/new/file.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect(ctx.approvals).toHaveLength(1);
    const approval = ctx.approvals[0] as FileChangeApproval;
    expect(approval.kind).toBe('file_change');
    expect(approval.diff).toMatchObject({ path: 'src/new/file.ts', isNew: true, additions: 1 });
    expect(r.display).toMatchObject({ kind: 'file_change' });
  });

  it('leaves everything untouched when denied', async () => {
    writeFileSync(file('keep.txt'), 'original\n');
    ctx.decision = { type: 'deny', reason: 'not now' };
    const r = await writeFileTool.execute({ path: 'keep.txt', content: 'changed\n' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toContain('The user denied this action');
    expect(r.content).toContain('not now');
    expect(readFileSync(file('keep.txt'), 'utf8')).toBe('original\n');

    const r2 = await writeFileTool.execute({ path: 'brand/new.txt', content: 'x' }, ctx);
    expect(r2.isError).toBe(true);
    expect(existsSync(file('brand'))).toBe(false);
  });

  it('keeps the BOM and CRLF of an existing file', async () => {
    writeFileSync(file('w.txt'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a\r\nb\r\n')]));
    await writeFileTool.execute({ path: 'w.txt', content: 'a\nc\n' }, ctx);
    const raw = readFileSync(file('w.txt'));
    expect([...raw.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(raw.subarray(3).toString('utf8')).toBe('a\r\nc\r\n');
  });

  it('skips approval when nothing changes', async () => {
    writeFileSync(file('same.txt'), 'x\n');
    const r = await writeFileTool.execute({ path: 'same.txt', content: 'x\n' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(ctx.approvals).toHaveLength(0);
  });

  it('refuses paths outside the project without asking', async () => {
    const r = await writeFileTool.execute({ path: '../evil.txt', content: 'x' }, ctx);
    expect(r.isError).toBe(true);
    expect(ctx.approvals).toHaveLength(0);
    expect(existsSync(path.join(root, '..', 'evil.txt'))).toBe(false);
  });
});

describe('edit_file', () => {
  it('replaces a unique string and returns a numbered snippet', async () => {
    writeFileSync(file('e.ts'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
    const r = await editFileTool.execute({ path: 'e.ts', old_string: 'const b = 2;', new_string: 'const b = 20;' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(readFileSync(file('e.ts'), 'utf8')).toBe('const a = 1;\nconst b = 20;\nconst c = 3;\n');
    expect(r.content).toContain('2\tconst b = 20;');
    const approval = ctx.approvals[0] as FileChangeApproval;
    expect(approval.diff).toMatchObject({ additions: 1, deletions: 1, isNew: false });
  });

  it('edits CRLF files when the model sends LF, preserving CRLF', async () => {
    writeFileSync(file('crlf.txt'), 'alpha\r\nbeta\r\ngamma\r\n');
    const r = await editFileTool.execute({ path: 'crlf.txt', old_string: 'alpha\nbeta\n', new_string: 'alpha\nBETA\nbeta2\n' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(readFileSync(file('crlf.txt'), 'utf8')).toBe('alpha\r\nBETA\r\nbeta2\r\ngamma\r\n');
  });

  it('handles mixed line endings', async () => {
    writeFileSync(file('mixed.txt'), 'a\r\nb\nc\r\n');
    const r = await editFileTool.execute({ path: 'mixed.txt', old_string: 'a\nb\nc', new_string: 'a\nB\nc' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(readFileSync(file('mixed.txt'), 'utf8')).toBe('a\r\nB\r\nc\r\n');
  });

  it('reports multiple matches with line numbers and supports replace_all', async () => {
    writeFileSync(file('dup.txt'), 'x = 1\ny = 2\nx = 1\n');
    const r = await editFileTool.execute({ path: 'dup.txt', old_string: 'x = 1', new_string: 'x = 3' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/matches 2 times/);
    expect(r.content).toMatch(/lines 1, 3/);
    expect(readFileSync(file('dup.txt'), 'utf8')).toBe('x = 1\ny = 2\nx = 1\n');

    const r2 = await editFileTool.execute({ path: 'dup.txt', old_string: 'x = 1', new_string: 'x = 3', replace_all: true }, ctx);
    expect(r2.isError).toBeFalsy();
    expect(r2.content).toMatch(/2 occurrences/);
    expect(readFileSync(file('dup.txt'), 'utf8')).toBe('x = 3\ny = 2\nx = 3\n');
  });

  it('explains a failed match', async () => {
    writeFileSync(file('ws.py'), 'def f():\n    return 1\n');
    const r = await editFileTool.execute({ path: 'ws.py', old_string: 'def f():\n  return 1', new_string: 'x' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/not found/);
    expect(r.content).toMatch(/line 1/);
    expect(ctx.approvals).toHaveLength(0);
  });

  it('treats replacement text literally ($& and $1)', async () => {
    writeFileSync(file('d.txt'), 'price\n');
    await editFileTool.execute({ path: 'd.txt', old_string: 'price', new_string: 'cost $& $1 $$' }, ctx);
    expect(readFileSync(file('d.txt'), 'utf8')).toBe('cost $& $1 $$\n');
  });

  it('does not write when denied', async () => {
    writeFileSync(file('n.txt'), 'hello\n');
    ctx.decision = { type: 'deny' };
    const r = await editFileTool.execute({ path: 'n.txt', old_string: 'hello', new_string: 'bye' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toContain('The user denied this action');
    expect(readFileSync(file('n.txt'), 'utf8')).toBe('hello\n');
  });

  it('keeps UTF-8 BOM and Georgian text', async () => {
    writeFileSync(file('ka.txt'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('გამარჯობა მსოფლიო\r\n')]));
    await editFileTool.execute({ path: 'ka.txt', old_string: 'მსოფლიო', new_string: 'ქვეყანა' }, ctx);
    const raw = readFileSync(file('ka.txt'));
    expect([...raw.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(raw.subarray(3).toString('utf8')).toBe('გამარჯობა ქვეყანა\r\n');
  });

  it('creates a missing file when old_string is empty, errors otherwise', async () => {
    const r = await editFileTool.execute({ path: 'created.txt', old_string: '', new_string: 'hi\n' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(readFileSync(file('created.txt'), 'utf8')).toBe('hi\n');
    const r2 = await editFileTool.execute({ path: 'missing.txt', old_string: 'a', new_string: 'b' }, ctx);
    expect(r2.content).toMatch(/write_file/);
    const r3 = await editFileTool.execute({ path: 'created.txt', old_string: 'hi', new_string: 'hi' }, ctx);
    expect(r3.isError).toBe(true);
  });
});

describe('todo_write', () => {
  it('replaces the todo list and fills ids', async () => {
    const r = await todoWriteTool.execute(
      {
        todos: [
          { content: 'Read code', status: 'completed' },
          { id: 'x', content: 'Fix bug', status: 'in_progress' },
          { content: 'Test', status: 'pending' },
        ],
      },
      ctx,
    );
    expect(ctx.todos).toEqual([
      { id: '1', content: 'Read code', status: 'completed' },
      { id: 'x', content: 'Fix bug', status: 'in_progress' },
      { id: '3', content: 'Test', status: 'pending' },
    ]);
    expect(r.display).toEqual({ kind: 'todos', todos: ctx.todos });
    expect(r.content).toContain('[x] Read code');
  });
});
