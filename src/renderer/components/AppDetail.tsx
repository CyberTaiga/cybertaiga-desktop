import { useState } from 'react';
import type { AppView, ItemLookupPreview, UiState } from '../../shared/contracts/ipc';
import { formatTime, t } from '../i18n';
import { Dialog } from './Dialog';
import { ArrowLeft, Landscape, MonitorScene, StatusShape } from './Illustrations';
import { appStatus, historicalNote, instructionSteps, reasonSentence, statusKind } from './status';

const api = () => window.cybertaiga;

export function BackLink({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="link-button back-link" onClick={onClick}>
      <ArrowLeft />
      {label}
    </button>
  );
}

function why(app: AppView): string {
  const r = reasonSentence(app);
  if (r) return r;
  if (app.assessment.kind === 'assessed' && !app.needsAction && app.assessment.updateStatus === 'current') return t.detail.noAction;
  return t.detail.notChecked;
}

export function AppDetail({ app, onBack, onHowTo }: { app: AppView; onBack: () => void; onHowTo: () => void }) {
  const [consent, setConsent] = useState<ItemLookupPreview | null>(null);
  const status = appStatus(app);
  const kind = statusKind(app);
  const hist = historicalNote(app);
  const a = app.assessment;
  const rows: [string, string | undefined][] = [
    [t.details.publisher, app.publisher],
    [t.details.version, app.version ?? t.status.version_unknown],
    [t.details.minimumFixed, app.minimumFixedVersion],
    [t.details.latest, app.latestApplicableVersion],
    [t.details.build, app.buildVersion],
    [t.details.arch, app.architecture],
    [t.details.channel, app.channel],
    [t.details.source, t.sources[app.sourceId] ?? app.sourceId],
    [t.details.identity, app.publicId ? `${app.publicId.namespace}: ${app.publicId.id}` : t.details.identityNone],
    [t.details.provenance, t.provenance[app.provenanceBasis] ?? t.provenance['other']],
    [t.details.lastSeen, formatTime(app.lastSeenAt)],
    [t.details.checkedAt, 'checkedAt' in a ? formatTime(a.checkedAt) : undefined],
    [t.details.evidenceCheckedAt, formatTime(app.evidenceCheckedAt)],
  ];
  return (
    <section className="page app-detail" aria-labelledby="app-title">
      <Landscape className="page-landscape" />
      <BackLink label={t.backToResults} onClick={onBack} />
      <div className="app-title-row">
        <StatusShape kind={kind} size={52} />
        <h1 id="app-title">{app.name}</h1>
        <span className={`pill pill-${kind}`}>{kind === 'now' || kind === 'routine' ? t.tiles[kind] : status.label}</span>
      </div>
      <div className="two-col">
        <section className="card" aria-labelledby="why-title">
          <h2 id="why-title">{t.detail.whyTitle}</h2>
          <p>{why(app)}</p>
          {app.needsAction && <p className="muted small">{status.label}</p>}
          {hist && <p className="muted small">{hist}</p>}
          {app.needsAction && (
            <p>
              <button type="button" className="link-button strong" onClick={onHowTo}>
                {t.detail.howTo(app.name)}
              </button>
            </p>
          )}
          {app.provenance === 'unverified' && app.kind === 'app' && !app.stale && (
            <p>
              <button type="button" className="outline" onClick={() => void api().previewItemLookup(app.id).then(setConsent)}>
                {t.details.checkOnce}
              </button>
            </p>
          )}
        </section>
        <section className="card" aria-labelledby="facts-title">
          <h2 id="facts-title">{t.detail.detailsTitle}</h2>
          <dl className="facts">
            {rows
              .filter(([, v]) => v)
              .map(([k, v]) => (
                <div key={k} className="fact-row">
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
          </dl>
          {app.hasEvidenceLink && (
            <p>
              <button type="button" className="link-button" onClick={() => void api().openLink({ kind: 'evidence', observationId: app.id })}>
                {t.details.evidenceLink}
              </button>{' '}
              <span className="muted small">{t.opensInBrowser}</span>
            </p>
          )}
        </section>
      </div>
      <Dialog
        title={consent ? t.consent.title(consent.name) : ''}
        open={consent !== null}
        onClose={() => setConsent(null)}
        actions={
          consent?.item ? (
            <button
              type="button"
              className="primary"
              onClick={() => {
                void api().checkItemOnce(consent.observationId);
                setConsent(null);
              }}
            >
              {t.consent.confirm}
            </button>
          ) : undefined
        }
      >
        {consent?.item ? (
          <>
            <p>{t.consent.body}</p>
            <pre className="preview">{JSON.stringify(consent.item, null, 2)}</pre>
          </>
        ) : (
          <p>{t.consent.notPossible}</p>
        )}
      </Dialog>
    </section>
  );
}

export function HowTo({ app, state, onBack, onScan }: { app: AppView; state: UiState; onBack: () => void; onScan: () => void }) {
  // Server text is rendered inertly as plain text, one step per line.
  const steps = app.instructions ? instructionSteps(app.instructions) : [];
  return (
    <section className="page howto" aria-labelledby="howto-title">
      <BackLink label={t.backToResults} onClick={onBack} />
      <h1 id="howto-title">{t.howto.title(app.name)}</h1>
      <p className="page-sub">{t.howto.foundIn(t.sources[app.sourceId] ?? app.sourceId)}</p>
      <div className="howto-grid">
        <section className="card steps-card" aria-labelledby="steps-title">
          <h2 id="steps-title" className="card-band">
            {t.howto.stepsTitle}
          </h2>
          <div className="card-body">
            {steps.length > 1 ? (
              <ol className="steps-list">
                {steps.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ol>
            ) : (
              <p className="instructions">{steps[0] ?? t.noInstructions}</p>
            )}
            <p className="muted small">{t.howto.youUpdate}</p>
            {app.hasVendorLink && (
              <>
                <hr />
                <p>
                  <button type="button" className="link-button" onClick={() => void api().openLink({ kind: 'vendor', observationId: app.id })}>
                    {t.howto.viewPublisher}
                  </button>{' '}
                  <span className="muted small">{t.opensInBrowser}</span>
                </p>
              </>
            )}
          </div>
        </section>
        <aside className="finished-panel" aria-labelledby="finished-title">
          <MonitorScene className="finished-ill" />
          <h2 id="finished-title">{t.howto.finished}</h2>
          <button type="button" className="primary wide" disabled={state.phase !== 'idle' || !!state.storeProblem} onClick={onScan}>
            {t.checkAgain}
          </button>
        </aside>
      </div>
    </section>
  );
}
