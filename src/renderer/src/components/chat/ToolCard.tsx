import { memo, useState, type ReactNode } from 'react';
import {
  ChevronRight,
  CircleCheck,
  CircleX,
  Clock,
  FilePen,
  FilePlus,
  FileText,
  FolderSearch,
  ListTodo,
  Search,
  SquareTerminal,
  Wrench,
} from 'lucide-react';
import type { LiveTool, TodoItem, ToolResultPart } from '@shared/types';
import { useT, type Translator } from '../../i18n';
import { summarizeTool, type ToolSummary } from '../../lib/toolSummary';
import { Spinner } from '../ui/Button';
import { DiffStats, DiffView } from './DiffView';
import { Terminal } from './Terminal';
import { TodoList } from './TodoList';

export type ToolStatus = 'writing' | 'approval' | 'running' | 'done' | 'error' | 'idle';

interface ToolCardProps {
  name: string;
  input: Record<string, unknown>;
  /** Raw argument text while the model is still writing the call. */
  inputText?: string;
  inputError?: string;
  result?: ToolResultPart;
  live?: LiveTool;
  streaming?: boolean;
}

function statusOf(p: ToolCardProps, result: ToolResultPart | undefined): ToolStatus {
  if (p.streaming) return 'writing';
  if (result) return result.isError ? 'error' : 'done';
  if (p.live?.status === 'awaiting_approval') return 'approval';
  if (p.live) return 'running';
  if (p.inputError) return 'error';
  return 'idle';
}

function KindIcon({ summary }: { summary: ToolSummary }) {
  const size = 15;
  switch (summary.kind) {
    case 'read':
      return <FileText size={size} />;
    case 'write':
      return summary.detail?.type === 'diff' && summary.detail.isNew ? <FilePlus size={size} /> : <FilePen size={size} />;
    case 'command':
      return <SquareTerminal size={size} />;
    case 'list':
      return <FolderSearch size={size} />;
    case 'search':
      return <Search size={size} />;
    case 'todos':
      return <ListTodo size={size} />;
    default:
      return <Wrench size={size} />;
  }
}

function verb(summary: ToolSummary, name: string, t: Translator['t']): string {
  switch (summary.kind) {
    case 'read':
      return t('tool.read');
    case 'write':
      return summary.detail?.type === 'diff' && summary.detail.isNew ? t('tool.create') : t('tool.write');
    case 'command':
      return t('tool.command');
    case 'list':
      return t('tool.list');
    case 'search':
      return t('tool.search');
    case 'todos':
      return t('tool.todos');
    default:
      return name;
  }
}

function DetailText({ summary, tr }: { summary: ToolSummary; tr: Translator }) {
  const d = summary.detail;
  if (!d) return null;
  const { t, tn } = tr;
  switch (d.type) {
    case 'lines':
      return <span className="tool-meta">{t('tool.lines', { start: d.start, end: d.end })}</span>;
    case 'diff':
      return <DiffStats additions={d.additions} deletions={d.deletions} />;
    case 'exit':
      return (
        <span className={`tool-meta ${d.timedOut || (d.code !== null && d.code !== 0) ? 'is-bad' : ''}`}>
          {d.timedOut ? t('tool.timedOut') : t('tool.exitCode', { code: d.code ?? '?' })}
        </span>
      );
    case 'entries':
      return (
        <span className="tool-meta">
          {tn('tool.entries', d.count)}
          {d.truncated ? ` · ${t('tool.truncated')}` : ''}
        </span>
      );
    case 'matches':
      return (
        <span className="tool-meta">
          {tn('tool.matches', d.matches)} · {tn('tool.files', d.files)}
        </span>
      );
    case 'todos':
      return <span className="tool-meta">{t('tasks.progress', { done: d.done, total: d.total })}</span>;
  }
}

function StatusIcon({ status, tr }: { status: ToolStatus; tr: Translator }) {
  switch (status) {
    case 'writing':
      return <Spinner size={14} label={tr.t('tool.writing')} />;
    case 'running':
      return <Spinner size={14} label={tr.t('tool.running')} />;
    case 'approval':
      return (
        <span className="tool-status is-approval" title={tr.t('tool.awaitingApproval')}>
          <Clock size={14} aria-label={tr.t('tool.awaitingApproval')} />
        </span>
      );
    case 'error':
      return (
        <span className="tool-status is-error" title={tr.t('tool.failed')}>
          <CircleX size={14} aria-label={tr.t('tool.failed')} />
        </span>
      );
    case 'done':
      return (
        <span className="tool-status is-done" title={tr.t('tool.done')}>
          <CircleCheck size={14} aria-label={tr.t('tool.done')} />
        </span>
      );
    default:
      return null;
  }
}

function inputTodos(input: Record<string, unknown>): TodoItem[] | null {
  return Array.isArray(input.todos) ? (input.todos as TodoItem[]) : null;
}

export const ToolCard = memo(function ToolCard(props: ToolCardProps) {
  const tr = useT();
  const { t } = tr;
  const { name, input, inputText, inputError, live, streaming } = props;
  const result = props.result ?? live?.result;
  const status = statusOf(props, result);
  const summary = summarizeTool(name, input, result);
  const [expandedState, setExpanded] = useState<boolean | null>(null);
  const autoExpand = (status === 'running' && summary.kind === 'command') || (status === 'error' && !!inputError);
  const expanded = expandedState ?? autoExpand;

  const display = result?.display;
  let body: ReactNode;
  if (inputError) {
    body = (
      <div className="tool-error">
        <div>{t('tool.invalidArguments')}</div>
        <pre>{inputError}</pre>
      </div>
    );
  } else if (display?.kind === 'file_change') {
    body = <DiffView diff={display.diff} maxHeight={420} />;
  } else if (display?.kind === 'command') {
    body = (
      <Terminal
        command={display.command}
        output={display.output}
        running={false}
        exitCode={display.exitCode}
        timedOut={display.timedOut}
        durationMs={display.durationMs}
      />
    );
  } else if (display?.kind === 'todos') {
    body = <TodoList todos={display.todos} />;
  } else if (!result && summary.kind === 'command' && (status === 'running' || status === 'approval')) {
    body = <Terminal command={summary.target} output={live?.output ?? ''} running={status === 'running'} />;
  } else if (result) {
    body = (
      <pre className={`tool-result-text${result.isError ? ' is-error' : ''}`}>{result.content || t('tool.noOutput')}</pre>
    );
  } else if (!streaming && summary.kind === 'todos' && inputTodos(input)) {
    body = <TodoList todos={inputTodos(input) ?? []} />;
  } else {
    const args = inputText ?? JSON.stringify(input, null, 2);
    body = (
      <div className="tool-args">
        <div className="tool-section-label">{t('tool.arguments')}</div>
        <pre>{args || '{}'}</pre>
      </div>
    );
  }

  return (
    <div className={`tool-card is-${status}${expanded ? ' is-expanded' : ''}`} data-testid="tool-card" data-status={status} data-tool={name}>
      <button type="button" className="tool-summary" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <ChevronRight size={14} className="tool-chevron" aria-hidden="true" />
        <span className="tool-icon" aria-hidden="true">
          <KindIcon summary={summary} />
        </span>
        <span className="tool-verb">{verb(summary, name, t)}</span>
        {summary.target && (
          <span className="tool-target" title={summary.target}>
            {summary.target}
          </span>
        )}
        <DetailText summary={summary} tr={tr} />
        <span className="tool-spacer" />
        {status === 'approval' && <span className="tool-meta is-warn">{t('tool.awaitingApproval')}</span>}
        <StatusIcon status={status} tr={tr} />
      </button>
      {expanded && <div className="tool-body">{body}</div>}
    </div>
  );
});
