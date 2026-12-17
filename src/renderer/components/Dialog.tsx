import { useEffect, useRef, type ReactNode } from 'react';
import { t } from '../i18n';

/** Accessible modal built on <dialog>: focus is trapped by the browser, Escape closes. */
export function Dialog(props: { title: string; open: boolean; onClose: () => void; children: ReactNode; actions?: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (props.open && !d.open) d.showModal();
    if (!props.open && d.open) d.close();
  }, [props.open]);
  return (
    <dialog ref={ref} className="dialog" aria-labelledby="dialog-title" onClose={props.onClose}>
      <h2 id="dialog-title">{props.title}</h2>
      <div className="dialog-body">{props.children}</div>
      <div className="dialog-actions">
        {props.actions}
        <button type="button" className="secondary" onClick={props.onClose}>
          {t.close}
        </button>
      </div>
    </dialog>
  );
}
