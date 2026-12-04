import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { globTool } from './glob';
import { grepTool } from './grep';
import { listDirTool } from './listDir';
import { fakeContext, makeTempDir, removeDir, type FakeContext } from './testUtils';

let root: string;
let ctx: FakeContext;

function put(rel: string, content: string | Buffer, mtimeSec?: number) {
  const abs = path.join(root, ...rel.split('/'));
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  if (mtimeSec !== undefined) utimesSync(abs, mtimeSec, mtimeSec);
}

beforeAll(() => {
  root = makeTempDir();
  ctx = fakeContext(root);
  put('.gitignore', 'dist/\n*.log\n!keep.log\n');
  put('src/app.ts', 'export function load() {\n  return 1;\n}\n// TODO: refactor\n', 1_700_000_100);
  put('src/util.ts', 'export const x = 1; // todo lower\n', 1_700_000_200);
  put('src/view.tsx', 'const label = "გამარჯობა";\n', 1_700_000_000);
  put('src/nested/.gitignore', 'generated.ts\n');
  put('src/nested/generated.ts', 'TODO generated\n');
  put('src/nested/real.ts', 'TODO real\n');
  put('dist/bundle.js', 'TODO bundled\n');
  put('debug.log', 'TODO log\n');
  put('keep.log', 'TODO keep\n');
  put('node_modules/lib/index.js', 'TODO module\n');
  put('.git/HEAD', 'ref: refs/heads/main\n');
  put('image.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0x54, 0x4f, 0x44, 0x4f]));
  put('README.md', '# Readme\nSee TODO list.\n');
});
afterAll(() => removeDir(root));

describe('list_dir', () => {
  it('lists a tree, skipping ignored folders and files', async () => {
    const r = await listDirTool.execute({}, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain('  src/');
    expect(r.content).toContain('    app.ts');
    expect(r.content).toContain('  keep.log');
    expect(r.content).not.toContain('node_modules');
    expect(r.content).not.toContain('.git/');
    expect(r.content).not.toContain('dist');
    expect(r.content).not.toContain('debug.log');
    expect(r.content).not.toContain('generated.ts');
    expect(r.display).toMatchObject({ kind: 'list', path: '.', truncated: false });
  });

  it('respects depth and explicit paths into ignored folders', async () => {
    const shallow = await listDirTool.execute({ depth: 1 }, ctx);
    expect(shallow.content).not.toContain('app.ts');
    const dist = await listDirTool.execute({ path: 'dist' }, ctx);
    expect(dist.content).toContain('bundle.js');
    const nm = await listDirTool.execute({ path: 'node_modules' }, ctx);
    expect(nm.content).toContain('lib/');
  });

  it('errors for files and missing folders', async () => {
    expect((await listDirTool.execute({ path: 'src/app.ts' }, ctx)).isError).toBe(true);
    expect((await listDirTool.execute({ path: 'nope' }, ctx)).isError).toBe(true);
    expect((await listDirTool.execute({ path: '..' }, ctx)).content).toMatch(/outside the project/);
  });
});

describe('glob', () => {
  it('finds files sorted by modification time, newest first', async () => {
    const r = await globTool.execute({ pattern: 'src/*.ts' }, ctx);
    expect(r.content.split('\n')).toEqual(['src/util.ts', 'src/app.ts']);
  });

  it('applies .gitignore (nested too) and default ignores', async () => {
    const r = await globTool.execute({ pattern: '**/*' }, ctx);
    const files = r.content.split('\n');
    expect(files).toContain('src/nested/real.ts');
    expect(files).toContain('keep.log');
    expect(files).toContain('.gitignore');
    expect(files).not.toContain('src/nested/generated.ts');
    expect(files).not.toContain('dist/bundle.js');
    expect(files).not.toContain('debug.log');
    expect(files.some((f) => f.startsWith('node_modules') || f.startsWith('.git/'))).toBe(false);
  });

  it('accepts backslashes, a path argument and explicitly named ignored folders', async () => {
    expect((await globTool.execute({ pattern: 'src\\**\\*.tsx' }, ctx)).content).toBe('src/view.tsx');
    expect((await globTool.execute({ pattern: '*.ts', path: 'src/nested' }, ctx)).content).toBe('src/nested/real.ts');
    expect((await globTool.execute({ pattern: 'node_modules/**/*.js' }, ctx)).content).toBe('node_modules/lib/index.js');
    expect((await globTool.execute({ pattern: '**/*.js', path: 'dist' }, ctx)).content).toBe('dist/bundle.js');
  });

  it('reports no matches and rejects escaping patterns', async () => {
    expect((await globTool.execute({ pattern: '**/*.rs' }, ctx)).content).toMatch(/No files matched/);
    expect((await globTool.execute({ pattern: '../**/*' }, ctx)).isError).toBe(true);
  });
});

describe('grep', () => {
  it('searches text files, honoring ignore rules', async () => {
    const r = await grepTool.execute({ pattern: 'TODO' }, ctx);
    const lines = r.content.split('\n');
    expect(lines).toContain('src/app.ts:4: // TODO: refactor');
    expect(lines).toContain('src/nested/real.ts:1: TODO real');
    expect(lines).toContain('keep.log:1: TODO keep');
    expect(lines).toContain('README.md:2: See TODO list.');
    expect(r.content).not.toMatch(/generated|bundled|module|TODO log|image\.png/);
    expect(r.display).toMatchObject({ kind: 'search', pattern: 'TODO', matches: 4, files: 4, truncated: false });
  });

  it('supports ignore_case, glob filter and a single file path', async () => {
    const r = await grepTool.execute({ pattern: 'todo', ignore_case: true, glob: '*.ts' }, ctx);
    expect(r.content).toContain('src/util.ts:1:');
    expect(r.content).not.toContain('README.md');
    const single = await grepTool.execute({ pattern: 'return', path: 'src/app.ts' }, ctx);
    expect(single.content.split('\n')[0]).toBe('src/app.ts:2:   return 1;');
  });

  it('finds Georgian text and prints context lines', async () => {
    expect((await grepTool.execute({ pattern: 'გამარჯობა' }, ctx)).content).toContain('src/view.tsx:1:');
    const r = await grepTool.execute({ pattern: 'return', path: 'src', context: 1 }, ctx);
    expect(r.content.split('\n').slice(0, 3)).toEqual([
      'src/app.ts-1- export function load() {',
      'src/app.ts:2:   return 1;',
      'src/app.ts-3- }',
    ]);
  });

  it('caps results', async () => {
    const r = await grepTool.execute({ pattern: 'TODO', max_results: 2 }, ctx);
    expect(r.display).toMatchObject({ matches: 2, truncated: true });
    expect(r.content).toMatch(/truncated/);
  });

  it('reports invalid regexes and no matches', async () => {
    expect((await grepTool.execute({ pattern: 'foo(' }, ctx)).content).toMatch(/Invalid regular expression/);
    expect((await grepTool.execute({ pattern: 'zzz_not_here' }, ctx)).content).toMatch(/No matches/);
  });
});
