import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { ErrorInfo } from '@shared/types';
import { CircleAlert, CircleCheck, Info, X } from 'lucide-react';
import { useT } from '../../i18n';
import { dismissToast, useApp } from '../../store/app';

/** Lightweight tooltip shown on hover and keyboard focus of the wrapped element. */
export function Tooltip({ content, children, placement = 'top' }: { content: ReactNode; children: ReactNode; placement?: 'top' | 'bottom' }) {
  return (
    <span className={`tooltip-wrap tooltip-${placement}`}>
      {children}
      <span className="tooltip" role="tooltip">
        {content}
      </span>
    </span>
  );
}

export function Toasts() {
  const toasts = useApp((s) => s.toasts);
  const { t, te } = useT();
  return createPortal(
    <div className="toasts" aria-live="polite" aria-relevant="additions">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast toast-${toast.kind}`} role={toast.kind === 'error' ? 'alert' : 'status'}>
          <span className="toast-icon">
            {toast.kind === 'error' ? <CircleAlert size={16} /> : toast.kind === 'success' ? <CircleCheck size={16} /> : <Info size={16} />}
          </span>
          <div className="toast-text">
            {toast.text || (toast.error ? te(toast.error) : '')}
            {toast.error && toast.text && <div className="toast-sub">{te(toast.error)}</div>}
            {toast.error && <ErrorDetails error={toast.error} compact />}
          </div>
          <button type="button" className="toast-close" aria-label={t('common.close')} onClick={() => dismissToast(toast.id)}>
            <X size={14} />
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}


/** Collapsible raw error details (message, HTTP status, detail). */
export function ErrorDetails({ error, compact }: { error: ErrorInfo; compact?: boolean }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  if (!error.message && !error.detail && error.status === undefined) return null;
  return (
    <div className={`error-details${compact ? ' is-compact' : ''}`}>
      <button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {t('error.details')}
      </button>
      {open && (
        <pre className="error-details-body">
          {[
            error.status !== undefined ? t('error.status', { status: error.status }) : null,
            `${error.code}: ${error.message}`,
            error.detail ?? null,
          ]
            .filter(Boolean)
            .join('\n')}
        </pre>
      )}
    </div>
  );
}
