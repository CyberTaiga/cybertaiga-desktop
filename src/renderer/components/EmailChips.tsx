import { useId, useState } from 'react';
import { emailSchema, MAX_INVITES_PER_REQUEST } from '../../shared/contracts/company';
import { t } from '../i18n';

/** Commits the typed text as chips. Returns the chips plus anything still in the box. */
export function commitEmails(list: string[], text: string): { list: string[]; invalid: string | null } {
  const parts = text.split(/[\s,;]+/).filter(Boolean);
  const next = [...list];
  for (const p of parts) {
    const r = emailSchema.safeParse(p);
    if (!r.success) return { list: next, invalid: p };
    if (!next.includes(r.data)) next.push(r.data);
  }
  return { list: next, invalid: null };
}

/**
 * Email list as removable chips with a text box. Enter, comma or "Add another email"
 * turns the typed address into a chip. The parent reads `draft` too, so an address typed
 * but not yet added is not silently dropped.
 */
export function EmailChips(props: {
  emails: string[];
  draft: string;
  onChange: (emails: string[], draft: string) => void;
  error: string | null;
  onError: (e: string | null) => void;
}) {
  const id = useId();
  const [focusInput, setFocusInput] = useState(false);
  const add = () => {
    const { list, invalid } = commitEmails(props.emails, props.draft);
    if (list.length > MAX_INVITES_PER_REQUEST) return props.onError(t.company.setup.tooMany(MAX_INVITES_PER_REQUEST));
    props.onError(invalid ? t.company.setup.inviteInvalid(invalid) : null);
    props.onChange(list, invalid ?? '');
    setFocusInput(true);
  };
  return (
    <div className="chips-field">
      {props.emails.length > 0 && (
        <ul className="chips">
          {props.emails.map((e) => (
            <li key={e} className="chip">
              <span>{e}</span>
              <button
                type="button"
                className="chip-remove"
                aria-label={t.company.setup.remove(e)}
                onClick={() => props.onChange(props.emails.filter((x) => x !== e), props.draft)}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <label htmlFor={id} className="visually-hidden">
        {t.company.setup.inviteInputLabel}
      </label>
      <input
        id={id}
        type="email"
        className="text-input"
        autoComplete="off"
        spellCheck={false}
        placeholder="name@example.com"
        value={props.draft}
        aria-invalid={props.error ? true : undefined}
        ref={(el) => {
          if (el && focusInput) {
            el.focus();
            setFocusInput(false);
          }
        }}
        onChange={(e) => props.onChange(props.emails, e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault();
            if (props.draft.trim()) add();
          }
        }}
      />
      <button type="button" className="link-button add-email" onClick={() => (props.draft.trim() ? add() : setFocusInput(true))}>
        <span aria-hidden="true">+ </span>
        {t.company.setup.addAnother}
      </button>
      {props.error && (
        <p className="field-error" role="alert">
          {props.error}
        </p>
      )}
    </div>
  );
}
