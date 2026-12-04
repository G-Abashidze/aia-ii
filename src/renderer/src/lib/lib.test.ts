import { describe, expect, it } from 'vitest';
import type { ToolResultPart } from '@shared/types';
import { basename, formatTokens, isHttpUrl } from './format';
import { kindFromName, parsePartialJson, summarizeTool } from './toolSummary';

describe('format', () => {
  it('basename handles both separators', () => {
    expect(basename('C:\\Users\\me\\proj\\')).toBe('proj');
    expect(basename('/home/me/app')).toBe('app');
    expect(basename('file.ts')).toBe('file.ts');
  });
  it('formats tokens', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(1234)).toBe('1.2K');
    expect(formatTokens(128_000)).toBe('128K');
    expect(formatTokens(1_000_000)).toBe('1M');
  });
  it('validates URLs', () => {
    expect(isHttpUrl('http://localhost:11434')).toBe(true);
    expect(isHttpUrl('ftp://x')).toBe(false);
  });
});

describe('toolSummary', () => {
  it('guesses kinds from names', () => {
    expect(kindFromName('read_file')).toBe('read');
    expect(kindFromName('edit_file')).toBe('write');
    expect(kindFromName('run_command')).toBe('command');
    expect(kindFromName('list_files')).toBe('list');
    expect(kindFromName('grep')).toBe('search');
    expect(kindFromName('todo_write')).toBe('todos');
    expect(kindFromName('mystery')).toBe('generic');
  });

  it('prefers display data', () => {
    const result: ToolResultPart = {
      toolCallId: '1',
      toolName: 'x',
      content: '',
      isError: false,
      display: {
        kind: 'file_change',
        diff: { path: 'src/a.ts', isNew: false, hunks: [], additions: 3, deletions: 1, truncated: false },
      },
    };
    expect(summarizeTool('x', {}, result)).toEqual({
      kind: 'write',
      target: 'src/a.ts',
      detail: { type: 'diff', additions: 3, deletions: 1, isNew: false },
    });
  });

  it('falls back to arguments', () => {
    expect(summarizeTool('run_command', { command: 'npm test' })).toEqual({ kind: 'command', target: 'npm test', detail: null });
    expect(summarizeTool('read_file', { path: 'a.ts' }).target).toBe('a.ts');
    expect(summarizeTool('todo_write', { todos: [{ id: '1', content: 'a', status: 'completed' }, { id: '2', content: 'b', status: 'pending' }] }).detail).toEqual({ type: 'todos', done: 1, total: 2 });
  });

  it('parses partial JSON', () => {
    expect(parsePartialJson('{"command": "npm te')).toEqual({});
    expect(parsePartialJson('{"command": "npm test", "cwd": "sr')).toEqual({ command: 'npm test' });
    expect(parsePartialJson('{"path":"a\\\\b.ts"}')).toEqual({ path: 'a\\b.ts' });
  });
});

import { relativeTime } from './format';
import { translate } from '@shared/i18n';

describe('relativeTime', () => {
  it('localizes', () => {
    const now = 1_000_000_000_000;
    const tka = (k: Parameters<Parameters<typeof relativeTime>[2]>[0], p?: { n: number }) => translate('ka', k, p);
    expect(relativeTime(now - 5_000, 'ka', tka, now)).toBe('ახლახან');
    expect(relativeTime(now - 5 * 60_000, 'ka', tka, now)).toBe('5 წთ წინ');
    expect(relativeTime(now - 3 * 3_600_000, 'en', (k, p) => translate('en', k, p), now)).toBe('3 h ago');
  });
});
