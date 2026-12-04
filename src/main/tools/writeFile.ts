import { z } from 'zod';
import type { Tool } from '../contracts';
import { buildFileDiff, diffStat } from './diff';
import { deniedOutcome, errorMessage, errorOutcome, isAllowed } from './common';
import { resolveWorkspacePath } from './pathSafety';
import { convertEol, readTextFileIfExists, TextFileError, writeTextFile, type TextFile } from './textFiles';

const schema = z.object({
  path: z.string().describe('File path, relative to the project root. Parent folders are created as needed.'),
  content: z.string().describe('The complete new content of the file.'),
});

type Input = z.infer<typeof schema>;

export const writeFileTool: Tool<Input> = {
  name: 'write_file',
  description:
    'Create a new file or completely overwrite an existing one with the given content. ' +
    'Prefer edit_file for changing part of an existing file. Paths are relative to the project root (Windows). ' +
    "An existing file keeps its encoding and line endings. The user may need to approve the change.",
  schema,
  readOnly: false,
  async execute(input, ctx) {
    let resolved;
    try {
      resolved = await resolveWorkspacePath(ctx.workspaceRoot, input.path);
    } catch (err) {
      return errorOutcome(errorMessage(err));
    }
    if (resolved.rel === '.') return errorOutcome('A file path is required.');

    let existing: TextFile | null;
    try {
      existing = await readTextFileIfExists(resolved.abs);
    } catch (err) {
      if (err instanceof TextFileError && err.code === 'is_directory') {
        return errorOutcome(`${resolved.rel} is a directory.`);
      }
      if (err instanceof TextFileError && err.code === 'binary') {
        return errorOutcome(`${resolved.rel} is a binary file; write_file only overwrites text files.`);
      }
      return errorOutcome(`Cannot read ${resolved.rel}: ${errorMessage(err)}`);
    }

    // Keep the existing file's line endings when the model sent the other style.
    const newText = existing ? convertEol(input.content, existing.eol) : input.content;
    if (existing && existing.text === newText) {
      return { content: `${resolved.rel} already has exactly this content; nothing was changed.` };
    }

    const diff = buildFileDiff(resolved.rel, existing ? existing.text : null, newText);
    const decision = await ctx.requestApproval({ kind: 'file_change', diff });
    if (!isAllowed(decision)) return deniedOutcome(decision);
    if (ctx.signal.aborted) return errorOutcome('Cancelled before the file was written.');

    try {
      await writeTextFile(resolved.abs, newText, { encoding: existing?.encoding ?? 'utf8' });
    } catch (err) {
      return errorOutcome(`Failed to write ${resolved.rel}: ${errorMessage(err)}`);
    }

    const lineCount = newText === '' ? 0 : newText.replace(/\r?\n$/, '').split('\n').length;
    const content = existing
      ? `Updated ${resolved.rel} (${diffStat(diff)}, now ${lineCount} lines).`
      : `Created ${resolved.rel} (${lineCount} lines).`;
    return { content, display: { kind: 'file_change', diff } };
  },
};

