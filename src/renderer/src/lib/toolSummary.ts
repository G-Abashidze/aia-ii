/**
 * Derives a compact, render-ready summary of a tool call from its display data
 * (preferred) or, while no result exists yet, from the tool name and arguments.
 */
import type { TodoItem, ToolResultPart } from '@shared/types';

export type ToolKind = 'read' | 'write' | 'command' | 'list' | 'search' | 'todos' | 'generic';

export type ToolDetail =
  | { type: 'lines'; start: number; end: number }
  | { type: 'diff'; additions: number; deletions: number; isNew: boolean }
  | { type: 'exit'; code: number | null; timedOut: boolean }
  | { type: 'entries'; count: number; truncated: boolean }
  | { type: 'matches'; matches: number; files: number; truncated: boolean }
  | { type: 'todos'; done: number; total: number };

export interface ToolSummary {
  kind: ToolKind;
  /** Path, command or pattern; '' when unknown. */
  target: string;
  detail: ToolDetail | null;
}

function str(input: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = input[k];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return '';
}

const PATH_KEYS = ['path', 'file_path', 'filePath', 'file', 'filename', 'target_file', 'directory', 'dir', 'folder'];
const COMMAND_KEYS = ['command', 'cmd', 'script'];
const PATTERN_KEYS = ['pattern', 'query', 'regex', 'glob', 'search'];

export function kindFromName(name: string): ToolKind {
  const n = name.toLowerCase();
  if (/todo|task/.test(n)) return 'todos';
  if (/command|shell|exec|bash|terminal|powershell|^run/.test(n)) return 'command';
  if (/grep|search|find/.test(n)) return 'search';
  if (/write|edit|create|replace|patch|apply|insert|delete|move|rename/.test(n)) return 'write';
  if (/list|^ls$|dir|glob|tree/.test(n)) return 'list';
  if (/read|view|cat|open|get_file/.test(n)) return 'read';
  return 'generic';
}

export function todoProgress(todos: TodoItem[]): { done: number; total: number } {
  return { done: todos.filter((t) => t.status === 'completed').length, total: todos.length };
}

function todosFromInput(input: Record<string, unknown>): TodoItem[] | null {
  const raw = input.todos;
  if (!Array.isArray(raw)) return null;
  return raw.filter(
    (t): t is TodoItem => typeof t === 'object' && t !== null && typeof (t as { content?: unknown }).content === 'string',
  );
}

export function summarizeTool(name: string, input: Record<string, unknown>, result?: ToolResultPart): ToolSummary {
  const d = result?.display;
  if (d) {
    switch (d.kind) {
      case 'file_read':
        return { kind: 'read', target: d.path, detail: { type: 'lines', start: d.startLine, end: d.endLine } };
      case 'file_change':
        return {
          kind: 'write',
          target: d.diff.path,
          detail: { type: 'diff', additions: d.diff.additions, deletions: d.diff.deletions, isNew: d.diff.isNew },
        };
      case 'command':
        return { kind: 'command', target: d.command, detail: { type: 'exit', code: d.exitCode, timedOut: d.timedOut } };
      case 'list':
        return { kind: 'list', target: d.path, detail: { type: 'entries', count: d.entries, truncated: d.truncated } };
      case 'search':
        return {
          kind: 'search',
          target: d.pattern,
          detail: { type: 'matches', matches: d.matches, files: d.files, truncated: d.truncated },
        };
      case 'todos':
        return { kind: 'todos', target: '', detail: { type: 'todos', ...todoProgress(d.todos) } };
    }
  }
  const kind = kindFromName(name);
  switch (kind) {
    case 'command':
      return { kind, target: str(input, COMMAND_KEYS), detail: null };
    case 'search':
      return { kind, target: str(input, PATTERN_KEYS) || str(input, PATH_KEYS), detail: null };
    case 'todos': {
      const todos = todosFromInput(input);
      return { kind, target: '', detail: todos ? { type: 'todos', ...todoProgress(todos) } : null };
    }
    case 'generic': {
      const target = str(input, [...PATH_KEYS, ...COMMAND_KEYS, ...PATTERN_KEYS]);
      return { kind, target, detail: null };
    }
    default:
      return { kind, target: str(input, PATH_KEYS) || (kind === 'list' ? '.' : ''), detail: null };
  }
}

/**
 * Best-effort parse of streaming (incomplete) JSON tool arguments, so the card
 * can show e.g. the command while the model is still writing it.
 */
export function parsePartialJson(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) return {};
  try {
    const v: unknown = JSON.parse(trimmed);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    // Pull complete "key": "string" pairs out of the partial text.
    const out: Record<string, unknown> = {};
    const re = /"([A-Za-z_][\w]*)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
    for (const m of trimmed.matchAll(re)) {
      const key = m[1];
      const raw = m[2];
      if (key === undefined || raw === undefined || key in out) continue;
      try {
        out[key] = JSON.parse(`"${raw}"`);
      } catch {
        out[key] = raw;
      }
    }
    return out;
  }
}
