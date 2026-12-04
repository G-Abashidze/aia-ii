import type { ApprovalDecision } from '@shared/types';
import type { ToolOutcome } from '../contracts';

/** Outcome returned when the user (or policy) rejected a mutation. */
export function deniedOutcome(decision: ApprovalDecision): ToolOutcome {
  const reason = decision.type === 'deny' && decision.reason?.trim() ? decision.reason.trim() : '';
  return {
    content: reason
      ? `The user denied this action. Reason: ${reason}`
      : 'The user denied this action. Do not retry the same action; ask the user how to proceed or try a different approach.',
    isError: true,
  };
}

export function errorOutcome(message: string): ToolOutcome {
  return { content: message, isError: true };
}

export function isAllowed(decision: ApprovalDecision): boolean {
  return decision.type === 'allow' || decision.type === 'allow_always';
}

/** Keeps the start and the end of a long text, marking what was cut. */
export function truncateMiddle(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const head = Math.floor(maxChars * 0.4);
  const tail = maxChars - head;
  const omitted = text.length - head - tail;
  return {
    text: `${text.slice(0, head)}\n\n... [${omitted} characters omitted] ...\n\n${text.slice(text.length - tail)}`,
    truncated: true,
  };
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Directory names that are never descended into unless explicitly targeted. */
export const DEFAULT_IGNORED_DIRS: ReadonlySet<string> = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  '.next',
  '.nuxt',
  '.turbo',
  '.parcel-cache',
  '.gradle',
  '.vs',
  '.pytest_cache',
  '.mypy_cache',
]);

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error('Cancelled.');
}
