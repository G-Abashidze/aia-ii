import { useEffect, useState } from 'react';
import { CircleAlert, OctagonPause, RefreshCw, Settings as SettingsIcon, Square } from 'lucide-react';
import type { ErrorCode, ErrorInfo, RetryNotice } from '@shared/types';
import { useT } from '../../i18n';
import { openSettings } from '../../store/app';
import { Button } from '../ui/Button';
import { ErrorDetails } from '../ui/Feedback';

const SETTINGS_CODES: ErrorCode[] = ['auth', 'no_api_key', 'no_provider', 'no_model', 'model_not_found', 'tools_unsupported'];

interface ErrorBlockProps {
  error: ErrorInfo;
  onRetry?: () => void;
}

export function ErrorBlock({ error, onRetry }: ErrorBlockProps) {
  const { t, te } = useT();
  const settingsShortcut = SETTINGS_CODES.includes(error.code);
  return (
    <div className="error-block" role="alert" data-testid="error-block" data-code={error.code}>
      <CircleAlert size={16} className="error-block-icon" aria-hidden="true" />
      <div className="error-block-main">
        <div className="error-block-text">{te(error)}</div>
        <ErrorDetails error={error} />
        {(onRetry || settingsShortcut) && (
          <div className="error-block-actions">
            {onRetry && (
              <Button size="sm" icon={<RefreshCw size={14} />} onClick={onRetry} title={t('error.retryHint')} data-testid="error-retry">
                {t('common.retry')}
              </Button>
            )}
            {settingsShortcut && (
              <Button
                size="sm"
                variant="ghost"
                icon={<SettingsIcon size={14} />}
                onClick={() => openSettings('providers')}
                data-testid="error-open-settings"
              >
                {t('error.openSettings')}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function RetryBanner({ notice }: { notice: RetryNotice }) {
  const { t, te } = useT();
  const [now, setNow] = useState(() => Date.now());
  const [start] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(id);
  }, []);
  const remaining = Math.max(0, Math.ceil((notice.delayMs - (now - start)) / 1000));
  return (
    <div className="notice notice-warn" role="status" data-testid="retry-notice">
      <RefreshCw size={14} aria-hidden="true" className="spin-slow" />
      <span>
        {t('chat.retrying', { seconds: remaining, attempt: notice.attempt, max: notice.maxAttempts })}
        <span className="notice-sub"> · {te(notice.error)}</span>
      </span>
    </div>
  );
}

export function MaxStepsNotice({ onContinue, disabled }: { onContinue: () => void; disabled?: boolean }) {
  const { t } = useT();
  return (
    <div className="notice notice-info" data-testid="max-steps-notice">
      <OctagonPause size={14} aria-hidden="true" />
      <span>{t('chat.maxSteps')}</span>
      <Button size="sm" variant="primary" onClick={onContinue} disabled={disabled} data-testid="continue-button">
        {t('chat.continue')}
      </Button>
    </div>
  );
}

export function CompactionFailedNotice({ error }: { error: ErrorInfo }) {
  const { t, te } = useT();
  return (
    <div className="error-block" role="alert" data-testid="compaction-failed" data-code={error.code}>
      <CircleAlert size={16} className="error-block-icon" aria-hidden="true" />
      <div className="error-block-main">
        <div className="error-block-text">{t('chat.compactFailed')}</div>
        <div className="notice-sub">{te(error)}</div>
        <ErrorDetails error={error} />
      </div>
    </div>
  );
}

export function StoppedNotice() {
  const { t } = useT();
  return (
    <div className="notice notice-muted">
      <Square size={12} aria-hidden="true" />
      <span>{t('chat.stopped')}</span>
    </div>
  );
}
