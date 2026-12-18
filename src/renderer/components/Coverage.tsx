import type { UiState } from '../../shared/contracts/ipc';
import { formatTime, plural, t } from '../i18n';

export function Coverage({ state }: { state: UiState }) {
  // Sources that simply don't exist on this computer are not listed as gaps.
  const sources = state.sources.filter((s) => !(s.status === 'unavailable' && s.reasons.every((r) => r === 'not_present')));
  return (
    <section className="page" aria-labelledby="coverage-title">
      <h1 id="coverage-title">{t.coverage.title}</h1>
      <p>{t.coverage.intro}</p>
      {sources.length > 0 && (
        <div className="table-wrap"><table className="apps-table">
          <thead>
            <tr>
              <th scope="col">{t.coverage.columns.source}</th>
              <th scope="col">{t.coverage.columns.status}</th>
              <th scope="col">{t.coverage.columns.apps}</th>
              <th scope="col">{t.coverage.columns.lastComplete}</th>
            </tr>
          </thead>
          <tbody>
            {sources.map((s) => (
              <tr key={s.sourceId}>
                <th scope="row">{t.sources[s.sourceId] ?? s.sourceId}</th>
                <td>
                  <span className={`badge tone-${s.status === 'complete' ? 'ok' : 'warn'}`}>{t.coverage.statusLabel[s.status]}</span>
                  {s.reasons.length > 0 && <div className="muted small">{s.reasons.map((r) => t.reasons[r] ?? r).join('; ')}</div>}
                </td>
                <td>
                  {s.observationCount}
                  {s.staleCount > 0 && <div className="muted small">{plural(t.coverage.stale, s.staleCount)}</div>}
                </td>
                <td>{formatTime(s.lastCompleteAt) || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
      <h2>{t.coverage.gapsTitle}</h2>
      <p>{t.coverage.gaps[state.platform]}</p>
      <h2>{t.coverage.protectionTitle}</h2>
      <p>{state.confinement.enforced ? t.coverage.protectionOn(state.confinement.detail) : t.coverage.protectionOff(state.confinement.detail)}</p>
    </section>
  );
}
