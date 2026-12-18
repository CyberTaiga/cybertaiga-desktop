import type { AppView, UiState } from '../../shared/contracts/ipc';
import { formatFriendly, formatTime, plural, t } from '../i18n';
import { CheckBadge, Landscape, StatusShape, type StatusKind } from './Illustrations';
import { appStatus, historicalNote } from './status';

const api = () => window.cybertaiga;

export type Nav = {
  toApp: (id: string) => void;
  toHowTo: (id: string) => void;
  toOrganization: () => void;
  toApps: () => void;
};

/** Apps needing action split by urgency, from the priority the service assigned. */
export function isUrgent(a: AppView): boolean {
  return a.assessment.kind === 'assessed' && (a.assessment.priority === 'urgent' || a.assessment.priority === 'security_update');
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

function Tile({ kind, count }: { kind: StatusKind; count: number }) {
  return (
    <li className={`tile tile-${kind}`}>
      <span className="tile-symbol">
        <StatusShape kind={kind} size={72} />
        <span className="tile-count">{count}</span>
      </span>
      <span className="tile-label">{t.tiles[kind]}</span>
    </li>
  );
}

function ActionRow({ app, nav }: { app: AppView; nav: Nav }) {
  const status = appStatus(app);
  const hist = historicalNote(app);
  return (
    <li className="app-row">
      <span className="app-row-shape">
        <StatusShape kind={isUrgent(app) ? 'now' : 'routine'} size={26} />
      </span>
      <div className="app-row-main">
        <button type="button" className="link-button app-name" onClick={() => nav.toApp(app.id)}>
          {app.name}
        </button>
        <span className="app-row-status">{status.label}</span>
        {hist && <span className="muted small"> · {hist}</span>}
      </div>
      <button type="button" className="link-button" onClick={() => nav.toHowTo(app.id)}>
        {t.results.howToUpdate}
        <span className="visually-hidden">: {app.name}</span>
      </button>
    </li>
  );
}

export function Results({ state, nav }: { state: UiState; nav: Nav }) {
  const c = state.counts;
  const urgent = state.actions.filter(isUrgent).length;
  return (
    <section aria-labelledby="results-title" className="results page">
      <Landscape className="page-landscape" />
      <div className="page-head">
        <div>
          <h1 id="results-title">{t.results.title}</h1>
          <p className="page-sub">
            {t.results.thisComputer} · {t.results.lastChecked(formatFriendly(state.lastScanAt))}
          </p>
        </div>
        <button type="button" className="outline" onClick={() => void api().startScan()}>
          {t.scanAgain}
        </button>
      </div>

      {state.resolved.length > 0 && (
        <section className="resolved-banner" aria-labelledby="resolved-title">
          <CheckBadge />
          <div>
            <h2 id="resolved-title">
              {state.resolved.length === 1 ? t.results.resolvedOne(state.resolved[0]!.name) : t.results.resolvedMany(state.resolved.length)}
            </h2>
            <p>{t.results.resolvedLead}</p>
            {state.resolved.length > 1 && (
              <ul className="plain-list">
                {state.resolved.map((r) => (
                  <li key={`${r.name}-${r.toVersion}`}>{t.resolvedItem(r.name)}</li>
                ))}
              </ul>
            )}
          </div>
        </section>
      )}

      {state.saveFailed && <p className="notice warn" role="alert">{t.notSaved}</p>}
      {!state.catalogueConfigured && <p className="notice">{t.catalogueNotConfigured}</p>}
      {state.lookupOutcome === 'failed' && <p className="notice warn">{t.lookupFailed}</p>}
      {state.lookupOutcome === 'partial' && <p className="notice warn">{t.lookupPartial(state.lookupBatchesFailed)}</p>}
      {state.lastScanCoverage === 'partial' && <p className="notice">{t.partialScan}</p>}

      <ul className="tiles" aria-label={t.results.title}>
        <Tile kind="current" count={Math.max(0, c.appsChecked - c.appsNeedingAction)} />
        <Tile kind="now" count={urgent} />
        <Tile kind="routine" count={state.actions.length - urgent} />
        <Tile kind="unchecked" count={c.appsUnassessed} />
      </ul>

      <div className="coverage-line">
        <div>
          <p>{t.coverageLine.ofTotal(c.appsChecked, c.apps)}</p>
          <p className="muted small">
            {c.appsUnassessed > 0 && <>{plural(t.coverageLine.unassessed, c.appsUnassessed)} </>}
            {state.lastAssessedAt ? t.lastAssessed(formatTime(state.lastAssessedAt)) : t.neverAssessed}
          </p>
        </div>
        <div className="coverage-links">
          <button type="button" className="link-button" onClick={nav.toApps}>
            {t.results.seeAllApps}
          </button>
          <button type="button" className="link-button" onClick={nav.toOrganization}>
            {t.results.shareSummary}
          </button>
        </div>
      </div>

      <h2 id="actions-title" className="section-title">
        {headline(state)}
      </h2>
      {state.actions.length > 0 && (
        <ul className="app-list" aria-labelledby="actions-title">
          {state.actions.map((a) => (
            <ActionRow key={a.id} app={a} nav={nav} />
          ))}
        </ul>
      )}

      {c.appsPending > 0 && (
        <div className="pending">
          <button type="button" className="outline" onClick={() => void api().refreshPending()}>
            {plural(t.pendingButton, c.appsPending)}
          </button>
          <p className="muted small">{t.pendingExplain}</p>
        </div>
      )}

      {state.removed.length > 0 && (
        <section aria-labelledby="removed-title" className="removed">
          <h2 id="removed-title" className="section-title">
            {t.removedTitle}
          </h2>
          <ul className="plain-list">
            {state.removed.map((r) => (
              <li key={r.name + r.at}>{r.name}</li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

export function Scanning({ state }: { state: UiState }) {
  const stage = state.phase === 'reading' ? t.stage.reading : state.phase === 'checking' ? t.stage.checking : t.stage.saving;
  return (
    <section className="scanning page" aria-labelledby="scan-stage" aria-busy="true">
      <div className="spinner" aria-hidden="true" />
      <h1 id="scan-stage">{stage}</h1>
      {state.scanProgress && state.phase === 'checking' && (
        <p className="muted">{t.stage.batches(state.scanProgress.batchesDone, state.scanProgress.batchesTotal)}</p>
      )}
      {state.phase !== 'saving' && (
        <button type="button" className="outline" onClick={() => void api().cancelScan()}>
          {t.cancel}
        </button>
      )}
      {state.hasHistory && <p className="muted small">{t.lastScan(formatTime(state.lastScanAt))}</p>}
    </section>
  );
}
