import { z } from 'zod';
import type { Tool, ToolOutcome } from '../contracts';
import { buildFileDiff, diffStat } from './diff';
import { deniedOutcome, errorMessage, errorOutcome, isAllowed } from './common';
import { resolveWorkspacePath } from './pathSafety';
import { convertEol, readTextFile, TextFileError, writeTextFile, type TextFile } from './textFiles';

const schema = z.object({
  path: z.string().describe('File path, relative to the project root.'),
  old_string: z
    .string()
    .describe('Exact text to replace, copied from the file (without line-number prefixes), including indentation.'),
  new_string: z.string().describe('Replacement text. Must differ from old_string.'),
  replace_all: z
    .boolean()
    .optional()
    .describe('Replace every occurrence. Default false: old_string must then occur exactly once.'),
});

type Input = z.infer<typeof schema>;

/** Positions of all non-overlapping occurrences. */
function findAll(haystack: string, needle: string): number[] {
  const out: number[] = [];
  if (!needle) return out;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) out.push(i);
  return out;
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) line++;
  return line;
}

function replaceAt(text: string, positions: number[], oldLen: number, replacement: string): string {
  let out = '';
  let last = 0;
  for (const p of positions) {
    out += text.slice(last, p) + replacement;
    last = p + oldLen;
  }
  return out + text.slice(last);
}

/** Hint for a failed match: where the first line of old_string appears with different whitespace. */
function notFoundHint(text: string, oldString: string): string {
  const firstLine = oldString.replace(/\r\n/g, '\n').split('\n').find((l) => l.trim() !== '')?.trim();
  if (!firstLine) return '';
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const hits: number[] = [];
  for (let i = 0; i < lines.length && hits.length < 5; i++) {
    if (lines[i]!.trim() === firstLine) hits.push(i + 1);
  }
  if (hits.length) {
    return ` The first line of old_string matches line ${hits.join(', ')} (ignoring indentation), but the full text differs - check whitespace, indentation and the following lines. Read the file again and copy the text exactly.`;
  }
  const loose = lines.findIndex((l) => l.includes(firstLine.slice(0, Math.min(40, firstLine.length))));
  if (loose !== -1) return ` Similar text appears near line ${loose + 1}. Read the file again and copy the text exactly.`;
  return ' Read the file again to get its current content.';
}

interface Plan {
  newText: string;
  count: number;
  firstLine: number;
  newStringLines: number;
}

function planEdit(file: TextFile, input: Input): Plan | ToolOutcome {
  const text = file.text;
  const replaceAll = input.replace_all === true;
  const newString = convertEol(input.new_string, file.eol);

  // 1. Exact match; 2. old_string converted to the file's line endings; 3. LF-normalized match.
  const candidates = [input.old_string, convertEol(input.old_string, file.eol)];
  for (const oldString of candidates) {
    const positions = findAll(text, oldString);
    if (positions.length === 0) continue;
    if (positions.length > 1 && !replaceAll) {
      const lines = positions.slice(0, 10).map((p) => lineOf(text, p));
      return errorOutcome(
        `old_string matches ${positions.length} times in the file (lines ${lines.join(', ')}${positions.length > 10 ? ', ...' : ''}). ` +
          'Include more surrounding lines to make it unique, or set replace_all=true to change every occurrence.',
      );
    }
    const used = replaceAll ? positions : positions.slice(0, 1);
    return {
      newText: replaceAt(text, used, oldString.length, newString),
      count: used.length,
      firstLine: lineOf(text, used[0]!),
      newStringLines: newString.split('\n').length,
    };
  }

  // Mixed line endings: compare with everything normalized to LF, write back in the file's style.
  const lfText = text.replace(/\r\n/g, '\n');
  const lfOld = input.old_string.replace(/\r\n/g, '\n');
  const lfNew = input.new_string.replace(/\r\n/g, '\n');
  const positions = findAll(lfText, lfOld);
  if (positions.length > 1 && !replaceAll) {
    return errorOutcome(
      `old_string matches ${positions.length} times in the file. Include more surrounding lines to make it unique, or set replace_all=true.`,
    );
  }
  if (positions.length > 0) {
    const used = replaceAll ? positions : positions.slice(0, 1);
    return {
      newText: convertEol(replaceAt(lfText, used, lfOld.length, lfNew), file.eol),
      count: used.length,
      firstLine: lineOf(lfText, used[0]!),
      newStringLines: lfNew.split('\n').length,
    };
  }

  return errorOutcome(`old_string was not found in the file.${notFoundHint(text, input.old_string)}`);
}

/** A few numbered lines around the edit, so the model sees the result without re-reading. */
function snippet(text: string, firstLine: number, spanLines: number): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const from = Math.max(1, firstLine - 3);
  const to = Math.min(lines.length, firstLine + spanLines - 1 + 3, from + 30);
  const width = String(to).length;
  const out: string[] = [];
  for (let n = from; n <= to; n++) {
    const line = lines[n - 1]!;
    out.push(`${String(n).padStart(width)}\t${line.length > 500 ? `${line.slice(0, 500)}…` : line}`);
  }
  return out.join('\n');
}

export const editFileTool: Tool<Input> = {
  name: 'edit_file',
  description:
    'Edit a text file by replacing an exact string. old_string must match the file exactly (whitespace and indentation included, ' +
    'no line-number prefixes) and must be unique unless replace_all is true - include surrounding lines to make it unique. ' +
    'Line endings (CRLF/LF) are handled automatically. To create a new file use write_file (or edit_file with an empty old_string). ' +
    'Paths are relative to the project root (Windows). The user may need to approve the change.',
  schema,
  readOnly: false,
  async execute(input, ctx) {
    let resolved;
    try {
      resolved = await resolveWorkspacePath(ctx.workspaceRoot, input.path);
    } catch (err) {
      return errorOutcome(errorMessage(err));
    }

    let file: TextFile | null = null;
    try {
      file = await readTextFile(resolved.abs);
    } catch (err) {
      if (!(err instanceof TextFileError && err.code === 'not_found')) {
        if (err instanceof TextFileError && err.code === 'is_directory') return errorOutcome(`${resolved.rel} is a directory.`);
        return errorOutcome(`Cannot edit ${resolved.rel}: ${errorMessage(err)}`);
      }
    }

    let oldText: string | null;
    let plan: Plan;
    if (!file) {
      if (input.old_string !== '') {
        return errorOutcome(`File not found: ${resolved.rel}. Use write_file to create a new file.`);
      }
      oldText = null;
      plan = { newText: input.new_string, count: 1, firstLine: 1, newStringLines: input.new_string.split('\n').length };
    } else if (input.old_string === '') {
      if (file.text.trim() !== '') {
        return errorOutcome('old_string is empty but the file is not. Provide the exact text to replace, or use write_file to overwrite the whole file.');
      }
      oldText = file.text;
      plan = { newText: convertEol(input.new_string, file.eol), count: 1, firstLine: 1, newStringLines: input.new_string.split('\n').length };
    } else {
      if (input.old_string === input.new_string) return errorOutcome('old_string and new_string are identical; nothing to change.');
      const result = planEdit(file, input);
      if (!('newText' in result)) return result;
      oldText = file.text;
      plan = result;
    }

    if (oldText !== null && plan.newText === oldText) {
      return errorOutcome('The edit would not change the file (old_string and new_string differ only in line endings).');
    }

    const diff = buildFileDiff(resolved.rel, oldText, plan.newText);
    const decision = await ctx.requestApproval({ kind: 'file_change', diff });
    if (!isAllowed(decision)) return deniedOutcome(decision);
    if (ctx.signal.aborted) return errorOutcome('Cancelled before the file was written.');

    try {
      await writeTextFile(resolved.abs, plan.newText, { encoding: file?.encoding ?? 'utf8' });
    } catch (err) {
      return errorOutcome(`Failed to write ${resolved.rel}: ${errorMessage(err)}`);
    }

    const summary = file
      ? `Edited ${resolved.rel}: replaced ${plan.count} occurrence${plan.count === 1 ? '' : 's'} (${diffStat(diff)}).`
      : `Created ${resolved.rel}.`;
    const preview = plan.count === 1 ? `\n\n${snippet(plan.newText, plan.firstLine, plan.newStringLines)}` : '';
    return { content: summary + preview, display: { kind: 'file_change', diff } };
  },
};
