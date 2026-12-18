import { useState } from 'react';
import type { LookupPreview, UiState } from '../../shared/contracts/ipc';
import { t } from '../i18n';
import { Dialog } from './Dialog';

const api = () => window.cybertaiga;

export function SharedExplanation() {
  return (
    <>
      <p>{t.privacy.shared}</p>
      <p>{t.privacy.notShared}</p>
      <p>{t.privacy.noBackground}</p>
      <p>{t.privacy.organization}</p>
    </>
  );
}

export function Privacy({ state }: { state: UiState }) {
  const [preview, setPreview] = useState<LookupPreview | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  return (
    <section className="page" aria-labelledby="privacy-title">
      <h1 id="privacy-title">{t.privacy.title}</h1>
      <SharedExplanation />
      <p>
        <button type="button" className="outline" onClick={() => void api().previewLookup().then(setPreview)}>
          {t.privacy.previewButton}
        </button>
      </p>
      {preview && (
        <section aria-labelledby="preview-title" className="preview-box">
          <h2 id="preview-title">{t.privacy.previewTitle}</h2>
          {preview.items.length === 0 ? (
            <p>{t.privacy.previewEmpty}</p>
          ) : (
            <>
              <p className="muted">{t.privacy.previewMeta(preview.items.length, preview.batches, preview.keptLocal)}</p>
              {preview.endpoint && <p className="muted small">{t.privacy.previewEndpoint(preview.endpoint)}</p>}
              <pre className="preview" tabIndex={0}>
                {JSON.stringify(preview.items, null, 2)}
              </pre>
            </>
          )}
        </section>
      )}
      <p className="muted">{t.privacy.storeLocation}</p>
      <p>
        <button type="button" className="danger" onClick={() => setConfirmClear(true)} disabled={!state.hasHistory && !state.disclosureSeen}>
          {t.privacy.clearButton}
        </button>
      </p>
      <Dialog
        title={t.privacy.clearTitle}
        open={confirmClear}
        onClose={() => setConfirmClear(false)}
        actions={
          <button
            type="button"
            className="danger"
            onClick={() => {
              void api().clearData();
              setConfirmClear(false);
            }}
          >
            {t.privacy.clearConfirm}
          </button>
        }
      >
        <p>{t.privacy.clearBody}</p>
      </Dialog>
    </section>
  );
}
