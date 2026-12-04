import { promises as fs } from 'node:fs';
import { z } from 'zod';
import type { Tool } from '../contracts';
import { errorMessage, errorOutcome } from './common';
import { IgnoreMatcher, walk } from './ignoreRules';
import { resolveWorkspacePath } from './pathSafety';

const MAX_ENTRIES = 500;
const DEFAULT_DEPTH = 2;
const MAX_DEPTH = 10;

const schema = z.object({
  path: z
    .string()
    .optional()
    .describe('Folder to list, relative to the project root. Omit (or ".") for the project root.'),
  depth: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_DEPTH)
    .optional()
    .describe(`How many folder levels to show (default ${DEFAULT_DEPTH}, 1 = direct children only).`),
});

type Input = z.infer<typeof schema>;

export const listDirTool: Tool<Input> = {
  name: 'list_dir',
  description:
    'List files and folders as an indented tree (folders end with "/"). Skips node_modules, .git and files ignored by .gitignore. ' +
    `Paths are relative to the project root (Windows). Output is capped at ${MAX_ENTRIES} entries; list a subfolder or lower the depth for big trees.`,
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
      const stat = await fs.stat(resolved.abs);
      if (!stat.isDirectory()) return errorOutcome(`${resolved.rel} is a file, not a folder. Use read_file to read it.`);
    } catch {
      return errorOutcome(`Folder not found: ${resolved.rel}`);
    }

    const depth = input.depth ?? DEFAULT_DEPTH;
    const matcher = new IgnoreMatcher(ctx.workspaceRoot);
    const lines: string[] = [resolved.rel === '.' ? './' : `${resolved.rel}/`];
    let entries = 0;
    let truncated = false;
    let files = 0;
    let dirs = 0;

    for await (const entry of walk({ root: ctx.workspaceRoot, start: resolved.abs, matcher, maxDepth: depth, signal: ctx.signal })) {
      if (entries >= MAX_ENTRIES) {
        truncated = true;
        break;
      }
      const name = entry.rel.slice(entry.rel.lastIndexOf('/') + 1);
      lines.push(`${'  '.repeat(entry.depth)}${name}${entry.isDir ? '/' : ''}`);
      entries++;
      if (entry.isDir) dirs++;
      else files++;
    }

    if (entries === 0) lines.push('  (empty)');
    let footer = `\n(${dirs} folder${dirs === 1 ? '' : 's'}, ${files} file${files === 1 ? '' : 's'}`;
    footer += truncated ? `; truncated at ${MAX_ENTRIES} entries - list a subfolder or use a smaller depth)` : ')';

    return {
      content: lines.join('\n') + footer,
      display: { kind: 'list', path: resolved.rel, entries, truncated },
    };
  },
};
