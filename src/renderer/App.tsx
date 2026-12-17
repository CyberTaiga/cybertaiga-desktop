import { useEffect, useRef, useState } from 'react';
import type { UiState } from '../shared/contracts/ipc';
import { Apps } from './components/Apps';
import { Company } from './components/Company';
import { Coverage } from './components/Coverage';
import { Dialog } from './components/Dialog';
import { Privacy, SharedExplanation } from './components/Privacy';
import { Results } from './components/Results';
import { t } from './i18n';

type View = 'results' | 'apps' | 'coverage' | 'privacy' | 'company';
const VIEWS: View[] = ['results', 'apps', 'coverage', 'privacy', 'company'];

function StoreProblem({ problem }: { problem: NonNullable<UiState['storeProblem']> }) {
  return (
    <div className="notice warn" role="alert">
      <p>{t.store[problem]}</p>
      {problem !== 'unsafe_path' && (
        <>
          <p>{t.store.resetExplain}</p>
          <button type="button" className="secondary" onClick={() => void window.cybertaiga.resetStore()}>
            {t.store.resetButton}
          </button>
        </>
      )}
    </div>
  );
}

export function App() {
  const [state, setState] = useState<UiState | null>(null);
  const [view, setView] = useState<View>('results');
  const [sharedOpen, setSharedOpen] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const lastEventAt = useRef<string | undefined>(undefined);
  const mainRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const off = window.cybertaiga.onState(setState);
    void window.cybertaiga.getState().then(setState);
    return off;
  }, []);

  // Accessible status announcements for scan outcomes and stage changes.
  useEffect(() => {
    if (!state) return;
    if (state.lastEvent && state.lastEvent.at !== lastEventAt.current) {
      lastEventAt.current = state.lastEvent.at;
      setAnnouncement(t.events[state.lastEvent.kind]);
    } else if (state.phase === 'reading') setAnnouncement(t.stage.reading);
    else if (state.phase === 'checking') setAnnouncement(t.stage.checking);
  }, [state?.lastEvent?.at, state?.phase]);

  const go = (v: View) => {
    setView(v);
    requestAnimationFrame(() => mainRef.current?.focus());
  };

  const openShared = () => {
    setSharedOpen(true);
    void window.cybertaiga.markDisclosureSeen();
  };

  if (!state) return <div className="loading" aria-busy="true" />;

  return (
    <div className="app">
      <header className="topbar">
        <span className="brand">{t.appName}</span>
        <nav aria-label={t.appName}>
          <ul>
            {VIEWS.map((v) => (
              <li key={v}>
                <button type="button" className="nav-button" aria-current={view === v ? 'page' : undefined} onClick={() => go(v)}>
                  {t.nav[v]}
                </button>
              </li>
            ))}
          </ul>
        </nav>
      </header>
      {state.mockMode && <div className="banner mock">{t.mockBanner}</div>}
      <main ref={mainRef} tabIndex={-1}>
        {state.storeProblem && <StoreProblem problem={state.storeProblem} />}
        {view === 'results' && <Results state={state} onShowShared={openShared} />}
        {view === 'apps' && <Apps state={state} />}
        {view === 'coverage' && <Coverage state={state} />}
        {view === 'privacy' && <Privacy state={state} />}
        {view === 'company' && <Company state={state} />}
      </main>
      <div className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
      {state.lastEvent && view === 'results' && state.phase === 'idle' && (
        <p className="toast" aria-hidden="true">
          {t.events[state.lastEvent.kind]}
        </p>
      )}
      <Dialog title={t.whatGetsShared} open={sharedOpen} onClose={() => setSharedOpen(false)}>
        <SharedExplanation />
      </Dialog>
    </div>
  );
}
