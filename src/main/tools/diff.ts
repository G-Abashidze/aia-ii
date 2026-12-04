import { structuredPatch } from 'diff';
import type { DiffHunk, DiffLine, FileDiff } from '@shared/types';

export interface BuildDiffOptions {
  /** Context lines around changes. */
  context?: number;
  /** Maximum number of rendered diff lines across all hunks. */
  maxLines?: number;
  /** Maximum characters per rendered line. */
  maxLineLength?: number;
}

const DEFAULTS = { context: 3, maxLines: 1500, maxLineLength: 1000 };

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Builds a FileDiff between two texts. Line endings are normalized first, so an
 * EOL-preserving edit does not show up as a whole-file change.
 * `oldText === null` means the file is new.
 */
export function buildFileDiff(relPath: string, oldText: string | null, newText: string, options: BuildDiffOptions = {}): FileDiff {
  const { context, maxLines, maxLineLength } = { ...DEFAULTS, ...options };
  const a = (oldText ?? '').replace(/\r\n/g, '\n');
  const b = newText.replace(/\r\n/g, '\n');
  const clip = (s: string) => (s.length > maxLineLength ? `${s.slice(0, maxLineLength)}…` : s);

  const hunks: DiffHunk[] = [];
  let additions = 0;
  let deletions = 0;
  let rendered = 0;
  let truncated = false;

  if (a !== b) {
    const patch = structuredPatch('a', 'b', a, b, undefined, undefined, { context, timeout: 3000 });
    if (patch) {
      for (const h of patch.hunks) {
        let oldLine = h.oldLines === 0 ? h.oldStart + 1 : h.oldStart;
        let newLine = h.newLines === 0 ? h.newStart + 1 : h.newStart;
        const lines: DiffLine[] = [];
        for (const raw of h.lines) {
          const tag = raw[0];
          const text = raw.slice(1);
          let line: DiffLine | null = null;
          if (tag === '+') {
            additions++;
            line = { type: 'add', text: clip(text), newLine: newLine++ };
          } else if (tag === '-') {
            deletions++;
            line = { type: 'del', text: clip(text), oldLine: oldLine++ };
          } else if (tag === ' ') {
            line = { type: 'context', text: clip(text), oldLine: oldLine++, newLine: newLine++ };
          }
          // '\' = "No newline at end of file" markers are skipped.
          if (!line) continue;
          if (rendered < maxLines) {
            lines.push(line);
            rendered++;
          } else {
            truncated = true;
          }
        }
        if (lines.length) {
          hunks.push({ oldStart: h.oldStart, oldLines: h.oldLines, newStart: h.newStart, newLines: h.newLines, lines });
        }
      }
    } else {
      // Diff took too long: show it as a full replacement.
      const oldLines = splitLines(a);
      const newLines = splitLines(b);
      deletions = oldLines.length;
      additions = newLines.length;
      const lines: DiffLine[] = [];
      for (let i = 0; i < oldLines.length && lines.length < maxLines; i++) {
        lines.push({ type: 'del', text: clip(oldLines[i]!), oldLine: i + 1 });
      }
      for (let i = 0; i < newLines.length && lines.length < maxLines; i++) {
        lines.push({ type: 'add', text: clip(newLines[i]!), newLine: i + 1 });
      }
      truncated = lines.length < oldLines.length + newLines.length;
      hunks.push({ oldStart: 1, oldLines: oldLines.length, newStart: 1, newLines: newLines.length, lines });
    }
  }

  return { path: relPath, isNew: oldText === null, hunks, additions, deletions, truncated };
}

/** One-line summary such as "+3 -1". */
export function diffStat(diff: FileDiff): string {
  return `+${diff.additions} -${diff.deletions}`;
}
