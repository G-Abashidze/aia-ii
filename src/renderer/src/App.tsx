import { useEffect } from 'react';
import { CircleAlert } from 'lucide-react';
import type { ThemePreference } from '@shared/types';
import { hasBridge } from './api';
import { ChatPane } from './components/chat/ChatPane';
import { Onboarding } from './components/Onboarding';
import { SettingsDialog } from './components/settings/SettingsDialog';
import { Sidebar } from './components/Sidebar';
import { Button, Spinner } from './components/ui/Button';
import { ErrorDetails, Toasts } from './components/ui/Feedback';
import { useLang, useT } from './i18n';
import { boot, useApp } from './store/app';

function useTheme(pref: ThemePreference) {
  useEffect(() => {
    const root = document.documentElement;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      root.dataset.theme = pref === 'system' ? (media.matches ? 'dark' : 'light') : pref;
    };
    apply();
    if (pref !== 'system') return;
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [pref]);
}

export function App() {
  const { t, te } = useT();
  const lang = useLang();
  const phase = useApp((s) => s.phase);
  const bootError = useApp((s) => s.bootError);
  const theme = useApp((s) => s.settings?.theme ?? 'system');
  const onboarded = useApp((s) => s.settings?.onboarded ?? false);
  useTheme(theme);

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

  useEffect(() => {
    void boot();
  }, []);

  if (phase === 'loading') {
    return (
      <div className="splash" data-testid="app-loading">
        <Spinner size={22} label={t('app.loading')} />
      </div>
    );
  }

  if (phase === 'error') {
    return (
      <div className="splash" data-testid="app-error">
        <div className="splash-error">
          <CircleAlert size={22} aria-hidden="true" />
          <h1>{t('app.bootFailed')}</h1>
          <p>{hasBridge() ? (bootError ? te(bootError) : '') : t('app.bridgeMissing')}</p>
          {bootError && <ErrorDetails error={bootError} />}
          <Button variant="primary" onClick={() => void boot()}>
            {t('common.retry')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <>
      {onboarded ? (
        <div className="app-shell" data-testid="app-shell">
          <Sidebar />
          <ChatPane />
        </div>
      ) : (
        <Onboarding />
      )}
      <SettingsDialog />
      <Toasts />
    </>
  );
}
