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
