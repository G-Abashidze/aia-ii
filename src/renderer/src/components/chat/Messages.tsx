import { memo, useState } from 'react';
import { Brain, ChevronRight, ListCollapse, ScrollText } from 'lucide-react';
import type { AssistantDraft, AssistantMessage, LiveTool, ToolResultPart, UserMessage } from '@shared/types';
import { useT } from '../../i18n';
import { parsePartialJson } from '../../lib/toolSummary';
import { Spinner } from '../ui/Button';
import { Markdown } from './Markdown';
import { ErrorBlock } from './Notices';
import { ToolCard } from './ToolCard';

export const EMPTY_LIVE: Record<string, LiveTool> = {};

/** Marks where the context was compacted; the summary the model sees is expandable. */
function CompactionDivider({ message }: { message: UserMessage }) {
  const { t, tn, num } = useT();
  const [open, setOpen] = useState(false);
  const info = message.compaction;
  const title = info ? t(`chat.compacted.${info.trigger}`) : t('chat.summary');
  const bodyId = `summary-${message.id}`;
  return (
    <div
      className={`compaction${open ? ' is-open' : ''}`}
      data-testid="compaction-divider"
      data-trigger={info?.trigger ?? 'legacy'}
      data-message-id={message.id}
    >
      <div className="compaction-line">
        <span className="compaction-rule" aria-hidden="true" />
        <button
          type="button"
          className="compaction-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          title={open ? t('chat.hideSummary') : t('chat.showSummary')}
          onClick={() => setOpen(!open)}
          data-testid="compaction-toggle"
        >
          <ListCollapse size={14} aria-hidden="true" />
          <span className="compaction-title">{title}</span>
          {info && <span className="compaction-meta">{tn('chat.compactedCount', info.summarizedCount)}</span>}
          <ChevronRight size={14} className={`chevron${open ? ' is-open' : ''}`} aria-hidden="true" />
        </button>
        <span className="compaction-rule" aria-hidden="true" />
      </div>
      {open && (
        <div className="compaction-body" id={bodyId} data-testid="compaction-summary">
          <div className="compaction-hint">
            <ScrollText size={13} aria-hidden="true" />
            <span>
              {t('chat.compactedHint')}
              {info && info.tokensBefore > 0 && (
                <> {t('chat.compactedTokens', { before: num(info.tokensBefore), after: num(info.tokensAfter) })}</>
              )}
            </span>
          </div>
          <Markdown text={message.text} />
        </div>
      )}
    </div>
  );
}

export const UserRow = memo(function UserRow({ message }: { message: UserMessage }) {
  if (message.kind === 'summary') return <CompactionDivider message={message} />;
  return (
    <div className="msg msg-user" data-testid="message-user" data-message-id={message.id}>
      <div className="msg-user-bubble">{message.text}</div>
    </div>
  );
});

export function ThinkingBlock({ text, live }: { text: string; live?: boolean }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className={`thinking${open ? ' is-open' : ''}`}>
      <button type="button" className="thinking-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        {live ? <Spinner size={13} /> : <Brain size={13} aria-hidden="true" />}
        <span>{live ? t('chat.thinkingLive') : t('chat.thinking')}</span>
        <ChevronRight size={13} className={`chevron${open ? ' is-open' : ''}`} aria-hidden="true" />
      </button>
      {open && <div className="thinking-body">{text}</div>}
    </div>
  );
}

interface AssistantRowProps {
  message: AssistantMessage;
  results: Record<string, ToolResultPart>;
  live: Record<string, LiveTool>;
  /** Present for the last message when it failed: lets the user send again. */
  onRetry?: () => void;
}

export const AssistantRow = memo(function AssistantRow({ message, results, live, onRetry }: AssistantRowProps) {
  const { t } = useT();
  return (
    <div className="msg msg-assistant" data-testid="message-assistant" data-message-id={message.id}>
      {message.parts.map((part, i) => {
        switch (part.type) {
          case 'text':
            return part.text.trim() ? <Markdown key={i} text={part.text} /> : null;
          case 'thinking':
            return part.text.trim() ? <ThinkingBlock key={i} text={part.text} /> : null;
          case 'tool_call':
            return (
              <ToolCard
                key={part.id}
                name={part.name}
                input={part.input}
                inputError={part.inputError}
                result={results[part.id]}
                live={live[part.id]}
              />
            );
        }
      })}
      {message.stopReason === 'max_tokens' && <div className="notice notice-muted">{t('chat.maxTokens')}</div>}
      {message.stopReason === 'refusal' && !message.error && <div className="notice notice-muted">{t('chat.refusal')}</div>}
      {message.error && message.error.code !== 'cancelled' && <ErrorBlock error={message.error} onRetry={onRetry} />}
    </div>
  );
});

/** The in-progress assistant turn (only this re-renders while tokens stream). */
export function DraftRow({ draft }: { draft: AssistantDraft }) {
  const { t } = useT();
  const last = draft.parts[draft.parts.length - 1];
  return (
    <div className="msg msg-assistant is-draft" data-testid="message-draft" aria-busy="true">
      {draft.parts.map((part, i) => {
        switch (part.type) {
          case 'text':
            return part.text ? <Markdown key={i} text={part.text} /> : null;
          case 'thinking':
            return <ThinkingBlock key={i} text={part.text} live={part === last} />;
          case 'tool_call':
            return (
              <ToolCard
                key={part.id || `i${part.index}`}
                name={part.name}
                input={parsePartialJson(part.inputText)}
                inputText={part.inputText}
                streaming
              />
            );
        }
      })}
      {draft.parts.length === 0 && <WorkingIndicator label={t('chat.working')} />}
      {last?.type === 'text' && <span className="stream-caret" aria-hidden="true" />}
    </div>
  );
}

export function WorkingIndicator({ label }: { label: string }) {
  return (
    <div className="working" role="status">
      <span className="working-dots" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <span className="working-label">{label}</span>
    </div>
  );
}
