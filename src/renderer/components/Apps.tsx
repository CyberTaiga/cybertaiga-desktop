import { useState } from 'react';
import type { AppView, ItemLookupPreview, UiState } from '../../shared/contracts/ipc';
import { formatTime, plural, t } from '../i18n';
import { Dialog } from './Dialog';
import { appStatus } from './status';

const api = () => window.cybertaiga;

function Details({ app, onCheckOnce }: { app: AppView; onCheckOnce: (a: AppView) => void }) {
  const a = app.assessment;
  const rows: [string, string | undefined][] = [
    [t.details.publisher, app.publisher],
    [t.details.version, app.version ?? t.status.version_unknown],
    [t.details.build, app.buildVersion],
    [t.details.arch, app.architecture],
    [t.details.channel, app.channel],
    [t.details.source, t.sources[app.sourceId] ?? app.sourceId],
    [t.details.lastSeen, formatTime(app.lastSeenAt)],
    [t.details.identity, app.publicId ? `${app.publicId.namespace}: ${app.publicId.id}` : t.details.identityNone],
    [t.details.provenance, t.provenance[app.provenanceBasis] ?? t.provenance['other']],
    [t.details.latest, app.latestApplicableVersion],
    [t.details.minimumFixed, app.minimumFixedVersion],
    [t.details.checkedAt, 'checkedAt' in a ? formatTime(a.checkedAt) : undefined],
    [t.details.evidenceCheckedAt, formatTime(app.evidenceCheckedAt)],
  ];
  return (
    <div className="details">
      <dl>
        {rows
          .filter(([, v]) => v)
          .map(([k, v]) => (
            <div key={k} className="detail-row">
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
      </dl>
      {app.summary && <p>{app.summary}</p>}
      {app.hasEvidenceLink && (
        <button type="button" className="link-button" onClick={() => void api().openLink({ kind: 'evidence', observationId: app.id })}>
          {t.details.evidenceLink} {t.opensInBrowser}
        </button>
      )}
      {app.provenance === 'unverified' && app.kind === 'app' && !app.stale && (
        <p>
          <button type="button" className="secondary" onClick={() => onCheckOnce(app)}>
            {t.details.checkOnce}
          </button>
        </p>
      )}
    </div>
  );
}

function Row({ app, onCheckOnce }: { app: AppView; onCheckOnce: (a: AppView) => void }) {
  const [open, setOpen] = useState(false);
  const s = appStatus(app);
  return (
    <>
      <tr>
        <th scope="row">{app.name}</th>
        <td>
          <span className={`badge tone-${s.tone}`}>{s.label}</span>
        </td>
        <td className="mono">{app.version ?? '—'}</td>
        <td>{t.sources[app.sourceId] ?? app.sourceId}</td>
        <td>
          <button type="button" className="link-button" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? t.apps.hideDetails : t.apps.details}
            <span className="visually-hidden">: {app.name}</span>
          </button>
        </td>
      </tr>
      {open && (
        <tr className="details-row">
          <td colSpan={5}>
            <Details app={app} onCheckOnce={onCheckOnce} />
          </td>
        </tr>
      )}
    </>
  );
}

export function Apps({ state }: { state: UiState }) {
  const [showComponents, setShowComponents] = useState(false);
  const [consent, setConsent] = useState<ItemLookupPreview | null>(null);
  const list = showComponents ? [...state.apps, ...state.components] : state.apps;
  const openConsent = async (a: AppView) => setConsent(await api().previewItemLookup(a.id));
  return (
    <section aria-labelledby="apps-title">
      <h1 id="apps-title">{t.apps.title}</h1>
      {list.length === 0 ? (
        <p>{t.apps.empty}</p>
      ) : (
        <table className="apps-table">
          <thead>
            <tr>
              <th scope="col">{t.apps.columns.name}</th>
              <th scope="col">{t.apps.columns.status}</th>
              <th scope="col">{t.apps.columns.version}</th>
              <th scope="col">{t.apps.columns.source}</th>
              <th scope="col">
                <span className="visually-hidden">{t.apps.details}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {list.map((a) => (
              <Row key={a.id} app={a} onCheckOnce={(x) => void openConsent(x)} />
            ))}
          </tbody>
        </table>
      )}
      {state.counts.components > 0 && (
        <button type="button" className="secondary" onClick={() => setShowComponents(!showComponents)}>
          {showComponents ? t.apps.hideComponents : plural(t.apps.showComponents, state.counts.components)}
        </button>
      )}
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
