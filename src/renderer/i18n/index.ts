import { en, type Messages, type Plural } from './en';

const catalogs: Record<string, Messages> = { en };

/** Selects the locale resource. fr-CA will be registered here when translated. */
export function messagesFor(locale: string): Messages {
  return catalogs[locale] ?? catalogs[locale.split('-')[0] ?? 'en'] ?? en;
}

export const locale = typeof navigator !== 'undefined' ? navigator.language : 'en-CA';
export const t: Messages = messagesFor(locale);

const rules = new Intl.PluralRules(locale);
export function plural(p: Plural, n: number): string {
  const form = rules.select(n) === 'one' ? p.one : p.other;
  return form.replace('{n}', new Intl.NumberFormat(locale).format(n));
}

const dateFmt = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
/** Stored times are UTC ISO strings; display in local time. */
export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : dateFmt.format(d);
}

const timeFmt = new Intl.DateTimeFormat(locale, { timeStyle: 'short' });
const dayFmt = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' });
/** "today at 2:33 PM", "yesterday at …", otherwise "Dec 3, 2026, 2:33 PM". */
export function formatFriendly(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const day = (x: Date) => dayFmt.format(x);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (day(d) === day(now)) return t.when.today(timeFmt.format(d));
  if (day(d) === day(yesterday)) return t.when.yesterday(timeFmt.format(d));
  return dateFmt.format(d);
}
