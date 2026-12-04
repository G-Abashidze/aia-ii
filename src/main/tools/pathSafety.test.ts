import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isInside, PathSafetyError, resolveWorkspacePath } from './pathSafety';
import { makeTempDir, removeDir } from './testUtils';

const isWindows = process.platform === 'win32';

describe('resolveWorkspacePath', () => {
  let base: string;
  let root: string;
  let outside: string;

  beforeAll(() => {
    base = makeTempDir();
    root = path.join(base, 'project');
    outside = path.join(base, 'secret');
    mkdirSync(path.join(root, 'src'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(root, 'src', 'a.ts'), 'a');
    writeFileSync(path.join(outside, 'key.txt'), 'secret');
    // Junctions need no admin rights on Windows.
    symlinkSync(outside, path.join(root, 'escape'), 'junction');
    symlinkSync(path.join(root, 'src'), path.join(root, 'inner-link'), 'junction');
  });
  afterAll(() => removeDir(base));

  it('resolves relative paths with either separator', async () => {
    expect((await resolveWorkspacePath(root, 'src/a.ts')).rel).toBe('src/a.ts');
    expect((await resolveWorkspacePath(root, 'src\\a.ts')).rel).toBe('src/a.ts');
    expect((await resolveWorkspacePath(root, './src/../src/a.ts')).abs).toBe(path.join(root, 'src', 'a.ts'));
  });

  it('maps empty and "." to the root', async () => {
    for (const p of [undefined, '', '.', './']) {
      const r = await resolveWorkspacePath(root, p);
      expect(r.abs).toBe(root);
      expect(r.rel).toBe('.');
    }
  });

  it('accepts absolute paths inside the root and strips quotes', async () => {
    const abs = path.join(root, 'src', 'a.ts');
    expect((await resolveWorkspacePath(root, abs)).rel).toBe('src/a.ts');
    expect((await resolveWorkspacePath(root, `"${abs}"`)).rel).toBe('src/a.ts');
  });

  it('allows paths that do not exist yet', async () => {
    expect((await resolveWorkspacePath(root, 'new/dir/file.txt')).rel).toBe('new/dir/file.txt');
  });

  it('rejects traversal outside the root', async () => {
    await expect(resolveWorkspacePath(root, '../secret/key.txt')).rejects.toThrow(PathSafetyError);
    await expect(resolveWorkspacePath(root, 'src/../../secret')).rejects.toThrow(/outside the project/);
    await expect(resolveWorkspacePath(root, path.join(outside, 'key.txt'))).rejects.toThrow(/outside the project/);
    await expect(resolveWorkspacePath(root, '~/x')).rejects.toThrow(PathSafetyError);
  });

  it('rejects a prefix-sibling folder ("project-evil")', async () => {
    await expect(resolveWorkspacePath(root, `${root}-evil/x.txt`)).rejects.toThrow(/outside the project/);
  });

  it('rejects junction escapes, including not-yet-existing files behind them', async () => {
    await expect(resolveWorkspacePath(root, 'escape/key.txt')).rejects.toThrow(/outside the project/);
    await expect(resolveWorkspacePath(root, 'escape')).rejects.toThrow(/outside the project/);
    await expect(resolveWorkspacePath(root, 'escape/new/file.txt')).rejects.toThrow(/outside the project/);
  });

  it('allows links that stay inside the project', async () => {
    expect((await resolveWorkspacePath(root, 'inner-link/a.ts')).rel).toBe('inner-link/a.ts');
  });

  it.runIf(isWindows)('is case-insensitive and understands Windows path forms', async () => {
    const upper = path.join(root.toUpperCase(), 'SRC', 'A.TS');
    expect((await resolveWorkspacePath(root, upper)).abs.toLowerCase()).toBe(path.join(root, 'src', 'a.ts').toLowerCase());
    // A leading slash means "from the project root".
    expect((await resolveWorkspacePath(root, '/src/a.ts')).rel).toBe('src/a.ts');
    expect((await resolveWorkspacePath(root, '\\src\\a.ts')).rel).toBe('src/a.ts');
    // Git-Bash drive form.
    const msys = `/${root[0]!.toLowerCase()}${root.slice(2).replace(/\\/g, '/')}/src/a.ts`;
    expect((await resolveWorkspacePath(root, msys)).rel).toBe('src/a.ts');
    // Alternate data streams and other drives.
    await expect(resolveWorkspacePath(root, 'src/a.ts:hidden')).rejects.toThrow(PathSafetyError);
    await expect(resolveWorkspacePath(root, 'Z:\\elsewhere\\file.txt')).rejects.toThrow(/outside the project/);
    await expect(resolveWorkspacePath(root, '\\\\server\\share\\file.txt')).rejects.toThrow(/outside the project/);
  });

  it('isInside compares whole path segments', () => {
    expect(isInside('C:\\a\\b', 'C:\\a\\b\\c')).toBe(true);
    expect(isInside('C:\\a\\b', 'C:\\a\\bc')).toBe(false);
    expect(isInside('C:\\a\\b', 'C:\\a\\b')).toBe(true);
  });
});
