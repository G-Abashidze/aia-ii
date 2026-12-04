import { z } from 'zod';
import type { Tool } from '../contracts';
import { errorMessage, errorOutcome } from './common';
import { resolveWorkspacePath } from './pathSafety';
import { readTextFile, TextFileError } from './textFiles';

export const DEFAULT_READ_LINES = 2000;
const MAX_LINE_CHARS = 2000;
const MAX_OUTPUT_CHARS = 100_000;

const schema = z.object({
  path: z.string().describe('File path, relative to the project root (e.g. "src/index.ts").'),
  offset: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .describe('1-based line number to start reading from. Omit to start at the first line.'),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .describe(`Maximum number of lines to read (default ${DEFAULT_READ_LINES}).`),
});

type Input = z.infer<typeof schema>;

export const readFileTool: Tool<Input> = {
  name: 'read_file',
  description:
    'Read a text file from the project. Returns the content with line numbers ("  12\\tcode"); the numbers are not part of the file. ' +
    `Reads up to ${DEFAULT_READ_LINES} lines by default; use offset/limit for large files. ` +
    'Paths are relative to the project root (Windows: "/" or "\\" both work). Read a file before editing it.',
  schema,
  readOnly: true,
  async execute(input, ctx) {
    let resolved;
    try {
      resolved = await resolveWorkspacePath(ctx.workspaceRoot, input.path);
    } catch (err) {
      return errorOutcome(errorMessage(err));
    }

    let file;
    try {
      file = await readTextFile(resolved.abs);
    } catch (err) {
      if (err instanceof TextFileError) {
        if (err.code === 'not_found') return errorOutcome(`File not found: ${resolved.rel}`);
        if (err.code === 'is_directory') return errorOutcome(`${resolved.rel} is a directory. Use list_dir to see its contents.`);
        return errorOutcome(`Cannot read ${resolved.rel}: ${err.message}`);
      }
      return errorOutcome(`Cannot read ${resolved.rel}: ${errorMessage(err)}`);
    }

    const lines = file.text.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    const totalLines = lines.length;

    if (totalLines === 0) {
      return {
        content: `(${resolved.rel} is empty)`,
        display: { kind: 'file_read', path: resolved.rel, startLine: 0, endLine: 0, totalLines: 0 },
      };
    }

    const start = input.offset ?? 1;
    if (start > totalLines) {
      return errorOutcome(`offset ${start} is past the end of ${resolved.rel} (${totalLines} lines).`);
    }
    const limit = input.limit ?? DEFAULT_READ_LINES;
    const width = String(Math.min(totalLines, start + limit - 1)).length;

    const out: string[] = [];
    let chars = 0;
    let end = start - 1;
    let longLines = 0;
    for (let i = start - 1; i < totalLines && i < start - 1 + limit; i++) {
      let line = lines[i]!;
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.length > MAX_LINE_CHARS) {
        line = `${line.slice(0, MAX_LINE_CHARS)}… [line truncated, ${line.length} chars]`;
        longLines++;
      }
      const rendered = `${String(i + 1).padStart(width)}\t${line}`;
      if (chars + rendered.length > MAX_OUTPUT_CHARS && out.length > 0) break;
      out.push(rendered);
      chars += rendered.length + 1;
      end = i + 1;
    }

    const notes: string[] = [];
    if (end < totalLines) {
      notes.push(`Showing lines ${start}-${end} of ${totalLines}. Use offset=${end + 1} to read more.`);
    } else if (start > 1) {
      notes.push(`Showing lines ${start}-${end} of ${totalLines}.`);
    }
    if (longLines) notes.push(`${longLines} long line(s) were truncated.`);

    return {
      content: out.join('\n') + (notes.length ? `\n\n(${notes.join(' ')})` : ''),
      display: { kind: 'file_read', path: resolved.rel, startLine: start, endLine: end, totalLines },
    };
  },
};
