/**
 * .gitignore-aware filtering and directory walking shared by list_dir, glob and grep.
 *
 * All .gitignore files from the project root down to an entry's folder are applied
 * (deeper files win). Folders in DEFAULT_IGNORED_DIRS are always skipped below the
 * folder the tool was pointed at. When the tool is pointed explicitly at an ignored
 * folder (e.g. `dist`), .gitignore rules are not applied inside it.
 */
import { promises as fs, type Dirent } from 'node:fs';
import path from 'node:path';
import ignore, { type Ignore } from 'ignore';
import { DEFAULT_IGNORED_DIRS } from './common';

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function isBelow(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export class IgnoreMatcher {
  private readonly cache = new Map<string, Promise<Ignore | null>>();
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  private rulesFor(dir: string): Promise<Ignore | null> {
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    let p = this.cache.get(key);
    if (!p) {
      p = fs
        .readFile(path.join(dir, '.gitignore'), 'utf8')
        .then((text) => ignore({ ignorecase: process.platform === 'win32' }).add(text))
        .catch(() => null);
      this.cache.set(key, p);
    }
    return p;
  }

  /** Whether .gitignore files (root down to the entry's folder) ignore `abs`. */
  async gitIgnored(abs: string, isDir: boolean): Promise<boolean> {
    if (!isBelow(this.root, abs)) return false;
    const rel = path.relative(this.root, abs).split(path.sep);
    let ignored = false;
    for (let i = 0; i < rel.length; i++) {
      const rules = await this.rulesFor(path.join(this.root, ...rel.slice(0, i)));
      if (!rules) continue;
      // `test` also checks the parent folders of the path within the same file.
      const r = rules.test(rel.slice(i).join('/') + (isDir ? '/' : ''));
      if (r.ignored) ignored = true;
      else if (r.unignored) ignored = false;
    }
    return ignored;
  }

  /** Whether `start` (the folder a tool was pointed at) is itself ignored by git. */
  async startIsIgnored(start: string): Promise<boolean> {
    if (!isBelow(this.root, start)) return false;
    const parts = path.relative(this.root, start).split(path.sep);
    if (parts.some((s) => DEFAULT_IGNORED_DIRS.has(s))) return true;
    return this.gitIgnored(start, true);
  }

  /**
   * Full check for an arbitrary path below `start` (used for glob results).
   * `useGitignore` should be `!(await startIsIgnored(start))`.
   */
  async isIgnoredBelow(start: string, abs: string, isDir: boolean, useGitignore: boolean): Promise<boolean> {
    const rel = path.relative(start, abs);
    const segments = rel.split(path.sep);
    const dirSegments = isDir ? segments : segments.slice(0, -1);
    if (dirSegments.some((s) => DEFAULT_IGNORED_DIRS.has(s))) return true;
    return useGitignore ? this.gitIgnored(abs, isDir) : false;
  }
}

export interface WalkEntry {
  abs: string;
  /** Relative to the project root, forward slashes. */
  rel: string;
  isDir: boolean;
  depth: number;
}

export interface WalkOptions {
  root: string;
  start: string;
  matcher: IgnoreMatcher;
  /** 1 = direct children only. */
  maxDepth?: number;
  signal?: AbortSignal;
}

async function readDirSorted(dir: string): Promise<Dirent[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  } catch {
    return [];
  }
}

/**
 * Depth-first walk below `start` (not included), directories first, skipping ignored
 * entries and symlinks/junctions (they could lead outside the project or loop).
 */
export async function* walk(options: WalkOptions): AsyncGenerator<WalkEntry> {
  const maxDepth = options.maxDepth ?? Infinity;
  const useGitignore = !(await options.matcher.startIsIgnored(options.start));
  async function* visit(dir: string, depth: number): AsyncGenerator<WalkEntry> {
    if (options.signal?.aborted) return;
    for (const d of await readDirSorted(dir)) {
      if (options.signal?.aborted) return;
      if (d.isSymbolicLink()) continue;
      const isDir = d.isDirectory();
      if (!isDir && !d.isFile()) continue;
      if (isDir && DEFAULT_IGNORED_DIRS.has(d.name)) continue;
      const abs = path.join(dir, d.name);
      if (useGitignore && (await options.matcher.gitIgnored(abs, isDir))) continue;
      yield { abs, rel: toPosix(path.relative(options.root, abs)), isDir, depth };
      if (isDir && depth < maxDepth) yield* visit(abs, depth + 1);
    }
  }
  yield* visit(options.start, 1);
}
