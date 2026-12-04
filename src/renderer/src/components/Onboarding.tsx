import { useState } from 'react';
import { ArrowLeft, CircleCheck, FolderOpen, Languages } from 'lucide-react';
import type { Language } from '@shared/types';
import { presetName, useT } from '../i18n';
import { pickProjectFolder, updateSettings, useApp } from '../store/app';
import { Button } from './ui/Button';
import { PresetPicker, ProviderForm, type PresetChoice } from './settings/ProviderForm';

type Step = 'language' | 'provider' | 'project';
const STEPS: Step[] = ['language', 'provider', 'project'];

export function Onboarding() {
  const { t, lang } = useT();
  const settings = useApp((s) => s.settings);
  const [step, setStep] = useState<Step>('language');
  const [choice, setChoice] = useState<PresetChoice | null>(null);
  const [adding, setAdding] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const index = STEPS.indexOf(step);
  const providers = settings?.providers ?? [];
  const project = settings?.lastProjectPath ?? null;

  const chooseLanguage = (l: Language) => {
    void updateSettings({ language: l });
  };

  const finish = async () => {
    setFinishing(true);
    await updateSettings({ onboarded: true });
    setFinishing(false);
  };

  return (
    <div className="onboarding" data-testid="onboarding">
      <div className="onboarding-card">
        <div className="onboarding-head">
          <span className="brand-mark brand-mark-lg" aria-hidden="true">
            A
          </span>
          <div>
            <h1 className="onboarding-title">{t('onboarding.welcome')}</h1>
            <div className="onboarding-step-label">{t('onboarding.step', { n: index + 1, total: STEPS.length })}</div>
          </div>
        </div>
        <div className="onboarding-progress" aria-hidden="true">
          {STEPS.map((s, i) => (
            <span key={s} className={i <= index ? 'is-done' : ''} />
          ))}
        </div>

        {step === 'language' && (
          <section data-testid="onboarding-step-language" aria-labelledby="ob-lang">
            <h2 id="ob-lang" className="onboarding-h2">
              <Languages size={18} aria-hidden="true" /> {t('onboarding.languageTitle')}
            </h2>
            <p className="onboarding-body">{t('onboarding.languageBody')}</p>
            <div className="lang-cards" role="radiogroup" aria-labelledby="ob-lang">
              {(
                [
                  ['ka', 'ქართული', 'Georgian'],
                  ['en', 'English', 'ინგლისური'],
                ] as const
              ).map(([value, label, sub]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={lang === value}
                  className={`lang-card${lang === value ? ' is-active' : ''}`}
                  onClick={() => chooseLanguage(value)}
                  data-testid={`onboarding-lang-${value}`}
                >
                  <span className="lang-card-label">{label}</span>
                  <span className="lang-card-sub">{sub}</span>
                  {lang === value && <CircleCheck size={16} className="lang-card-check" aria-hidden="true" />}
                </button>
              ))}
            </div>
            <div className="onboarding-actions">
              <span />
              <Button variant="primary" onClick={() => setStep('provider')} data-testid="onboarding-next">
                {t('common.next')}
              </Button>
            </div>
          </section>
        )}

        {step === 'provider' && (
          <section data-testid="onboarding-step-provider" aria-labelledby="ob-provider">
            <h2 id="ob-provider" className="onboarding-h2">
              {t('onboarding.providerTitle')}
            </h2>
            <p className="onboarding-body">{t('onboarding.providerBody')}</p>
            {choice ? (
              <>
                <h3 className="section-title">{t('providers.newTitle', { name: presetName(choice.preset, t) })}</h3>
                <ProviderForm
                  choice={choice}
                  onCancel={() => setChoice(null)}
                  onSaved={() => {
                    setChoice(null);
                    setAdding(false);
                  }}
                />
              </>
            ) : providers.length > 0 && !adding ? (
              <div className="onboarding-ready">
                {providers.map((p) => (
                  <div key={p.id} className="ready-row" data-testid="onboarding-provider-ready">
                    <CircleCheck size={16} aria-hidden="true" />
                    {t('onboarding.providerReady', { name: p.name })}
                  </div>
                ))}
                <Button variant="ghost" size="sm" onClick={() => setAdding(true)}>
                  {t('providers.add')}
                </Button>
              </div>
            ) : (
              <div className="onboarding-scroll">
                <PresetPicker onPick={setChoice} />
              </div>
            )}
            {!choice && (
              <div className="onboarding-actions">
                <Button variant="ghost" icon={<ArrowLeft size={14} />} onClick={() => setStep('language')}>
                  {t('common.back')}
                </Button>
                <Button
                  variant={providers.length > 0 ? 'primary' : 'ghost'}
                  onClick={() => setStep('project')}
                  data-testid="onboarding-next"
                >
                  {providers.length > 0 ? t('common.next') : t('common.skip')}
                </Button>
              </div>
            )}
          </section>
        )}

        {step === 'project' && (
          <section data-testid="onboarding-step-project" aria-labelledby="ob-project">
            <h2 id="ob-project" className="onboarding-h2">
              {t('onboarding.projectTitle')}
            </h2>
            <p className="onboarding-body">{t('onboarding.projectBody')}</p>
            <div className="project-choice">
              <Button icon={<FolderOpen size={16} />} onClick={() => void pickProjectFolder()} data-testid="onboarding-choose-folder">
                {t('onboarding.chooseFolder')}
              </Button>
              {project && (
                <div className="ready-row mono" data-testid="onboarding-project-path">
                  <CircleCheck size={16} aria-hidden="true" />
                  {project}
                </div>
              )}
            </div>
            <div className="onboarding-actions">
              <Button variant="ghost" icon={<ArrowLeft size={14} />} onClick={() => setStep('provider')}>
                {t('common.back')}
              </Button>
              <Button variant="primary" loading={finishing} onClick={() => void finish()} data-testid="onboarding-finish">
                {t('onboarding.finish')}
              </Button>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
