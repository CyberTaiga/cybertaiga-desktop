import { useState } from 'react';
import type { AppView, UiState } from '../../shared/contracts/ipc';
import { formatTime, plural, t } from '../i18n';
import { appStatus, historicalNote, reasonSentence } from './status';

const api = () => window.cybertaiga;

function ActionCard({ app }: { app: AppView }) {
  const [open, setOpen] = useState(false);
  const status = appStatus(app);
  const stepsId = `steps-${app.id}`;
  const hist = historicalNote(app);
  return (
    <li className={`action-card tone-${status.tone}`}>
      <div className="action-head">
        <h3>{app.name}</h3>
        <span className={`badge tone-${status.tone}`}>{status.label}</span>
      </div>
      {reasonSentence(app) && <p className="reason">{reasonSentence(app)}</p>}
      {hist && <p className="muted small">{hist}</p>}
      <button type="button" className="link-button" aria-expanded={open} aria-controls={stepsId} onClick={() => setOpen(!open)}>
        {open ? t.hideSteps : t.showSteps}
      </button>
      {open && (
        <div id={stepsId} className="steps">
          {/* Server text is rendered inertly as plain text. */}
          <p className="instructions">{app.instructions ?? t.noInstructions}</p>
          {app.hasVendorLink && (
            <p>
              <button type="button" onClick={() => void api().openLink({ kind: 'vendor', observationId: app.id })}>
                {t.openVendor}
              </button>{' '}
              <span className="muted small">{t.opensInBrowser}</span>
            </p>
          )}
          <p className="muted">{t.updateHowTo}</p>
        </div>
      )}
    </li>
  );
}

function headline(s: UiState): string {
  if (s.counts.appsNeedingAction > 0) return plural(t.headline.needsAction, s.counts.appsNeedingAction);
  // A failed or unavailable online check is never summarized as "no updates", even if older results exist.
  if (s.counts.appsChecked === 0 || s.lookupOutcome === 'failed' || s.lookupOutcome === 'not_configured') {
    return t.headline.nothingChecked;
  }
  // Never "everything is up to date": unknown or failed checks are called out separately.
  if (s.counts.appsUnassessed === 0 && s.lastScanCoverage === 'complete' && s.lookupOutcome === 'complete') {
    return t.headline.noneFoundAllChecked;
  }
  return t.headline.noneFoundSomeUnchecked;
}

export function Results({ state, onShowShared }: { state: UiState; onShowShared: () => void }) {
  const busy = state.phase !== 'idle';
  if (!state.hasHistory && !busy) {
    return (
      <section className="hero" aria-labelledby="hero-title">
        <h1 id="hero-title">{t.appName}</h1>
        <p className="lead">{t.intro}</p>
        <button type="button" className="primary big" onClick={() => void api().startScan()} disabled={!!state.storeProblem}>
          {t.scanButton}
        </button>
        <p>
          <button type="button" className="link-button" onClick={onShowShared}>
            {t.whatGetsShared}
          </button>
        </p>
        <p className="muted">{t.companyOptional}</p>
      </section>
    );
  }
  if (busy) {
    const stage = state.phase === 'reading' ? t.stage.reading : state.phase === 'checking' ? t.stage.checking : t.stage.saving;
    return (
      <section className="scanning" aria-labelledby="scan-stage" aria-busy="true">
        <h1 id="scan-stage">{stage}</h1>
        <div className="spinner" aria-hidden="true" />
        {state.scanProgress && state.phase === 'checking' && (
          <p className="muted">{t.stage.batches(state.scanProgress.batchesDone, state.scanProgress.batchesTotal)}</p>
        )}
        {state.phase !== 'saving' && (
          <button type="button" className="secondary" onClick={() => void api().cancelScan()}>
            {t.cancel}
          </button>
        )}
        {state.hasHistory && <p className="muted small">{t.lastScan(formatTime(state.lastScanAt))}</p>}
      </section>
    );
  }
  const c = state.counts;
  return (
    <section aria-labelledby="results-title" className="results">
      <h1 id="results-title">{headline(state)}</h1>
      {state.saveFailed && <p className="notice warn" role="alert">{t.notSaved}</p>}
      {!state.catalogueConfigured && <p className="notice">{t.catalogueNotConfigured}</p>}
      {state.lookupOutcome === 'failed' && <p className="notice warn">{t.lookupFailed}</p>}
      {state.lookupOutcome === 'partial' && <p className="notice warn">{t.lookupPartial(state.lookupBatchesFailed)}</p>}
      {state.lastScanCoverage === 'partial' && <p className="notice">{t.partialScan}</p>}

      {state.actions.length > 0 && (
        <ul className="actions" aria-label={plural(t.headline.needsAction, state.actions.length)}>
          {state.actions.map((a) => (
            <ActionCard key={a.id} app={a} />
          ))}
        </ul>
      )}

      <div className="coverage-line">
        <p>
          <strong>
            {plural(t.coverageLine.checked, c.appsChecked)}
            {c.appsUnassessed > 0 && <> {plural(t.coverageLine.unassessed, c.appsUnassessed)}</>}
          </strong>
        </p>
        <p className="muted small">
          {t.lastScan(formatTime(state.lastScanAt))} · {state.lastAssessedAt ? t.lastAssessed(formatTime(state.lastAssessedAt)) : t.neverAssessed}
        </p>
      </div>

      <div className="button-row">
        <button type="button" className="primary" onClick={() => void api().startScan()}>
          {t.scanAgain}
        </button>
        {c.appsPending > 0 && (
          <button type="button" className="secondary" onClick={() => void api().refreshPending()}>
            {plural(t.pendingButton, c.appsPending)}
          </button>
        )}
      </div>
      {c.appsPending > 0 && <p className="muted small">{t.pendingExplain}</p>}

      {state.resolved.length > 0 && (
        <section aria-labelledby="resolved-title" className="resolved">
          <h2 id="resolved-title">{t.resolvedTitle}</h2>
          <ul>
            {state.resolved.map((r) => (
              <li key={`${r.name}-${r.toVersion}`}>✓ {t.resolvedItem(r.name)}</li>
            ))}
          </ul>
        </section>
      )}
      {state.removed.length > 0 && (
        <section aria-labelledby="removed-title" className="removed">
          <h2 id="removed-title">{t.removedTitle}</h2>
          <ul>
            {state.removed.map((r) => (
              <li key={r.name + r.at}>{r.name}</li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}
