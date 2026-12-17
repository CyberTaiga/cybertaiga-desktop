import type { AppView } from '../../shared/contracts/ipc';
import { formatTime, t } from '../i18n';

export type Tone = 'urgent' | 'warn' | 'ok' | 'muted';

/** Text label + tone for an app. Colour is never the only signal: the label carries the meaning. */
export function appStatus(a: AppView): { label: string; tone: Tone } {
  if (a.stale) return { label: t.status.stale, tone: 'muted' };
  const s = a.assessment;
  if (s.kind === 'assessed') {
    if (a.needsAction) {
      return { label: t.priority[s.priority], tone: s.priority === 'urgent' || s.priority === 'security_update' ? 'urgent' : 'warn' };
    }
    if (s.updateStatus === 'current') return { label: t.status.current, tone: 'ok' };
    return { label: t.status.lookup_failed, tone: 'muted' };
  }
  return { label: t.status[s.reason] ?? t.status.not_checked_yet, tone: 'muted' };
}

export function reasonSentence(a: AppView): string {
  if (a.summary) return a.summary;
  if (a.assessment.kind === 'assessed') return t.reasonFallback[a.assessment.priority];
  return '';
}

export function historicalNote(a: AppView): string | null {
  const s = a.assessment;
  if ((s.kind === 'assessed' && s.historical) || (s.kind === 'not_assessed' && s.historical && s.checkedAt)) {
    return t.historical(formatTime(s.checkedAt));
  }
  return null;
}
