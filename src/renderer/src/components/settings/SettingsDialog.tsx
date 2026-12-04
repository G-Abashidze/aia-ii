import { useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft, ChevronRight, Info, Monitor, Moon, Plug, Plus, SlidersHorizontal, Sun, Trash2 } from 'lucide-react';
import { COMPACT_THRESHOLD_DEFAULT, COMPACT_THRESHOLD_MAX, COMPACT_THRESHOLD_MIN } from '@shared/compaction';
import { PROVIDER_PRESETS } from '@shared/presets';
import type { PermissionMode, ShellPreference, ThemePreference } from '@shared/types';
import { call, toErrorInfo } from '../../api';
import { presetName, useT } from '../../i18n';
import { sameModel } from '../../lib/models';
import {
  closeSettings,
  reloadSettings,
  removeProviderLocal,
  toast,
  updateSettings,
  useApp,
  type SettingsTab,
} from '../../store/app';
import { Button } from '../ui/Button';
import { ConfirmDialog, Dialog } from '../ui/Dialog';
import { Segmented, SelectField, TextArea, TextField, Toggle } from '../ui/fields';
import { ModelsEditor, PresetPicker, ProviderForm, type PresetChoice } from './ProviderForm';

export function SettingsDialog() {
  const { t } = useT();
  const dialog = useApp((s) => s.settingsDialog);
  const [tab, setTab] = useState<SettingsTab>(dialog?.tab ?? 'general');

  useEffect(() => {
    if (dialog) setTab(dialog.tab);
  }, [dialog]);

  if (!dialog) return null;

  const tabs: { id: SettingsTab; label: string; icon: ReactNode }[] = [
    { id: 'general', label: t('settings.general'), icon: <SlidersHorizontal size={15} /> },
    { id: 'providers', label: t('settings.providers'), icon: <Plug size={15} /> },
    { id: 'about', label: t('settings.about'), icon: <Info size={15} /> },
  ];

  return (
    <Dialog title={t('settings.title')} onClose={closeSettings} size="lg" testId="settings-dialog" className="settings-dialog">
      <div className="settings-layout">
        <div className="settings-tabs" role="tablist" aria-orientation="vertical" aria-label={t('settings.title')}>
          {tabs.map((x) => (
            <button
              key={x.id}
              type="button"
              role="tab"
              id={`settings-tab-${x.id}`}
              aria-selected={tab === x.id}
              aria-controls={`settings-panel-${x.id}`}
              className={`settings-tab${tab === x.id ? ' is-active' : ''}`}
              onClick={() => setTab(x.id)}
              data-testid={`settings-tab-${x.id}`}
            >
              {x.icon}
              <span>{x.label}</span>
            </button>
          ))}
        </div>
        <div
          className="settings-panel"
          role="tabpanel"
          id={`settings-panel-${tab}`}
          aria-labelledby={`settings-tab-${tab}`}
        >
          {tab === 'general' && <GeneralTab />}
          {tab === 'providers' && <ProvidersTab initialAdd={!!dialog.addProvider} initialProviderId={dialog.providerId} />}
          {tab === 'about' && <AboutTab />}
        </div>
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------

function NumberSetting({
  label,
  hint,
  value,
  min,
  max,
  onCommit,
  testId,
  disabled,
}: {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  onCommit: (n: number) => void;
  testId: string;
  disabled?: boolean;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Number.parseInt(text, 10);
    if (!Number.isFinite(n)) {
      setText(String(value));
      return;
    }
    const clamped = Math.min(max, Math.max(min, n));
    setText(String(clamped));
    if (clamped !== value) onCommit(clamped);
  };
  return (
    <TextField
      label={label}
      hint={hint}
      inputMode="numeric"
      value={text}
      onChange={(e) => setText(e.target.value.replace(/[^\d]/g, ''))}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit();
      }}
      data-testid={testId}
      disabled={disabled}
      fieldClassName="field-narrow"
    />
  );
}

export function LanguageSwitch({ testIdPrefix = 'language' }: { testIdPrefix?: string }) {
  const { t, lang } = useT();
  return (
    <Segmented
      label={t('settings.language')}
      value={lang}
      onChange={(l) => void updateSettings({ language: l })}
      testId={testIdPrefix}
      options={[
        { value: 'ka', label: 'ქართული', testId: `${testIdPrefix}-ka` },
        { value: 'en', label: 'English', testId: `${testIdPrefix}-en` },
      ]}
    />
  );
}

function GeneralTab() {
  const { t } = useT();
  const settings = useApp((s) => s.settings);
  const appInfo = useApp((s) => s.appInfo);
  const [instructions, setInstructions] = useState(settings?.customInstructions ?? '');
  useEffect(() => setInstructions(settings?.customInstructions ?? ''), [settings?.customInstructions]);
  if (!settings) return null;

  const shells: ShellPreference[] = ['auto', ...(appInfo?.shells ?? [])];
  if (!shells.includes(settings.shell)) shells.push(settings.shell);

  return (
    <div className="settings-section" data-testid="settings-general">
      <div className="field">
        <span className="field-label">{t('settings.language')}</span>
        <LanguageSwitch />
      </div>
      <div className="field">
        <span className="field-label">{t('settings.theme')}</span>
        <Segmented<ThemePreference>
          label={t('settings.theme')}
          value={settings.theme}
          onChange={(theme) => void updateSettings({ theme })}
          testId="theme"
          options={[
            { value: 'light', label: t('settings.themeLight'), icon: <Sun size={13} aria-hidden="true" /> },
            { value: 'dark', label: t('settings.themeDark'), icon: <Moon size={13} aria-hidden="true" /> },
            { value: 'system', label: t('settings.themeSystem'), icon: <Monitor size={13} aria-hidden="true" /> },
          ]}
        />
      </div>
      <SelectField<ShellPreference>
        label={t('settings.shell')}
        value={settings.shell}
        onChange={(shell) => void updateSettings({ shell })}
        data-testid="settings-shell"
        options={shells.map((s) => ({
          value: s,
          label:
            s === 'auto'
              ? t('settings.shellAuto')
              : `${t(`settings.shell.${s}`)}${appInfo && !appInfo.shells.includes(s) ? ` ${t('settings.shellNotFound')}` : ''}`,
        }))}
      />
      <div className="field-row">
        <NumberSetting
          label={t('settings.commandTimeout')}
          value={settings.commandTimeoutSec}
          min={5}
          max={3600}
          onCommit={(n) => void updateSettings({ commandTimeoutSec: n })}
          testId="settings-command-timeout"
        />
        <NumberSetting
          label={t('settings.maxSteps')}
          hint={t('settings.maxStepsHint')}
          value={settings.maxSteps}
          min={1}
          max={1000}
          onCommit={(n) => void updateSettings({ maxSteps: n })}
          testId="settings-max-steps"
        />
      </div>
      <div className="settings-group" data-testid="settings-compaction">
        <Toggle
          checked={settings.autoCompact}
          onChange={(autoCompact) => void updateSettings({ autoCompact })}
          label={t('settings.autoCompact')}
          hint={t('settings.autoCompactHint')}
          testId="settings-auto-compact"
        />
        <NumberSetting
          label={t('settings.compactThreshold')}
          hint={t('settings.compactThresholdHint', {
            min: COMPACT_THRESHOLD_MIN,
            max: COMPACT_THRESHOLD_MAX,
            default: COMPACT_THRESHOLD_DEFAULT,
          })}
          value={settings.compactThresholdPct}
          min={COMPACT_THRESHOLD_MIN}
          max={COMPACT_THRESHOLD_MAX}
          disabled={!settings.autoCompact}
          onCommit={(n) => void updateSettings({ compactThresholdPct: n })}
          testId="settings-compact-threshold"
        />
      </div>
      <div className="field">
        <span className="field-label">{t('settings.defaultPermissionMode')}</span>
        <Segmented<PermissionMode>
          label={t('settings.defaultPermissionMode')}
          value={settings.defaultPermissionMode}
          onChange={(m) => void updateSettings({ defaultPermissionMode: m })}
          testId="settings-default-mode"
          options={[
            { value: 'ask', label: t('composer.modeAsk'), title: t('composer.modeAskHint') },
            { value: 'accept_edits', label: t('composer.modeAcceptEdits'), title: t('composer.modeAcceptEditsHint') },
          ]}
        />
      </div>
      <TextArea
        label={t('settings.customInstructions')}
        hint={t('settings.customInstructionsHint')}
        value={instructions}
        rows={5}
        onChange={(e) => setInstructions(e.target.value)}
        onBlur={() => {
          if (instructions !== settings.customInstructions) void updateSettings({ customInstructions: instructions });
        }}
        data-testid="settings-custom-instructions"
      />
    </div>
  );
}

// ---------------------------------------------------------------------------

type ProvidersView = { mode: 'list' } | { mode: 'pick' } | { mode: 'new'; choice: PresetChoice } | { mode: 'edit'; id: string };

function ProvidersTab({ initialAdd, initialProviderId }: { initialAdd: boolean; initialProviderId?: string }) {
  const { t, tn } = useT();
  const settings = useApp((s) => s.settings);
  const [view, setView] = useState<ProvidersView>(
    initialProviderId ? { mode: 'edit', id: initialProviderId } : initialAdd ? { mode: 'pick' } : { mode: 'list' },
  );
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  if (!settings) return null;
  const providers = settings.providers;

  if (view.mode === 'pick') {
    return (
      <div className="settings-section">
        <SubHeader title={t('providers.choosePreset')} onBack={() => setView({ mode: 'list' })} />
        <PresetPicker onPick={(choice) => setView({ mode: 'new', choice })} />
      </div>
    );
  }

  if (view.mode === 'new') {
    return (
      <div className="settings-section">
        <SubHeader
          title={t('providers.newTitle', { name: presetName(view.choice.preset, t) })}
          onBack={() => setView({ mode: 'pick' })}
        />
        <ProviderForm
          choice={view.choice}
          onCancel={() => setView({ mode: 'list' })}
          onSaved={(p) => setView({ mode: 'edit', id: p.id })}
        />
      </div>
    );
  }

  if (view.mode === 'edit') {
    const provider = providers.find((p) => p.id === view.id);
    if (!provider) {
      return (
        <div className="settings-section">
          <SubHeader title={t('settings.providers')} onBack={() => setView({ mode: 'list' })} />
        </div>
      );
    }
    return (
      <div className="settings-section">
        <SubHeader title={t('providers.editTitle', { name: provider.name })} onBack={() => setView({ mode: 'list' })} />
        <ProviderForm key={provider.id} existing={provider} onCancel={() => setView({ mode: 'list' })} onSaved={() => undefined} />
        <ModelsEditor provider={provider} />
        <div className="danger-zone">
          <Button
            variant="danger"
            icon={<Trash2 size={14} />}
            onClick={() => setConfirmDelete(provider.id)}
            data-testid="provider-delete"
          >
            {t('providers.delete')}
          </Button>
        </div>
        {confirmDelete && (
          <ConfirmDialog
            title={t('providers.deleteTitle')}
            body={t('providers.deleteBody', { name: provider.name })}
            confirmLabel={t('common.delete')}
            danger
            onCancel={() => setConfirmDelete(null)}
            onConfirm={async () => {
              const id = confirmDelete;
              setConfirmDelete(null);
              try {
                await call('providers:remove', id);
                removeProviderLocal(id);
                await reloadSettings();
                setView({ mode: 'list' });
              } catch (err) {
                toast('error', '', toErrorInfo(err));
              }
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div className="settings-section" data-testid="providers-list">
      <div className="section-header">
        <h3 className="section-title">{t('providers.title')}</h3>
        <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={() => setView({ mode: 'pick' })} data-testid="provider-add">
          {t('providers.add')}
        </Button>
      </div>
      {providers.length === 0 && <div className="muted-row">{t('providers.empty')}</div>}
      <ul className="provider-list">
        {providers.map((p) => {
          const hasDefault = p.models.some((m) => sameModel({ providerId: p.id, modelId: m.id }, settings.defaultModel));
          const preset = PROVIDER_PRESETS[p.preset];
          return (
            <li key={p.id}>
              <button
                type="button"
                className="provider-row"
                onClick={() => setView({ mode: 'edit', id: p.id })}
                data-testid="provider-row"
                data-provider-id={p.id}
              >
                <span className="provider-row-main">
                  <span className="provider-row-name">
                    {p.name}
                    {preset.local && <span className="badge">{t('common.local')}</span>}
                    {hasDefault && <span className="badge badge-accent">{t('common.default')}</span>}
                  </span>
                  <span className="provider-row-sub mono">{p.baseUrl}</span>
                </span>
                <span className="provider-row-meta">{tn('providers.modelsCount', p.models.length)}</span>
                <ChevronRight size={15} aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function SubHeader({ title, onBack }: { title: string; onBack: () => void }) {
  const { t } = useT();
  return (
    <div className="sub-header">
      <Button variant="ghost" size="sm" icon={<ArrowLeft size={14} />} onClick={onBack} data-testid="settings-back">
        {t('common.back')}
      </Button>
      <h3 className="section-title">{title}</h3>
    </div>
  );
}

// ---------------------------------------------------------------------------

function AboutTab() {
  const { t } = useT();
  const appInfo = useApp((s) => s.appInfo);
  return (
    <div className="settings-section about" data-testid="settings-about">
      <div className="about-brand">
        <span className="brand-mark brand-mark-lg" aria-hidden="true">
          A
        </span>
        <div>
          <div className="about-name">{t('app.name')}</div>
          <div className="about-version" data-testid="about-version">
            {t('about.version', { version: appInfo?.version ?? '—' })}
          </div>
        </div>
      </div>
      <p className="about-desc">{t('about.description')}</p>
      <dl className="about-list">
        <div>
          <dt>{t('about.platform')}</dt>
          <dd>{appInfo?.platform ?? '—'}</dd>
        </div>
        <div>
          <dt>{t('about.locale')}</dt>
          <dd>{appInfo?.locale ?? '—'}</dd>
        </div>
        <div>
          <dt>{t('about.secureStorage')}</dt>
          <dd>{appInfo?.secureStorage ? t('about.available') : t('about.unavailable')}</dd>
        </div>
      </dl>
    </div>
  );
}
