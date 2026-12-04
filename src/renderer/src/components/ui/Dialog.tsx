import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useT } from '../../i18n';
import { Button, IconButton } from './Button';

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Open focus traps, innermost last: only the top one reacts to Escape. */
const trapStack: HTMLElement[] = [];

/** Keeps Tab inside `container` and returns focus to the previously focused element on unmount. */
export function useFocusTrap(containerRef: RefObject<HTMLElement | null>, onEscape?: () => void) {
  const escapeRef = useRef(onEscape);
  escapeRef.current = onEscape;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const previous = document.activeElement as HTMLElement | null;
    const autofocus = container.querySelector<HTMLElement>('[data-autofocus]');
    const first = container.querySelector<HTMLElement>(FOCUSABLE);
    (autofocus ?? first ?? container).focus();
    trapStack.push(container);

    // Escape is handled at document level: when the focused element inside the
    // dialog is removed (e.g. a form switches views), focus falls back to <body>
    // and a listener on the container would never see the key.
    const onDocKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !escapeRef.current || trapStack[trapStack.length - 1] !== container) return;
      // Menus inside the dialog handle their own Escape.
      if ((e.target as Element | null)?.closest?.('[role="menu"]')) return;
      if (e.defaultPrevented) return;
      e.stopPropagation();
      escapeRef.current();
    };
    document.addEventListener('keydown', onDocKey);

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const items = [...container.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
      if (items.length === 0) {
        e.preventDefault();
        return;
      }
      const firstEl = items[0];
      const lastEl = items[items.length - 1];
      if (!firstEl || !lastEl) return;
      if (e.shiftKey && document.activeElement === firstEl) {
        e.preventDefault();
        lastEl.focus();
      } else if (!e.shiftKey && document.activeElement === lastEl) {
        e.preventDefault();
        firstEl.focus();
      }
    };
    container.addEventListener('keydown', onKey);
    return () => {
      container.removeEventListener('keydown', onKey);
      document.removeEventListener('keydown', onDocKey);
      const idx = trapStack.lastIndexOf(container);
      if (idx !== -1) trapStack.splice(idx, 1);
      if (previous && document.contains(previous)) previous.focus();
    };
  }, [containerRef]);
}

interface DialogProps {
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  size?: 'sm' | 'md' | 'lg';
  testId?: string;
  /** Hide the title visually (still used for aria-labelledby). */
  hideTitle?: boolean;
  className?: string;
}

export function Dialog({ title, onClose, children, footer, size = 'md', testId, hideTitle, className }: DialogProps) {
  const { t } = useT();
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useFocusTrap(ref, onClose);

  return createPortal(
    <div
      className="dialog-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`dialog dialog-${size}${className ? ` ${className}` : ''}`}
        data-testid={testId}
      >
        <header className={`dialog-header${hideTitle ? ' visually-hidden' : ''}`}>
          <h2 id={titleId} className="dialog-title">
            {title}
          </h2>
          <IconButton label={t('common.close')} onClick={onClose} size="sm">
            <X size={16} />
          </IconButton>
        </header>
        <div className="dialog-body">{children}</div>
        {footer && <footer className="dialog-footer">{footer}</footer>}
      </div>
    </div>,
    document.body,
  );
}

interface ConfirmProps {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void | Promise<void>;
  onCancel: () => void;
}

export function ConfirmDialog({ title, body, confirmLabel, danger, onConfirm, onCancel }: ConfirmProps) {
  const { t } = useT();
  return (
    <Dialog
      title={title}
      onClose={onCancel}
      size="sm"
      testId="confirm-dialog"
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
          <Button
            variant={danger ? 'danger' : 'primary'}
            data-autofocus
            data-testid="confirm-ok"
            onClick={() => void onConfirm()}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <p className="confirm-body">{body}</p>
    </Dialog>
  );
}
