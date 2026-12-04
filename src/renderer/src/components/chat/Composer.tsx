import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Check, ChevronDown, Cpu, FilePen, Settings2, ShieldCheck, Shrink, Square } from 'lucide-react';
import { canCompact } from '@shared/compaction';
import type { ModelRef, PermissionMode, Session } from '@shared/types';
import { toErrorInfo } from '../../api';
import { useT } from '../../i18n';
import { formatTokens } from '../../lib/format';
import { contextWindowOf, modelLabel, resolveModel, sameModel } from '../../lib/models';
import {
  cancelRun,
  compactSession,
  NEW_CHAT_KEY,
  openSettings,
  sendMessage,
  setComposerText,
  setModel,
  setPermissionMode,
  toast,
  useApp,
} from '../../store/app';
import { IconButton } from '../ui/Button';
import { Segmented } from '../ui/fields';
import { Menu, MenuItem, MenuLabel, MenuSeparator } from '../ui/Menu';

interface ComposerProps {
  session: Session | null;
  running: boolean;
}

const MAX_HEIGHT = 280;

export function Composer({ session, running }: ComposerProps) {
  const { t } = useT();
  const key = session?.id ?? NEW_CHAT_KEY;
  const text = useApp((s) => s.composerText[key] ?? '');
  const focusTick = useApp((s) => s.composerFocusTick);
  const settings = useApp((s) => s.settings);
  const newChat = useApp((s) => s.newChat);
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  const modelRef: ModelRef | null = session ? session.model ?? settings?.defaultModel ?? null : newChat.model ?? settings?.defaultModel ?? null;
  const mode: PermissionMode = session?.permissionMode ?? newChat.permissionMode ?? settings?.defaultPermissionMode ?? 'ask';

  useEffect(() => {
    ref.current?.focus();
  }, [focusTick, key]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`;
    el.style.overflowY = el.scrollHeight > MAX_HEIGHT ? 'auto' : 'hidden';
  }, [text]);

  const send = async () => {
    const value = text.trim();
    if (!value || running || sending) return;
    setSending(true);
    setComposerText(key, '');
    try {
      await sendMessage(value);
    } catch (err) {
      setComposerText(key, text);
      toast('error', t('chat.sendFailed'), toErrorInfo(err));
    } finally {
      setSending(false);
    }
  };

  const busy = running || sending;

  return (
    <div className={`composer${busy ? ' is-busy' : ''}`}>
      <label htmlFor="composer-input" className="visually-hidden">
        {t('composer.label')}
      </label>
      <textarea
        id="composer-input"
        ref={ref}
        className="composer-input"
        data-testid="composer-input"
        rows={1}
        value={text}
        placeholder={running ? t('chat.placeholderBusy') : t('chat.placeholder')}
        aria-describedby="composer-hint"
        onChange={(e) => setComposerText(key, e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
            e.preventDefault();
            void send();
          }
        }}
      />
      <span id="composer-hint" className="visually-hidden">
        {t('composer.hint')}
      </span>
      <div className="composer-toolbar">
        <ModelPicker value={modelRef} />
        <Segmented<PermissionMode>
          label={t('composer.mode')}
          size="sm"
          value={mode}
          onChange={(m) => void setPermissionMode(m)}
          testId="permission-mode"
          options={[
            {
              value: 'ask',
              label: t('composer.modeAsk'),
              icon: <ShieldCheck size={13} aria-hidden="true" />,
              title: t('composer.modeAskHint'),
              testId: 'permission-mode-ask',
            },
            {
              value: 'accept_edits',
              label: t('composer.modeAcceptEdits'),
              icon: <FilePen size={13} aria-hidden="true" />,
              title: t('composer.modeAcceptEditsHint'),
              testId: 'permission-mode-accept_edits',
            },
          ]}
        />
        <span className="composer-spacer" />
        {session && <CompactButton session={session} disabled={busy} />}
        {session && <ContextMeter tokens={session.contextTokens} modelRef={modelRef} />}
        {running ? (
          <IconButton
            label={t('chat.stop')}
            variant="danger"
            className="composer-send"
            data-testid="composer-stop"
            onClick={() => session && void cancelRun(session.id)}
          >
            <Square size={14} fill="currentColor" />
          </IconButton>
        ) : (
          <IconButton
            label={t('chat.send')}
            variant="primary"
            className="composer-send"
            data-testid="composer-send"
            disabled={!text.trim() || sending}
            onClick={() => void send()}
          >
            <ArrowUp size={16} />
          </IconButton>
        )}
      </div>
    </div>
  );
}

function ModelPicker({ value }: { value: ModelRef | null }) {
  const { t } = useT();
  const settings = useApp((s) => s.settings);
  const resolved = resolveModel(settings, value);
  const providers = settings?.providers.filter((p) => p.models.length > 0) ?? [];
  const label = resolved ? modelLabel(resolved.model, resolved.ref) : value ? value.modelId : t('composer.noModel');

  return (
    <Menu
      label={t('composer.model')}
      placement="top"
      testId="model-menu"
      trigger={(props, open) => (
        <button
          type="button"
          className={`chip-btn${open ? ' is-open' : ''}${!value ? ' is-empty' : ''}`}
          data-testid="model-picker"
          title={resolved ? `${resolved.provider.name} · ${resolved.ref.modelId}` : t('composer.model')}
          {...props}
        >
          <Cpu size={13} aria-hidden="true" />
          <span className="chip-label">{label}</span>
          <ChevronDown size={13} aria-hidden="true" />
        </button>
      )}
    >
      {(close) => (
        <>
          <div className="menu-scroll">
            {providers.length === 0 && <div className="menu-empty">{t('composer.noModels')}</div>}
            {providers.map((p) => (
              <div key={p.id} role="group" aria-label={p.name}>
                <MenuLabel>{p.name}</MenuLabel>
                {p.models.map((m) => {
                  const ref = { providerId: p.id, modelId: m.id };
                  const checked = sameModel(ref, value);
                  return (
                    <MenuItem
                      key={m.id}
                      checked={checked}
                      icon={checked ? <Check size={14} /> : <span className="menu-icon-placeholder" />}
                      hint={m.contextWindow ? formatTokens(m.contextWindow) : undefined}
                      data-testid="model-option"
                      data-model-id={m.id}
                      data-provider-id={p.id}
                      onClick={() => {
                        void setModel(ref);
                        close();
                      }}
                    >
                      {m.label || m.id}
                    </MenuItem>
                  );
                })}
              </div>
            ))}
          </div>
          <MenuSeparator />
          <MenuItem
            icon={<Settings2 size={14} />}
            data-testid="manage-models"
            onClick={() => {
              close();
              openSettings('providers');
            }}
          >
            {t('composer.manageModels')}
          </MenuItem>
        </>
      )}
    </Menu>
  );
}

function CompactButton({ session, disabled }: { session: Session; disabled: boolean }) {
  const { t } = useT();
  const [pending, setPending] = useState(false);
  const possible = useMemo(() => canCompact(session.messages), [session.messages]);
  const enabled = possible && !disabled && !pending;
  return (
    <IconButton
      label={possible ? t('composer.compact') : t('composer.compactNothing')}
      title={possible ? `${t('composer.compact')} — ${t('composer.compactHint')}` : t('composer.compactNothing')}
      size="sm"
      className="composer-compact"
      data-testid="compact-context"
      disabled={!enabled}
      onClick={async () => {
        setPending(true);
        try {
          await compactSession(session.id);
        } finally {
          setPending(false);
        }
      }}
    >
      <Shrink size={14} />
    </IconButton>
  );
}

function ContextMeter({ tokens, modelRef }: { tokens: number | null; modelRef: ModelRef | null }) {
  const { t, num } = useT();
  const settings = useApp((s) => s.settings);
  const ctxWindow = contextWindowOf(resolveModel(settings, modelRef));
  if (!tokens || !ctxWindow) return null;
  const ratio = Math.min(1, tokens / ctxWindow);
  const percent = Math.round(ratio * 100);
  const r = 7;
  const c = 2 * Math.PI * r;
  const level = ratio > 0.9 ? 'is-danger' : ratio > 0.7 ? 'is-warn' : '';
  const label = t('composer.context', { used: num(tokens), total: num(ctxWindow), percent });
  return (
    <span className={`context-meter ${level}`} title={label} aria-label={label} role="img" data-testid="context-meter">
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
        <circle cx="9" cy="9" r={r} className="context-meter-track" />
        <circle
          cx="9"
          cy="9"
          r={r}
          className="context-meter-fill"
          strokeDasharray={`${c * ratio} ${c}`}
          transform="rotate(-90 9 9)"
        />
      </svg>
      <span className="context-meter-text">
        {formatTokens(tokens)} / {formatTokens(ctxWindow)}
      </span>
    </span>
  );
}
