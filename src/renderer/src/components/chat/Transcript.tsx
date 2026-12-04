import { useCallback, useMemo } from 'react';
import type { ChatMessage, SessionSnapshot, ToolResultPart } from '@shared/types';
import { useT } from '../../i18n';
import { focusComposer, sendMessage, setComposerText, toast } from '../../store/app';
import { toErrorInfo } from '../../api';
import { ApprovalCard } from './ApprovalCard';
import { AssistantRow, DraftRow, EMPTY_LIVE, UserRow, WorkingIndicator } from './Messages';
import { CompactionFailedNotice, ErrorBlock, MaxStepsNotice, RetryBanner, StoppedNotice } from './Notices';

/** Maps toolCallId -> result across all tool messages. */
export function collectResults(messages: ChatMessage[]): Record<string, ToolResultPart> {
  const out: Record<string, ToolResultPart> = {};
  for (const m of messages) {
    if (m.role === 'tool') for (const r of m.results) out[r.toolCallId] = r;
  }
  return out;
}

function lastUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === 'user' && m.kind !== 'summary') return m.text;
  }
  return '';
}

export function Transcript({ snapshot }: { snapshot: SessionSnapshot }) {
  const { t } = useT();
  const { session, run } = snapshot;
  const messages = session.messages;
  const results = useMemo(() => collectResults(messages), [messages]);

  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'assistant') {
      lastAssistantIdx = i;
      break;
    }
  }
  const lastMessage = messages[messages.length - 1];

  const retry = useCallback(() => {
    setComposerText(session.id, lastUserText(messages));
    focusComposer();
  }, [session.id, messages]);

  const sendContinue = useCallback(() => {
    sendMessage('continue').catch((err: unknown) => toast('error', t('chat.sendFailed'), toErrorInfo(err)));
  }, [t]);

  const lastEnd = !run.running ? run.lastEnd : null;
  const endErrorDuplicated =
    !!lastEnd?.error &&
    lastMessage?.role === 'assistant' &&
    !!lastMessage.error &&
    lastMessage.error.code === lastEnd.error.code;

  const liveRunning = Object.values(run.liveTools).some((l) => l.status === 'running' && !l.result);
  const compacting = run.compaction?.status === 'running';
  const showWorking =
    run.running && !run.draft && run.pendingApprovals.length === 0 && !liveRunning && !run.retry && !compacting;

  return (
    <div className="transcript" role="log" aria-live="off">
      {messages.map((m, i) => {
        if (m.role === 'user') return <UserRow key={m.id} message={m} />;
        if (m.role === 'assistant') {
          return (
            <AssistantRow
              key={m.id}
              message={m}
              results={results}
              live={i === lastAssistantIdx ? run.liveTools : EMPTY_LIVE}
              onRetry={i === messages.length - 1 && !run.running ? retry : undefined}
            />
          );
        }
        return null;
      })}

      {run.pendingApprovals.map((a) => (
        <ApprovalCard key={a.id} approval={a} />
      ))}

      {run.draft && <DraftRow draft={run.draft} />}
      {run.retry && <RetryBanner key={run.retry.attempt} notice={run.retry} />}
      {showWorking && <WorkingIndicator label={t('chat.working')} />}
      {compacting && (
        <div data-testid="compaction-running">
          <WorkingIndicator label={t('chat.compacting')} />
        </div>
      )}
      {run.compaction?.status === 'failed' && <CompactionFailedNotice error={run.compaction.error} />}

      {lastEnd?.reason === 'error' && lastEnd.error && !endErrorDuplicated && lastEnd.error.code !== 'cancelled' && (
        <ErrorBlock error={lastEnd.error} onRetry={retry} />
      )}
      {lastEnd?.reason === 'cancelled' && <StoppedNotice />}
      {lastEnd?.reason === 'max_steps' && <MaxStepsNotice onContinue={sendContinue} />}
    </div>
  );
}
