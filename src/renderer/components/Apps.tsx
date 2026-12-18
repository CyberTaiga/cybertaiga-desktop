import { useState } from 'react';
import type { UiState } from '../../shared/contracts/ipc';
import { plural, t } from '../i18n';
import { StatusShape } from './Illustrations';
import { appStatus, statusKind } from './status';

export function Apps({ state, onOpen }: { state: UiState; onOpen: (id: string) => void }) {
  const [showComponents, setShowComponents] = useState(false);
  const list = showComponents ? [...state.apps, ...state.components] : state.apps;
  return (
    <section className="page" aria-labelledby="apps-title">
      <h1 id="apps-title">{t.apps.title}</h1>
      {list.length === 0 ? (
        <p>{t.apps.empty}</p>
      ) : (
        <div className="table-wrap">
          <table className="apps-table">
            <thead>
              <tr>
                <th scope="col">{t.apps.columns.name}</th>
                <th scope="col">{t.apps.columns.status}</th>
                <th scope="col">{t.apps.columns.version}</th>
                <th scope="col">{t.apps.columns.source}</th>
              </tr>
            </thead>
            <tbody>
              {list.map((a) => {
                const s = appStatus(a);
                return (
                  <tr key={a.id}>
                    <th scope="row">
                      <button type="button" className="link-button app-name" onClick={() => onOpen(a.id)}>
                        {a.name}
                      </button>
                    </th>
                    <td>
                      <span className="status-cell">
                        <StatusShape kind={statusKind(a)} size={16} />
                        {s.label}
                      </span>
                    </td>
                    <td className="mono">{a.version ?? '—'}</td>
                    <td>{t.sources[a.sourceId] ?? a.sourceId}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {state.counts.components > 0 && (
        <button type="button" className="outline" onClick={() => setShowComponents(!showComponents)}>
          {showComponents ? t.apps.hideComponents : plural(t.apps.showComponents, state.counts.components)}
        </button>
      )}
    </section>
  );
}
