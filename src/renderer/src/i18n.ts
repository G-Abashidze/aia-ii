import { useMemo } from 'react';
import {
  languageFromLocale,
  translate,
  translatePlural,
  type MessageKey,
  type PluralBase,
  type TranslateParams,
} from '@shared/i18n';
import { PROVIDER_PRESETS } from '@shared/presets';
import type { ErrorCode, ErrorInfo, Language, ProviderPresetId } from '@shared/types';
import { useApp } from './store/app';

/** Compile-time guarantee that every ErrorCode has a localized message. */
export const ERROR_KEYS_COMPLETE: `error.${ErrorCode}` extends MessageKey ? true : false = true;

export function useLang(): Language {
  const lang = useApp((s) => s.settings?.language);
  const locale = useApp((s) => s.appInfo?.locale);
  return lang ?? languageFromLocale(locale ?? navigator.language);
}

export interface Translator {
  lang: Language;
  t: (key: MessageKey, params?: TranslateParams) => string;
  tn: (base: PluralBase, count: number, params?: TranslateParams) => string;
  /** Localized, friendly message for an error code. */
  te: (error: ErrorInfo) => string;
  /** Locale-aware number formatting. */
  num: (n: number) => string;
}

export function makeTranslator(lang: Language): Translator {
  const nf = new Intl.NumberFormat(lang === 'ka' ? 'ka-GE' : 'en-US');
  return {
    lang,
    t: (key, params) => translate(lang, key, params),
    tn: (base, count, params) => translatePlural(lang, base, count, params),
    te: (error) => translate(lang, `error.${error.code}` as MessageKey),
    num: (n) => nf.format(n),
  };
}

/** Display name of a provider preset ("Custom" is the only translated one; the rest are brands). */
export function presetName(id: ProviderPresetId, t: Translator['t']): string {
  return id === 'custom' ? t('providers.customPreset') : PROVIDER_PRESETS[id].name;
}

export function useT(): Translator {
  const lang = useLang();
  return useMemo(() => makeTranslator(lang), [lang]);
}
