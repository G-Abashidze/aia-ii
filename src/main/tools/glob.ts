import { promises as fs } from 'node:fs';
import path from 'node:path';
import { glob } from 'tinyglobby';
import { z } from 'zod';
import type { Tool } from '../contracts';
import { DEFAULT_IGNORED_DIRS, errorMessage, errorOutcome } from './common';
import { IgnoreMatcher } from './ignoreRules';
import { isInside, resolveWorkspacePath, toRel } from './pathSafety';

const MAX_RESULTS = 200;

const schema = z.object({
  pattern: z.string().describe('Glob pattern, e.g. "**/*.ts", "src/**/*.{ts,tsx}", "*.json". Use forward slashes.'),
  path: z.string().optional().describe('Folder to search in, relative to the project root. Default: the project root.'),
});

type Input = z.infer<typeof schema>;

/** Normalizes a model-supplied pattern relative to the search folder. */
export function normalizePattern(pattern: string, searchDir: string): string {
  let p = pattern.trim().replace(/\\/g, '/');
  // Absolute pattern inside the search folder -> make it relative.
  const base = searchDir.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
  const same = process.platform === 'win32' ? p.toLowerCase().startsWith(base.toLowerCase()) : p.startsWith(base);
  if (same) p = p.slice(base.length);
  p = p.replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  return p || '**/*';
}

export const globTool: Tool<Input> = {
  name: 'glob',
  description:
    'Find files by name pattern (glob). Returns matching file paths relative to the project root, most recently modified first. ' +
    `Skips node_modules, .git and .gitignore'd files. At most ${MAX_RESULTS} results. Use grep to search file contents.`,
  schema,
  readOnly: true,
  async execute(input, ctx) {
    let resolved;
    try {
      resolved = await resolveWorkspacePath(ctx.workspaceRoot, input.path);
    } catch (err) {
      return errorOutcome(errorMessage(err));
    }
    try {
      if (!(await fs.stat(resolved.abs)).isDirectory()) return errorOutcome(`${resolved.rel} is not a folder.`);
    } catch {
      return errorOutcome(`Folder not found: ${resolved.rel}`);
    }

    const pattern = normalizePattern(input.pattern, resolved.abs);
    if (/^[a-zA-Z]:/.test(pattern)) {
      return errorOutcome(`The pattern must be relative to the project (got "${input.pattern}"), e.g. "src/**/*.ts".`);
    }
    if (pattern.split('/').includes('..')) return errorOutcome('Patterns must not contain "..". Use the path argument to choose the folder.');

    // Default folders are ignored unless the pattern names them explicitly.
    const ignored = [...DEFAULT_IGNORED_DIRS].filter((d) => !pattern.includes(d)).map((d) => `**/${d}/**`);

    let found: string[];
    try {
      found = await glob(pattern, {
        cwd: resolved.abs,
        absolute: true,
        dot: true,
        onlyFiles: true,
        followSymbolicLinks: false,
        caseSensitiveMatch: process.platform !== 'win32',
        expandDirectories: false,
        ignore: ignored,
        signal: ctx.signal,
      });
    } catch (err) {
      return errorOutcome(`Invalid glob pattern "${input.pattern}": ${errorMessage(err)}`);
    }

    const matcher = new IgnoreMatcher(ctx.workspaceRoot);
    const useGitignore = !(await matcher.startIsIgnored(resolved.abs));
    const withTimes: { rel: string; mtime: number }[] = [];
    for (const file of found) {
      const abs = path.resolve(file);
      if (!isInside(ctx.workspaceRoot, abs)) continue;
      if (useGitignore && (await matcher.gitIgnored(abs, false))) continue;
      let mtime = 0;
      try {
        mtime = (await fs.stat(abs)).mtimeMs;
      } catch {
        continue;
      }
      withTimes.push({ rel: toRel(ctx.workspaceRoot, abs), mtime });
    }
    withTimes.sort((a, b) => b.mtime - a.mtime || a.rel.localeCompare(b.rel));

    const truncated = withTimes.length > MAX_RESULTS;
    const shown = withTimes.slice(0, MAX_RESULTS);
    const where = resolved.rel === '.' ? '' : ` in ${resolved.rel}`;
    const content = shown.length
      ? shown.map((f) => f.rel).join('\n') +
        (truncated ? `\n\n(Showing ${MAX_RESULTS} of ${withTimes.length} matches. Use a more specific pattern or path.)` : '')
      : `No files matched "${pattern}"${where}.`;

    return {
      content,
      display: { kind: 'search', pattern: input.pattern, matches: withTimes.length, files: withTimes.length, truncated },
    };
  },
};
