import type { UiState } from '../../shared/contracts/ipc';
import { t } from '../i18n';
import { LaptopScene, PeopleScene } from './Illustrations';

const api = () => window.cybertaiga;

export function Welcome({ state, onSetUp, onJoin, onShowShared }: { state: UiState; onSetUp: () => void; onJoin: () => void; onShowShared: () => void }) {
  return (
    <section className="page welcome" aria-labelledby="welcome-title">
      <h1 id="welcome-title" className="display">
        {t.welcome.title}
      </h1>
      <p className="page-sub lead">{t.welcome.lead}</p>
      <div className="choice-grid">
        <section className="choice choice-scan" aria-labelledby="choice-scan-title">
          <LaptopScene className="choice-ill" />
          <div className="choice-text">
            <h2 id="choice-scan-title">{t.welcome.checkTitle}</h2>
            <p>{t.intro}</p>
            <button type="button" className="primary" onClick={() => void api().startScan()} disabled={!!state.storeProblem}>
              {t.scanButton}
            </button>
          </div>
        </section>
        <section className="choice" aria-labelledby="choice-org-title">
          <PeopleScene className="choice-ill" />
          <div className="choice-text">
            <h2 id="choice-org-title">{t.welcome.orgTitle}</h2>
            <p>{t.welcome.orgBody}</p>
            <button type="button" className="outline" onClick={onSetUp} disabled={!state.company.configured}>
              {t.welcome.orgButton}
            </button>
          </div>
        </section>
      </div>
      <p className="welcome-links">
        <button type="button" className="link-button" onClick={onShowShared}>
          {t.whatGetsShared}
        </button>
        {state.company.configured && (
          <span>
            {t.welcome.haveCode}{' '}
            <button type="button" className="link-button" onClick={onJoin}>
              {t.welcome.joinLink}
            </button>
          </span>
        )}
      </p>
      {!state.company.configured && <p className="muted small center">{t.company.notConfigured}</p>}
    </section>
  );
}
