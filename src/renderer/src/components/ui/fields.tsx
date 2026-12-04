import {
  forwardRef,
  useId,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';

interface FieldShellProps {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  id: string;
  children: ReactNode;
  trailing?: ReactNode;
  className?: string;
}

function FieldShell({ label, hint, error, id, children, trailing, className }: FieldShellProps) {
  return (
    <div className={`field${error ? ' has-error' : ''}${className ? ` ${className}` : ''}`}>
      <div className="field-label-row">
        <label className="field-label" htmlFor={id}>
          {label}
        </label>
        {trailing}
      </div>
      {children}
      {error ? (
        <div className="field-error" id={`${id}-error`} role="alert">
          {error}
        </div>
      ) : hint ? (
        <div className="field-hint" id={`${id}-hint`}>
          {hint}
        </div>
      ) : null}
    </div>
  );
}

interface TextFieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  trailing?: ReactNode;
  /** Element rendered inside the input box on the right (e.g. a reveal button). */
  adornment?: ReactNode;
  fieldClassName?: string;
}

export const TextField = forwardRef<HTMLInputElement, TextFieldProps>(function TextField(
  { label, hint, error, trailing, adornment, fieldClassName, id, className, ...rest },
  ref,
) {
  const autoId = useId();
  const fid = id ?? autoId;
  return (
    <FieldShell label={label} hint={hint} error={error} id={fid} trailing={trailing} className={fieldClassName}>
      <div className="input-wrap">
        <input
          ref={ref}
          id={fid}
          className={`input${className ? ` ${className}` : ''}`}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${fid}-error` : hint ? `${fid}-hint` : undefined}
          {...rest}
        />
        {adornment && <div className="input-adornment">{adornment}</div>}
      </div>
    </FieldShell>
  );
});

interface TextAreaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  label: ReactNode;
  hint?: ReactNode;
}

export function TextArea({ label, hint, id, className, ...rest }: TextAreaProps) {
  const autoId = useId();
  const fid = id ?? autoId;
  return (
    <FieldShell label={label} hint={hint} id={fid}>
      <textarea
        id={fid}
        className={`input textarea${className ? ` ${className}` : ''}`}
        aria-describedby={hint ? `${fid}-hint` : undefined}
        {...rest}
      />
    </FieldShell>
  );
}

export interface SelectOption<V extends string> {
  value: V;
  label: string;
  disabled?: boolean;
}

interface SelectFieldProps<V extends string> extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'onChange' | 'value'> {
  label: ReactNode;
  hint?: ReactNode;
  value: V;
  options: SelectOption<V>[];
  onChange: (value: V) => void;
}

export function SelectField<V extends string>({ label, hint, value, options, onChange, id, ...rest }: SelectFieldProps<V>) {
  const autoId = useId();
  const fid = id ?? autoId;
  return (
    <FieldShell label={label} hint={hint} id={fid}>
      <div className="select-wrap">
        <select
          id={fid}
          className="input select"
          value={value}
          onChange={(e) => onChange(e.target.value as V)}
          aria-describedby={hint ? `${fid}-hint` : undefined}
          {...rest}
        >
          {options.map((o) => (
            <option key={o.value} value={o.value} disabled={o.disabled}>
              {o.label}
            </option>
          ))}
        </select>
      </div>
    </FieldShell>
  );
}

interface SegmentedProps<V extends string> {
  label: string;
  value: V;
  options: { value: V; label: string; icon?: ReactNode; title?: string; testId?: string }[];
  onChange: (value: V) => void;
  size?: 'sm' | 'md';
  testId?: string;
}

/** Radio-group styled as a segmented control (arrow keys move the selection). */
export function Segmented<V extends string>({ label, value, options, onChange, size = 'md', testId }: SegmentedProps<V>) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={`segmented segmented-${size}`}
      data-testid={testId}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        e.preventDefault();
        const idx = options.findIndex((o) => o.value === value);
        const next = options[(idx + (e.key === 'ArrowRight' ? 1 : -1) + options.length) % options.length];
        if (next) {
          onChange(next.value);
          const btn = e.currentTarget.querySelector<HTMLElement>(`[data-value="${next.value}"]`);
          btn?.focus();
        }
      }}
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          tabIndex={o.value === value ? 0 : -1}
          data-value={o.value}
          data-testid={o.testId}
          title={o.title}
          className={`segmented-item${o.value === value ? ' is-active' : ''}`}
          onClick={() => onChange(o.value)}
        >
          {o.icon}
          <span>{o.label}</span>
        </button>
      ))}
    </div>
  );
}

interface ToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: ReactNode;
  hint?: ReactNode;
  disabled?: boolean;
  testId?: string;
}

export function Toggle({ checked, onChange, label, hint, disabled, testId }: ToggleProps) {
  const id = useId();
  return (
    <div className="toggle-row">
      <div className="toggle-text">
        <label htmlFor={id} className="field-label">
          {label}
        </label>
        {hint && <div className="field-hint">{hint}</div>}
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        className={`toggle${checked ? ' is-on' : ''}`}
        onClick={() => onChange(!checked)}
        data-testid={testId}
      >
        <span className="toggle-thumb" />
      </button>
    </div>
  );
}
