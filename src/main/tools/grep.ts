import { promises as fs } from 'node:fs';
import path from 'node:path';
import picomatch from 'picomatch';
import { z } from 'zod';
import type { Tool } from '../contracts';
import { errorMessage, errorOutcome } from './common';
import { IgnoreMatcher, walk } from './ignoreRules';
import { resolveWorkspacePath, toRel } from './pathSafety';
import { decodeText, looksBinary } from './textFiles';

const DEFAULT_MAX_RESULTS = 100;
const MAX_RESULTS_LIMIT = 500;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LINE_CHARS = 300;
const MAX_OUTPUT_CHARS = 60_000;

const schema = z.object({
  pattern: z
    .string()
    .describe('JavaScript regular expression to search for, e.g. "function\\s+load" or "TODO". Escape special characters for literal text.'),
  path: z.string().optional().describe('File or folder to search, relative to the project root. Default: the project root.'),
  glob: z.string().optional().describe('Only search files matching this glob, e.g. "*.ts" or "src/**/*.{ts,tsx}".'),
  ignore_case: z.boolean().optional().describe('Case-insensitive search. Default false.'),
  context: z.coerce.number().int().min(0).max(10).optional().describe('Lines of context to show before and after each match. Default 0.'),
  max_results: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_RESULTS_LIMIT)
    .optional()
    .describe(`Maximum number of matching lines to return (default ${DEFAULT_MAX_RESULTS}).`),
});

type Input = z.infer<typeof schema>;

function compile(pattern: string, ignoreCase: boolean): RegExp {
  const flags = ignoreCase ? 'i' : '';
  try {
    return new RegExp(pattern, flags + 'u');
  } catch {
    return new RegExp(pattern, flags);
  }
}

function clip(line: string, re: RegExp): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  re.lastIndex = 0;
  const m = re.exec(line);
  const at = m ? m.index : 0;
  const start = Math.max(0, Math.min(at - 50, line.length - MAX_LINE_CHARS));
  return `${start > 0 ? '…' : ''}${line.slice(start, start + MAX_LINE_CHARS)}…`;
}

export const grepTool: Tool<Input> = {
  name: 'grep',
  description:
    'Search file contents with a regular expression (JavaScript syntax). Returns "path:line: text" for each matching line ' +
    '(context lines use "path-line- text"). Skips binary files, very large files, node_modules, .git and .gitignore\'d files. ' +
    'Paths are relative to the project root (Windows). Use glob to filter files, e.g. glob="*.ts".',
  schema,
  readOnly: true,
  async execute(input, ctx) {
    let re: RegExp;
    try {
      re = compile(input.pattern, input.ignore_case === true);
    } catch (err) {
      return errorOutcome(`Invalid regular expression: ${errorMessage(err)}. Escape special characters such as ( ) [ ] { } . * + ? \\ | for a literal search.`);
    }

    let resolved;
    try {
      resolved = await resolveWorkspacePath(ctx.workspaceRoot, input.path);
    } catch (err) {
      return errorOutcome(errorMessage(err));
    }
    let isDir: boolean;
    try {
      isDir = (await fs.stat(resolved.abs)).isDirectory();
    } catch {
      return errorOutcome(`Not found: ${resolved.rel}`);
    }

    const globText = input.glob?.trim().replace(/\\/g, '/');
    const globMatch = globText
      ? picomatch(globText, { dot: true, nocase: process.platform === 'win32', basename: !globText.includes('/') })
      : null;

    const maxResults = input.max_results ?? DEFAULT_MAX_RESULTS;
    const context = input.context ?? 0;
    const out: string[] = [];
    let outChars = 0;
    let matches = 0;
    let filesWithMatches = 0;
    let truncated = false;
    let skippedLarge = 0;

    const searchFile = async (abs: string): Promise<void> => {
      let buf: Buffer;
      try {
        const stat = await fs.stat(abs);
        if (stat.size > MAX_FILE_BYTES) {
          skippedLarge++;
          return;
        }
        buf = await fs.readFile(abs);
      } catch {
        return;
      }
      if (buf.length === 0) return;
      let text: string;
      try {
        const hasUtf16Bom = (buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff);
        if (!hasUtf16Bom && looksBinary(buf)) return;
        text = decodeText(buf).text;
      } catch {
        return;
      }
      const lines = text.split('\n');
      const rel = toRel(ctx.workspaceRoot, abs);
      let fileHad = false;
      let lastPrinted = -1;
      for (let i = 0; i < lines.length; i++) {
        let line = lines[i]!;
        if (line.endsWith('\r')) line = line.slice(0, -1);
        re.lastIndex = 0;
        if (!re.test(line)) continue;
        if (matches >= maxResults || outChars > MAX_OUTPUT_CHARS) {
          truncated = true;
          return;
        }
        if (!fileHad) {
          fileHad = true;
          filesWithMatches++;
        }
        matches++;
        if (context > 0) {
          const from = Math.max(0, i - context, lastPrinted + 1);
          if (lastPrinted !== -1 && from > lastPrinted + 1) out.push('--');
          else if (lastPrinted === -1 && out.length > 0) out.push('--');
          for (let j = from; j < i; j++) {
            const l = lines[j]!.replace(/\r$/, '');
            out.push(`${rel}-${j + 1}- ${clip(l, re)}`);
          }
        }
        const rendered = `${rel}:${i + 1}: ${clip(line, re)}`;
        out.push(rendered);
        outChars += rendered.length;
        lastPrinted = i;
        if (context > 0) {
          // Trailing context (lines that match are printed by the loop itself).
          let j = i + 1;
          for (; j < lines.length && j <= i + context; j++) {
            const l = lines[j]!.replace(/\r$/, '');
            re.lastIndex = 0;
            if (re.test(l)) break;
            out.push(`${rel}-${j + 1}- ${clip(l, re)}`);
            lastPrinted = j;
          }
        }
      }
    };

    if (!isDir) {
      await searchFile(resolved.abs);
    } else {
      const matcher = new IgnoreMatcher(ctx.workspaceRoot);
      for await (const entry of walk({ root: ctx.workspaceRoot, start: resolved.abs, matcher, signal: ctx.signal })) {
        if (entry.isDir) continue;
        if (globMatch && !globMatch(path.relative(resolved.abs, entry.abs).split(path.sep).join('/'))) continue;
        await searchFile(entry.abs);
        if (truncated) break;
      }
    }
    if (ctx.signal.aborted) return errorOutcome('Search cancelled.');

    const notes: string[] = [];
    if (truncated) notes.push(`Results truncated at ${matches} matching lines; narrow the search with path/glob or a more specific pattern.`);
    if (skippedLarge) notes.push(`${skippedLarge} file(s) larger than 2 MB were skipped.`);
    const content = matches
      ? `${out.join('\n')}\n\n(${matches} matching line${matches === 1 ? '' : 's'} in ${filesWithMatches} file${filesWithMatches === 1 ? '' : 's'}${notes.length ? '. ' + notes.join(' ') : ''})`
      : `No matches for /${input.pattern}/${input.ignore_case ? 'i' : ''}${resolved.rel === '.' ? '' : ` in ${resolved.rel}`}.${notes.length ? ' ' + notes.join(' ') : ''}`;

    return {
      content,
      display: { kind: 'search', pattern: input.pattern, matches, files: filesWithMatches, truncated },
    };
  },
};
