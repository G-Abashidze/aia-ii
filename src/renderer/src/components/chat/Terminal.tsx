import { useEffect, useRef } from 'react';
import { useT } from '../../i18n';
import { formatSeconds } from '../../lib/format';

interface TerminalProps {
  command: string;
  output: string;
  running: boolean;
  exitCode?: number | null;
  timedOut?: boolean;
  durationMs?: number;
  cwd?: string;
}

/** Terminal-style command output; follows the tail while running. */
export function Terminal({ command, output, running, exitCode, timedOut, durationMs, cwd }: TerminalProps) {
  const { t } = useT();
  const ref = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [output]);

  const ok = exitCode === 0 && !timedOut;
  return (
    <div className="terminal">
      <div className="terminal-cmd">
        <span className="terminal-prompt" aria-hidden="true">
          {cwd ? `${cwd}>` : '$'}
        </span>{' '}
        {command}
      </div>
      <pre
        ref={ref}
        className="terminal-output"
        tabIndex={0}
        aria-label={t('tool.output')}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {output || (running ? '' : t('tool.noOutput'))}
        {running && <span className="terminal-cursor" aria-hidden="true" />}
      </pre>
      {!running && (exitCode !== undefined || timedOut) && (
        <div className={`terminal-footer ${ok ? 'is-ok' : 'is-bad'}`}>
          {timedOut ? t('tool.timedOut') : t('tool.exitCode', { code: exitCode ?? '?' })}
          {durationMs !== undefined && <span className="terminal-duration">{t('tool.duration', { seconds: formatSeconds(durationMs) })}</span>}
        </div>
      )}
    </div>
  );
}
