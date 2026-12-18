import { useEffect, useRef, useState, type ReactElement } from 'react';
import type { UiState } from '../shared/contracts/ipc';
import { AppDetail, HowTo } from './components/AppDetail';
import { Apps } from './components/Apps';
import { Coverage } from './components/Coverage';
import { Dialog } from './components/Dialog';
import { Organization, OrgSetup } from './components/Organization';
import { Privacy, SharedExplanation } from './components/Privacy';
import { Results, Scanning, type Nav } from './components/Results';
import { Welcome } from './components/Welcome';
import { t } from './i18n';

type Route =
  | { v: 'home' }
  | { v: 'apps' }
  | { v: 'coverage' }
  | { v: 'privacy' }
  | { v: 'company'; signIn?: boolean }
  | { v: 'setup' }
  | { v: 'app'; id: string }
  | { v: 'howto'; id: string };

type NavKey = 'results' | 'apps' | 'coverage' | 'privacy' | 'company';
const NAV: { key: NavKey; route: Route }[] = [
  { key: 'results', route: { v: 'home' } },
  { key: 'apps', route: { v: 'apps' } },
  { key: 'coverage', route: { v: 'coverage' } },
  { key: 'privacy', route: { v: 'privacy' } },
  { key: 'company', route: { v: 'company' } },
];

function navKeyOf(r: Route): NavKey | null {
  if (r.v === 'home' || r.v === 'app' || r.v === 'howto') return 'results';
  if (r.v === 'setup') return 'company';
  return r.v;
}

function StoreProblem({ problem }: { problem: NonNullable<UiState['storeProblem']> }) {
  return (
    <div className="notice warn" role="alert">
      <p>{t.store[problem]}</p>
      {problem !== 'unsafe_path' && (
        <>
          <p>{t.store.resetExplain}</p>
          <button type="button" className="outline" onClick={() => void window.cybertaiga.resetStore()}>
            {t.store.resetButton}
          </button>
        </>
      )}
    </div>
  );
}

export function App() {
  const [state, setState] = useState<UiState | null>(null);
  const [route, setRoute] = useState<Route>({ v: 'home' });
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

  const go = (r: Route) => {
    setRoute(r);
    window.scrollTo(0, 0);
    requestAnimationFrame(() => mainRef.current?.focus());
  };

  const openShared = () => {
    setSharedOpen(true);
    void window.cybertaiga.markDisclosureSeen();
  };

  if (!state) return <div className="loading" aria-busy="true" />;

  const busy = state.phase !== 'idle';
  const nav: Nav = {
    toApp: (id) => go({ v: 'app', id }),
    toHowTo: (id) => go({ v: 'howto', id }),
    toOrganization: () => go({ v: 'company' }),
    toApps: () => go({ v: 'apps' }),
  };
  const findApp = (id: string) => state.apps.find((a) => a.id === id) ?? state.components.find((a) => a.id === id);
  const current = navKeyOf(route);

  let page: ReactElement;
  if (route.v === 'app' || route.v === 'howto') {
    const app = findApp(route.id);
    if (!app || busy) page = busy ? <Scanning state={state} /> : <Results state={state} nav={nav} />;
    else if (route.v === 'app') page = <AppDetail app={app} onBack={() => go({ v: 'home' })} onHowTo={() => go({ v: 'howto', id: app.id })} />;
    else
      page = (
        <HowTo
          app={app}
          state={state}
          onBack={() => go({ v: 'home' })}
          onScan={() => {
            void window.cybertaiga.startScan();
            go({ v: 'home' });
          }}
        />
      );
  } else if (route.v === 'apps') page = <Apps state={state} onOpen={nav.toApp} />;
  else if (route.v === 'coverage') page = <Coverage state={state} />;
  else if (route.v === 'privacy') page = <Privacy state={state} />;
  else if (route.v === 'company') page = <Organization key={route.signIn ? 'sign-in' : 'org'} state={state} signIn={route.signIn} onSetUp={() => go({ v: 'setup' })} />;
  else if (route.v === 'setup')
    page = <OrgSetup state={state} onBack={() => go({ v: 'home' })} onCreated={() => go({ v: 'company' })} onSignIn={() => go({ v: 'company', signIn: true })} />;
  else if (busy) page = <Scanning state={state} />;
  else if (!state.hasHistory)
    page = <Welcome state={state} onSetUp={() => go({ v: 'setup' })} onJoin={() => go({ v: 'company' })} onShowShared={openShared} />;
  else page = <Results state={state} nav={nav} />;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          {/* Logo slot: intentionally empty until the CyberTaiga logo is ready. */}
          <span className="logo-slot" aria-hidden="true" />
          <span className="brand-name">{t.appName}</span>
          {state.mockMode && (
            <span className="sample-tag" title={t.sampleResultsDetail}>
              {t.sampleResults}
              <span className="visually-hidden">: {t.sampleResultsDetail}</span>
            </span>
          )}
        </div>
        <nav aria-label={t.appName}>
          <ul>
            {NAV.map(({ key, route: r }) => (
              <li key={key}>
                <button type="button" className="nav-button" aria-current={current === key ? 'page' : undefined} onClick={() => go(r)}>
                  {t.nav[key]}
                </button>
              </li>
            ))}
          </ul>
        </nav>
      </header>
      <main ref={mainRef} tabIndex={-1}>
        {state.storeProblem && <StoreProblem problem={state.storeProblem} />}
        {page}
      </main>
      <div className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
      {state.lastEvent && route.v === 'home' && !busy && (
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
