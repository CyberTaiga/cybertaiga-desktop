import type { UiState } from '../../shared/contracts/ipc';
import { formatTime, t } from '../i18n';

const api = () => window.cybertaiga;

export function Company({ state }: { state: UiState }) {
  const c = state.company;
  const p = state.summaryPreview;
  return (
    <section aria-labelledby="company-title">
      <h1 id="company-title">{t.company.title}</h1>
      <p>{t.company.intro}</p>
      {c.state === 'not_configured' && <p className="notice">{t.company.notConfigured}</p>}
      {c.error && (
        <p className="notice warn" role="alert">
          {t.company.errors[c.error]} {t.company.personalStillWorks}
        </p>
      )}
      {(c.state === 'disconnected' || c.state === 'error') && (
        <button type="button" className="primary" onClick={() => void api().companyConnect()}>
          {t.company.connect}
        </button>
      )}
      {c.state === 'starting' && <p aria-live="polite">{t.company.starting}</p>}
      {c.state === 'pairing' && (
        <div className="pairing">
          <p>{t.company.codeIntro}</p>
          <p className="code" aria-label={c.displayCode?.split('').join(' ')}>
            {c.displayCode}
          </p>
          <div className="button-row">
            <button type="button" className="primary" onClick={() => void api().openLink({ kind: 'pairing' })}>
              {t.company.openPage}
            </button>
            <button type="button" className="secondary" onClick={() => void api().companyCancelPairing()}>
              {t.company.cancelPairing}
            </button>
          </div>
          <p className="muted" aria-live="polite">
            {t.company.waiting}
          </p>
        </div>
      )}
      {c.state === 'connected' && (
        <>
          <p>
            <strong>{t.company.connected(c.companyName ?? '')}</strong> <span className="muted">{t.company.sessionNote}</span>
          </p>
          <section aria-labelledby="summary-title" className="preview-box">
            <h2 id="summary-title">{t.company.previewTitle}</h2>
            {!p ? (
              <p>{t.company.noScan}</p>
            ) : (
              <>
                <p className="muted">{t.company.previewIntro}</p>
                <dl>
                  <div className="detail-row"><dt>{t.company.fields.scannedAt}</dt><dd>{formatTime(p.scannedAt)}</dd></div>
                  <div className="detail-row"><dt>{t.company.fields.assessedAt}</dt><dd>{p.assessedAt ? formatTime(p.assessedAt) : t.company.never}</dd></div>
                  <div className="detail-row"><dt>{t.company.fields.coverage}</dt><dd>{t.company.coverageValue[p.coverage]}</dd></div>
                  <div className="detail-row"><dt>{t.company.fields.appsChecked}</dt><dd>{p.appsChecked}</dd></div>
                  <div className="detail-row"><dt>{t.company.fields.appsNeedingAction}</dt><dd>{p.appsNeedingAction}</dd></div>
                  <div className="detail-row"><dt>{t.company.fields.appsUnassessed}</dt><dd>{p.appsUnassessed}</dd></div>
                </dl>
                <button type="button" className="primary" disabled={state.phase !== 'idle'} onClick={() => void api().shareSummary()}>
                  {t.company.share}
                </button>
              </>
            )}
          </section>
          {c.lastShare && (
            <p role="status" className={'failed' in c.lastShare ? 'notice warn' : 'notice'}>
              {'failed' in c.lastShare ? t.company.shareFailed : t.company.shared[c.lastShare.disposition]}
            </p>
          )}
          <button type="button" className="secondary" onClick={() => void api().companyDisconnect()}>
            {t.company.disconnect}
          </button>
        </>
      )}
    </section>
  );
}
