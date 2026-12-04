import { describe, expect, it } from 'vitest';
import { en } from './en';
import { interpolate, languageFromLocale, translate, translatePlural } from './index';
import { ka } from './ka';

describe('i18n', () => {
  it('has the same keys in every language and no empty strings', () => {
    expect(Object.keys(ka).sort()).toEqual(Object.keys(en).sort());
    for (const [key, value] of Object.entries(ka)) expect(value, key).not.toBe('');
  });

  it('keeps placeholders consistent between languages', () => {
    const names = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      expect(names(ka[key]), key).toEqual(names(en[key]));
    }
  });

  it('interpolates params', () => {
    expect(interpolate('a {x} b {y} {z}', { x: 1, y: 'two' })).toBe('a 1 b two {z}');
    expect(translate('en', 'about.version', { version: '1.2.3' })).toBe('Version 1.2.3');
    expect(translate('ka', 'about.version', { version: '1.2.3' })).toBe('ვერსია 1.2.3');
  });

  it('pluralizes', () => {
    expect(translatePlural('en', 'tool.files', 1)).toBe('1 file');
    expect(translatePlural('en', 'tool.files', 3)).toBe('3 files');
    expect(translatePlural('ka', 'tool.files', 3)).toBe('3 ფაილი');
    expect(translatePlural('ka', 'tool.files', 1)).toBe('1 ფაილი');
  });

  it('maps OS locales', () => {
    expect(languageFromLocale('ka-GE')).toBe('ka');
    expect(languageFromLocale('en-US')).toBe('en');
    expect(languageFromLocale(undefined)).toBe('en');
  });
});
