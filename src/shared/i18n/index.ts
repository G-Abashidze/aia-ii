import type { Language } from '../types';
import { en, type MessageKey } from './en';
import { ka } from './ka';

export type { MessageKey } from './en';
export type TranslateParams = Record<string, string | number>;

export const LANGUAGES: readonly Language[] = ['ka', 'en'];

const dictionaries: Record<Language, Record<MessageKey, string>> = { en, ka };

/** Replaces `{name}` placeholders; unknown placeholders are left as they are. */
export function interpolate(template: string, params?: TranslateParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

export function translate(lang: Language, key: MessageKey, params?: TranslateParams): string {
  const template = dictionaries[lang][key] ?? en[key] ?? key;
  return interpolate(template, params);
}

/** Keys that have `.one` / `.other` plural forms, without the suffix. */
export type PluralBase = {
  [K in MessageKey]: K extends `${infer B}.one` ? (`${B}.other` extends MessageKey ? B : never) : never;
}[MessageKey];

/** Plural category for a count. Georgian uses one form after numerals, English one/other. */
export function pluralCategory(lang: Language, count: number): 'one' | 'other' {
  if (lang === 'ka') return 'other';
  return Math.abs(count) === 1 ? 'one' : 'other';
}

/** Picks `${base}.one` or `${base}.other` and fills `{count}` (plus any params). */
export function translatePlural(lang: Language, base: PluralBase, count: number, params?: TranslateParams): string {
  const key = `${base}.${pluralCategory(lang, count)}` as MessageKey;
  return translate(lang, key, { count, ...params });
}

/** Best UI language for an OS locale such as "ka-GE". */
export function languageFromLocale(locale: string | null | undefined): Language {
  return locale && locale.toLowerCase().startsWith('ka') ? 'ka' : 'en';
}
