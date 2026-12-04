import { useEffect, useState } from 'react';
import { CircleCheck, Cloud, ExternalLink, Eye, EyeOff, HardDrive, Plus, RefreshCw, Star, TriangleAlert, X } from 'lucide-react';
import { PROVIDER_PRESETS, PROVIDER_PRESET_IDS } from '@shared/presets';
import type {
  ConnectionTestResult,
  ErrorInfo,
  LocalServerInfo,
  ModelInfo,
  ProviderConfig,
  ProviderInput,
  ProviderKind,
  ProviderPresetId,
  ToolMode,
} from '@shared/types';
import { call, openExternal, toErrorInfo } from '../../api';
import { presetName, useT } from '../../i18n';
import { formatTokens, isHttpUrl } from '../../lib/format';
import { sameModel } from '../../lib/models';
import { reloadSettings, toast, updateSettings, upsertProviderLocal, useApp } from '../../store/app';
import { Button, IconButton, Spinner } from '../ui/Button';
import { ErrorDetails } from '../ui/Feedback';
import { SelectField, TextField } from '../ui/fields';

// ---------------------------------------------------------------------------
// Preset picker
// ---------------------------------------------------------------------------

export interface PresetChoice {
  preset: ProviderPresetId;
  baseUrl?: string;
  /** Models reported by a detected local server. */
  models?: ModelInfo[];
}

export function PresetPicker({ onPick }: { onPick: (choice: PresetChoice) => void }) {
  const { t, tn } = useT();
  const [detected, setDetected] = useState<LocalServerInfo[] | null>(null);

  useEffect(() => {
    let alive = true;
    call('providers:detectLocal')
      .then((list) => alive && setDetected(list))
      .catch(() => alive && setDetected([]));
    return () => {
      alive = false;
    };
  }, []);

  const local = PROVIDER_PRESET_IDS.filter((id) => PROVIDER_PRESETS[id].local);
  const cloud = PROVIDER_PRESET_IDS.filter((id) => !PROVIDER_PRESETS[id].local);

  return (
    <div className="preset-picker" data-testid="preset-picker">
      <h3 className="section-title">{t('providers.detected')}</h3>
      {detected === null ? (
        <div className="muted-row">
          <Spinner size={14} /> {t('providers.detecting')}
        </div>
      ) : detected.length === 0 ? (
        <div className="muted-row">{t('providers.noneDetected')}</div>
      ) : (
        <div className="preset-grid">
          {detected.map((d) => (
            <button
              key={`${d.preset}-${d.baseUrl}`}
              type="button"
              className="preset-card is-detected"
              data-testid={`preset-detected-${d.preset}`}
              onClick={() => onPick({ preset: d.preset, baseUrl: d.baseUrl, models: d.models })}
            >
              <span className="preset-icon">
                <HardDrive size={16} />
              </span>
              <span className="preset-text">
                <span className="preset-name">
                  {PROVIDER_PRESETS[d.preset].name}
                  {d.version && <span className="preset-version"> {d.version}</span>}
                </span>
                <span className="preset-sub">
                  {d.baseUrl} · {tn('providers.modelsCount', d.models.length)}
                </span>
              </span>
              <CircleCheck size={15} className="preset-ok" aria-hidden="true" />
            </button>
          ))}
        </div>
      )}

      <h3 className="section-title">{t('providers.localModels')}</h3>
      <div className="preset-grid">
        {local.map((id) => (
          <PresetCard key={id} id={id} onPick={onPick} />
        ))}
      </div>

      <h3 className="section-title">{t('providers.cloud')}</h3>
      <div className="preset-grid">
        {cloud.map((id) => (
          <PresetCard key={id} id={id} onPick={onPick} />
        ))}
      </div>
    </div>
  );
}

function PresetCard({ id, onPick }: { id: ProviderPresetId; onPick: (c: PresetChoice) => void }) {
  const { t } = useT();
  const p = PROVIDER_PRESETS[id];
  return (
    <button type="button" className="preset-card" data-testid={`preset-${id}`} onClick={() => onPick({ preset: id })}>
      <span className="preset-icon">{p.local ? <HardDrive size={16} /> : <Cloud size={16} />}</span>
      <span className="preset-text">
        <span className="preset-name">{presetName(id, t)}</span>
        <span className="preset-sub">{p.baseUrl || t(`providers.kind.${p.kind}`)}</span>
      </span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Provider form
// ---------------------------------------------------------------------------

interface ProviderFormProps {
  /** Editing an existing provider, or creating one from `choice`. */
  existing?: ProviderConfig;
  choice?: PresetChoice;
  onSaved: (provider: ProviderConfig) => void;
  onCancel: () => void;
}

type TestState =
  | { status: 'idle' }
  | { status: 'testing' }
  | { status: 'done'; result: ConnectionTestResult }
  | { status: 'failed'; error: ErrorInfo };

export function ProviderForm({ existing, choice, onSaved, onCancel }: ProviderFormProps) {
  const { t, tn, te } = useT();
  const appInfo = useApp((s) => s.appInfo);
  const presetId: ProviderPresetId = existing?.preset ?? choice?.preset ?? 'custom';
  const preset = PROVIDER_PRESETS[presetId];

  const [name, setName] = useState(existing?.name ?? presetName(presetId, t));
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? choice?.baseUrl ?? preset.baseUrl);
  const [kind, setKind] = useState<ProviderKind>(existing?.kind ?? preset.kind);
  const [apiKey, setApiKey] = useState('');
  const [removeKey, setRemoveKey] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [toolMode, setToolMode] = useState<ToolMode>(existing?.toolMode ?? 'auto');
  const [contextLength, setContextLength] = useState(existing?.contextLength ? String(existing.contextLength) : '');
  const [test, setTest] = useState<TestState>({ status: 'idle' });
  const [saving, setSaving] = useState(false);
  const [touched, setTouched] = useState(false);

  const effectiveKind = presetId === 'custom' ? kind : preset.kind;
  const isOllama = effectiveKind === 'ollama';
  const nameError = touched && !name.trim() ? t('providers.required') : undefined;
  const urlError = touched && !isHttpUrl(baseUrl) ? t('providers.invalidUrl') : undefined;
  const hasStoredKey = !!existing?.hasApiKey && !removeKey;

  const buildInput = (): ProviderInput => {
    const input: ProviderInput = {
      preset: presetId,
      name: name.trim(),
      baseUrl: baseUrl.trim(),
      toolMode,
    };
    if (existing) input.id = existing.id;
    if (presetId === 'custom') input.kind = kind;
    if (apiKey.trim()) input.apiKey = apiKey.trim();
    else if (removeKey) input.apiKey = null;
    if (isOllama) {
      const n = Number.parseInt(contextLength, 10);
      input.contextLength = Number.isFinite(n) && n > 0 ? n : null;
    }
    return input;
  };

  const valid = !!name.trim() && isHttpUrl(baseUrl);

  const runTest = async () => {
    setTouched(true);
    if (!valid) return;
    setTest({ status: 'testing' });
    try {
      const result = await call('providers:test', buildInput());
      setTest({ status: 'done', result });
    } catch (err) {
      setTest({ status: 'failed', error: toErrorInfo(err) });
    }
  };

  const save = async () => {
    setTouched(true);
    if (!valid) return;
    setSaving(true);
    try {
      let saved = await call('providers:save', buildInput());
      upsertProviderLocal(saved);
      if (!existing) {
        // Populate the model list right away (local servers and keyed providers).
        try {
          const models = await call('providers:fetchModels', saved.id);
          saved = { ...saved, models, modelsFetchedAt: Date.now() };
          upsertProviderLocal(saved);
        } catch {
          /* the user can fetch later or add models manually */
        }
        const settings = useApp.getState().settings;
        const first = saved.models[0];
        if (settings && !settings.defaultModel && first) {
          await updateSettings({ defaultModel: { providerId: saved.id, modelId: first.id } });
        }
      }
      await reloadSettings();
      toast('success', t('providers.saved'));
      setApiKey('');
      setRemoveKey(false);
      onSaved(saved);
    } catch (err) {
      toast('error', '', toErrorInfo(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="provider-form"
      data-testid="provider-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {appInfo && !appInfo.secureStorage && (
        <div className="notice notice-warn" role="note">
          <TriangleAlert size={14} aria-hidden="true" />
          <span>{t('providers.insecureStorage')}</span>
        </div>
      )}
      <div className="form-grid">
        <TextField
          label={t('providers.name')}
          value={name}
          onChange={(e) => setName(e.target.value)}
          error={nameError}
          data-testid="provider-name"
          data-autofocus={!existing ? true : undefined}
        />
        <TextField
          label={t('providers.baseUrl')}
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
          error={urlError}
          spellCheck={false}
          className="mono"
          placeholder="https://"
          data-testid="provider-base-url"
        />
        {presetId === 'custom' && (
          <SelectField<ProviderKind>
            label={t('providers.kind')}
            value={kind}
            onChange={setKind}
            data-testid="provider-kind"
            options={(['openai', 'anthropic', 'ollama'] as const).map((k) => ({ value: k, label: t(`providers.kind.${k}`) }))}
          />
        )}
        {!preset.local && (
          <TextField
            label={t('providers.apiKey')}
            type={showKey ? 'text' : 'password'}
            autoComplete="off"
            spellCheck={false}
            className="mono"
            value={apiKey}
            onChange={(e) => {
              setApiKey(e.target.value);
              if (e.target.value) setRemoveKey(false);
            }}
            placeholder={hasStoredKey ? '••••••••' : t('providers.apiKeyPlaceholder')}
            data-testid="provider-api-key"
            hint={
              removeKey
                ? t('providers.keyRemoved')
                : hasStoredKey
                  ? `${t('providers.apiKeyStored', { hint: existing?.apiKeyHint ? `…${existing.apiKeyHint.replace(/^…/, '')}` : '••••' })} · ${t('providers.apiKeyKeep')}`
                  : undefined
            }
            trailing={
              <span className="field-trailing">
                {hasStoredKey && (
                  <button type="button" className="link-btn" onClick={() => setRemoveKey(true)} data-testid="provider-remove-key">
                    {t('providers.removeKey')}
                  </button>
                )}
                {preset.keyUrl && (
                  <button type="button" className="link-btn" onClick={() => preset.keyUrl && openExternal(preset.keyUrl)}>
                    {t('providers.getKey')} <ExternalLink size={11} aria-hidden="true" />
                  </button>
                )}
              </span>
            }
            adornment={
              <IconButton
                size="sm"
                label={showKey ? t('providers.hideKey') : t('providers.showKey')}
                onClick={() => setShowKey(!showKey)}
              >
                {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
              </IconButton>
            }
          />
        )}
        <SelectField<ToolMode>
          label={t('providers.toolMode')}
          value={toolMode}
          onChange={setToolMode}
          data-testid="provider-tool-mode"
          options={(['auto', 'native', 'prompt'] as const).map((m) => ({ value: m, label: t(`providers.toolMode.${m}`) }))}
        />
        {isOllama && (
          <TextField
            label={t('providers.contextLength')}
            hint={t('providers.contextLengthHint')}
            inputMode="numeric"
            value={contextLength}
            onChange={(e) => setContextLength(e.target.value.replace(/[^\d]/g, ''))}
            placeholder="8192"
            data-testid="provider-context-length"
          />
        )}
      </div>

      <div className="test-row">
        <Button
          icon={<RefreshCw size={14} />}
          loading={test.status === 'testing'}
          onClick={() => void runTest()}
          data-testid="provider-test"
        >
          {test.status === 'testing' ? t('providers.testing') : t('providers.test')}
        </Button>
        <div className="test-result" role="status" data-testid="provider-test-result">
          {test.status === 'done' && test.result.ok && (
            <span className="test-ok">
              <CircleCheck size={14} aria-hidden="true" />
              {t('providers.testOk', { ms: Math.round(test.result.latencyMs) })}
              {test.result.models.length > 0 && ` · ${tn('providers.modelsCount', test.result.models.length)}`}
            </span>
          )}
          {test.status === 'done' && !test.result.ok && (
            <span className="test-bad">
              <span>
                <TriangleAlert size={14} aria-hidden="true" />{' '}
                {test.result.error ? te(test.result.error) : t('providers.testFailed')}
              </span>
              {test.result.error && <ErrorDetails error={test.result.error} compact />}
            </span>
          )}
          {test.status === 'failed' && (
            <span className="test-bad">
              <span>
                <TriangleAlert size={14} aria-hidden="true" /> {te(test.error)}
              </span>
              <ErrorDetails error={test.error} compact />
            </span>
          )}
        </div>
      </div>

      <div className="form-actions">
        <Button variant="ghost" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button variant="primary" type="submit" loading={saving} data-testid="provider-save">
          {t('common.save')}
        </Button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Models editor (existing providers only)
// ---------------------------------------------------------------------------

export function ModelsEditor({ provider }: { provider: ProviderConfig }) {
  const { t } = useT();
  const defaultModel = useApp((s) => s.settings?.defaultModel ?? null);
  const [fetching, setFetching] = useState(false);
  const [newId, setNewId] = useState('');
  const [busy, setBusy] = useState(false);
  const preset = PROVIDER_PRESETS[provider.preset];
  const suggestions = preset.suggestedModels.filter((id) => !provider.models.some((m) => m.id === id));

  const fetchModels = async () => {
    setFetching(true);
    try {
      const models = await call('providers:fetchModels', provider.id);
      upsertProviderLocal({ ...provider, models, modelsFetchedAt: Date.now() });
      await reloadSettings();
    } catch (err) {
      toast('error', '', toErrorInfo(err));
    } finally {
      setFetching(false);
    }
  };

  const saveManual = async (manual: ModelInfo[]) => {
    setBusy(true);
    try {
      const saved = await call('providers:save', {
        id: provider.id,
        preset: provider.preset,
        ...(provider.preset === 'custom' ? { kind: provider.kind } : {}),
        name: provider.name,
        baseUrl: provider.baseUrl,
        toolMode: provider.toolMode,
        contextLength: provider.contextLength,
        models: manual,
      });
      upsertProviderLocal(saved);
    } catch (err) {
      toast('error', '', toErrorInfo(err));
    } finally {
      setBusy(false);
    }
  };

  const manual = provider.models.filter((m) => m.source !== 'fetched');

  const addModel = async (id: string) => {
    const trimmed = id.trim();
    if (!trimmed || provider.models.some((m) => m.id === trimmed)) return;
    await saveManual([...manual, { id: trimmed, source: 'manual' }]);
    setNewId('');
  };

  return (
    <div className="models-editor" data-testid="models-editor">
      <div className="models-header">
        <h3 className="section-title">{t('providers.models')}</h3>
        <Button size="sm" icon={<RefreshCw size={13} />} loading={fetching} onClick={() => void fetchModels()} data-testid="provider-fetch-models">
          {fetching ? t('providers.fetching') : t('providers.fetchModels')}
        </Button>
      </div>
      {provider.models.length === 0 ? (
        <div className="muted-row">{t('providers.noModels')}</div>
      ) : (
        <ul className="model-list">
          {provider.models.map((m) => {
            const ref = { providerId: provider.id, modelId: m.id };
            const isDefault = sameModel(ref, defaultModel);
            return (
              <li key={m.id} className="model-row" data-testid="provider-model" data-model-id={m.id}>
                <span className="model-id mono" title={m.id}>
                  {m.label && m.label !== m.id ? `${m.label} ` : ''}
                  <span className={m.label && m.label !== m.id ? 'muted' : ''}>{m.id}</span>
                </span>
                {m.contextWindow ? <span className="badge">{t('providers.contextWindow', { tokens: formatTokens(m.contextWindow) })}</span> : null}
                <span className="badge badge-muted">{t(`providers.source.${m.source}`)}</span>
                <span className="model-spacer" />
                <IconButton
                  size="sm"
                  label={isDefault ? t('providers.isDefault') : t('providers.setDefault')}
                  aria-pressed={isDefault}
                  className={isDefault ? 'is-default' : ''}
                  onClick={() => !isDefault && void updateSettings({ defaultModel: ref })}
                  data-testid="model-set-default"
                >
                  <Star size={14} fill={isDefault ? 'currentColor' : 'none'} />
                </IconButton>
                {m.source !== 'fetched' && (
                  <IconButton
                    size="sm"
                    label={t('providers.removeModel')}
                    disabled={busy}
                    onClick={() => void saveManual(manual.filter((x) => x.id !== m.id))}
                    data-testid="model-remove"
                  >
                    <X size={14} />
                  </IconButton>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {suggestions.length > 0 && (
        <div className="suggestions">
          {suggestions.map((id) => (
            <button key={id} type="button" className="chip-btn" onClick={() => void addModel(id)} disabled={busy}>
              <Plus size={12} aria-hidden="true" />
              <span className="mono">{id}</span>
            </button>
          ))}
        </div>
      )}
      <form
        className="add-model"
        onSubmit={(e) => {
          e.preventDefault();
          void addModel(newId);
        }}
      >
        <input
          className="input mono"
          value={newId}
          placeholder={t('providers.modelIdPlaceholder')}
          aria-label={t('providers.addModel')}
          onChange={(e) => setNewId(e.target.value)}
          spellCheck={false}
          data-testid="provider-model-input"
        />
        <Button type="submit" size="md" icon={<Plus size={14} />} disabled={!newId.trim() || busy} data-testid="provider-model-add">
          {t('providers.addModel')}
        </Button>
      </form>
    </div>
  );
}
