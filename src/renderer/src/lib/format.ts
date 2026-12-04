import type { Language } from '@shared/types';

/** Last path segment of a Windows or POSIX path. */
export function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  const idx = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
  return idx === -1 ? trimmed : trimmed.slice(idx + 1) || trimmed;
}

/** Compact token count: 950, 12.3K, 1.2M. */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, '')}K`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

/** "5 min ago" style (localized via `t`), falling back to a numeric date for older items. */
export function relativeTime(
  ts: number,
  lang: Language,
  t: (key: 'common.justNow' | 'time.minutesAgo' | 'time.hoursAgo' | 'time.daysAgo', params?: { n: number }) => string,
  now = Date.now(),
): string {
  const abs = Math.max(0, Math.round((now - ts) / 1000));
  if (abs < 60) return t('common.justNow');
  if (abs < 3600) return t('time.minutesAgo', { n: Math.round(abs / 60) });
  if (abs < 86_400) return t('time.hoursAgo', { n: Math.round(abs / 3600) });
  if (abs < 7 * 86_400) return t('time.daysAgo', { n: Math.round(abs / 86_400) });
  const d = new Date(ts);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return lang === 'ka' ? `${dd}.${mm}.${d.getFullYear()}` : d.toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
}

export function formatSeconds(ms: number): string {
  const s = ms / 1000;
  return s < 10 ? s.toFixed(1) : String(Math.round(s));
}

export function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export function isHttpUrl(value: string): boolean {
  return /^https?:\/\/[^\s]+$/i.test(value.trim());
}
