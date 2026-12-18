import { useId, useState } from 'react';
import { emailSchema, MAX_INVITES_PER_REQUEST, organizationNameSchema } from '../../shared/contracts/company';
import type { UiState } from '../../shared/contracts/ipc';
import { formatTime, t } from '../i18n';
import { BackLink } from './AppDetail';
import { commitEmails, EmailChips } from './EmailChips';
import { Landscape } from './Illustrations';

const api = () => window.cybertaiga;

export function OrgSetup({ state, onBack, onCreated }: { state: UiState; onBack: () => void; onCreated: () => void }) {
  const nameId = useId();
  const emailId = useId();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [invites, setInvites] = useState<string[]>([]);
  const [draft, setDraft] = useState('');
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [errors, setErrors] = useState<{ name?: string; email?: string }>({});
  const owner = state.company.owner;
  const busy = owner.state === 'creating';

  // An address typed but not yet turned into a chip still counts.
  const pending = commitEmails(invites, draft);
  const count = pending.list.length;

  const submit = async (withInvites: boolean) => {
    const n = organizationNameSchema.safeParse(name);
    const e = emailSchema.safeParse(email);
    const next = { ...(n.success ? {} : { name: t.company.setup.nameRequired }), ...(e.success ? {} : { email: t.company.setup.emailInvalid }) };
    setErrors(next);
    let list: string[] = [];
    if (withInvites) {
      if (pending.invalid) return setInviteError(t.company.setup.inviteInvalid(pending.invalid));
      if (pending.list.length > MAX_INVITES_PER_REQUEST) return setInviteError(t.company.setup.tooMany(MAX_INVITES_PER_REQUEST));
      list = pending.list;
    }
    if (!n.success || !e.success) return;
    const r = await api().createOrganization({ name: n.data, ownerEmail: e.data, inviteEmails: list.filter((x) => x !== e.data) });
    if (r.ok) onCreated();
  };

  return (
    <section className="page org-setup" aria-labelledby="setup-title">
      <BackLink label={t.backToWelcome} onClick={onBack} />
      <h1 id="setup-title">{t.company.setup.title}</h1>
      {owner.error && (
        <p className="notice warn" role="alert">
          {t.company.errors[owner.error]}
        </p>
      )}
      <form
        className="setup-grid"
        noValidate
        onSubmit={(ev) => {
          ev.preventDefault();
          void submit(true);
        }}
      >
        <div className="setup-left">
          <div className="card">
            <label htmlFor={nameId} className="field-label">
              {t.company.setup.nameLabel}
            </label>
            <input
              id={nameId}
              className="text-input"
              maxLength={120}
              autoComplete="organization"
              value={name}
              aria-invalid={errors.name ? true : undefined}
              aria-describedby={errors.name ? `${nameId}-err` : undefined}
              onChange={(ev) => setName(ev.target.value)}
            />
            {errors.name && (
              <p id={`${nameId}-err`} className="field-error">
                {errors.name}
              </p>
            )}
            <label htmlFor={emailId} className="field-label">
              {t.company.setup.emailLabel}
            </label>
            <input
              id={emailId}
              className="text-input"
              type="email"
              maxLength={254}
              autoComplete="email"
              spellCheck={false}
              value={email}
              aria-invalid={errors.email ? true : undefined}
              aria-describedby={`${emailId}-hint${errors.email ? ` ${emailId}-err` : ''}`}
              onChange={(ev) => setEmail(ev.target.value)}
            />
            {errors.email && (
              <p id={`${emailId}-err`} className="field-error">
                {errors.email}
              </p>
            )}
            <p id={`${emailId}-hint`} className="muted small">
              {t.company.setup.emailHint}
            </p>
          </div>
          <Landscape variant="corner" className="setup-landscape" />
        </div>
        <fieldset className="card invite-card">
          <legend className="visually-hidden">{t.company.setup.inviteTitle}</legend>
          <h2 aria-hidden="true">{t.company.setup.inviteTitle}</h2>
          <p className="field-label">{t.company.setup.inviteLabel}</p>
          <EmailChips
            emails={invites}
            draft={draft}
            error={inviteError}
            onError={setInviteError}
            onChange={(list, d) => {
              setInvites(list);
              setDraft(d);
            }}
          />
          <p className="small">{t.company.setup.employeesChoose}</p>
          <button type="submit" className="primary wide" disabled={busy}>
            {busy ? t.company.setup.creating : t.company.setup.create(count)}
          </button>
          <p className="center">
            <button type="button" className="link-button" disabled={busy} onClick={() => void submit(false)}>
              {t.company.setup.later}
            </button>
          </p>
        </fieldset>
      </form>
    </section>
  );
}

function OwnerPanel({ state, onDone }: { state: UiState; onDone: () => void }) {
  const o = state.company.owner;
  const [invites, setInvites] = useState<string[]>([]);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const pending = commitEmails(invites, draft);
  const fresh = pending.list.filter((e) => !o.invited.includes(e));
  const send = async () => {
    if (pending.invalid) return setError(t.company.setup.inviteInvalid(pending.invalid));
    if (fresh.length === 0) return;
    if (fresh.length > MAX_INVITES_PER_REQUEST) return setError(t.company.setup.tooMany(MAX_INVITES_PER_REQUEST));
    const r = await api().inviteToOrganization(fresh);
    if (r.ok) {
      setInvites([]);
      setDraft('');
      setError(null);
    }
  };
  return (
    <section className="card owner-panel" aria-labelledby="owner-title">
      <h2 id="owner-title">{t.company.owner.created(o.organizationName ?? '')}</h2>
      <p>{t.company.owner.confirm(o.ownerEmail ?? '')}</p>
      <p className="muted small">{t.company.owner.invitesAfterConfirm}</p>
      {o.error && (
        <p className="notice warn" role="alert">
          {t.company.errors[o.error]}
        </p>
      )}
      <h3>{t.company.owner.invitedTitle}</h3>
      {o.invited.length === 0 ? (
        <p className="muted">{t.company.owner.noneInvited}</p>
      ) : (
        <ul className="chips static">
          {o.invited.map((e) => (
            <li key={e} className="chip">
              {e}
            </li>
          ))}
        </ul>
      )}
      {o.canInvite ? (
        <>
          <h3>{t.company.owner.inviteMoreTitle}</h3>
          <EmailChips
            emails={invites}
            draft={draft}
            error={error}
            onError={setError}
            onChange={(list, d) => {
              setInvites(list);
              setDraft(d);
            }}
          />
          <p>
            <button type="button" className="primary" disabled={o.state === 'inviting' || fresh.length === 0} onClick={() => void send()}>
              {o.state === 'inviting' ? t.company.owner.sending : t.company.owner.sendInvites(fresh.length)}
            </button>
          </p>
        </>
      ) : (
        <p className="muted">{t.company.owner.sessionEnded}</p>
      )}
      <p className="muted small">{t.company.owner.ownerJoinHint}</p>
      <p>
        <button
          type="button"
          className="outline"
          onClick={() => {
            void api().endOrganizationSetup();
            onDone();
          }}
        >
          {t.company.owner.done}
        </button>
      </p>
    </section>
  );
}

function JoinPanel({ state, onSetUp }: { state: UiState; onSetUp: () => void }) {
  const id = useId();
  const [code, setCode] = useState('');
  const m = state.company.member;
  const busy = m.state === 'joining';
  return (
    <section className="card join-panel" aria-labelledby="join-title">
      <h2 id="join-title">{t.company.join.title}</h2>
      <p>{t.company.join.intro}</p>
      {m.error && (
        <p className="notice warn" role="alert">
          {t.company.errors[m.error]} {t.company.personalStillWorks}
        </p>
      )}
      <form
        className="join-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (code.trim()) void api().joinOrganization(code).then((r) => r.ok && setCode(''));
        }}
      >
        <label htmlFor={id} className="field-label">
          {t.company.join.codeLabel}
        </label>
        <div className="inline-field">
          <input
            id={id}
            className="text-input code-input"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={32}
            placeholder="ABCDE-12345"
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          <button type="submit" className="primary" disabled={busy || !code.trim()}>
            {busy ? t.company.join.joining : t.company.join.button}
          </button>
        </div>
      </form>
      {state.company.owner.state === 'idle' && (
        <p className="small">
          <button type="button" className="link-button" onClick={onSetUp}>
            {t.company.join.setUpInstead}
          </button>
        </p>
      )}
    </section>
  );
}

function MemberPanel({ state }: { state: UiState }) {
  const m = state.company.member;
  const p = state.summaryPreview;
  return (
    <section className="card member-panel" aria-labelledby="member-title">
      <h2 id="member-title">{t.company.member.connected(m.organizationName ?? '')}</h2>
      <p className="muted small">{t.company.member.sessionNote}</p>
      <h3 id="summary-title">{t.company.previewTitle}</h3>
      {!p ? (
        <p>{t.company.noScan}</p>
      ) : (
        <>
          <p className="muted">{t.company.previewIntro}</p>
          <dl className="facts">
            <div className="fact-row"><dt>{t.company.fields.scannedAt}</dt><dd>{formatTime(p.scannedAt)}</dd></div>
            <div className="fact-row"><dt>{t.company.fields.assessedAt}</dt><dd>{p.assessedAt ? formatTime(p.assessedAt) : t.company.never}</dd></div>
            <div className="fact-row"><dt>{t.company.fields.coverage}</dt><dd>{t.company.coverageValue[p.coverage]}</dd></div>
            <div className="fact-row"><dt>{t.company.fields.appsChecked}</dt><dd>{p.appsChecked}</dd></div>
            <div className="fact-row"><dt>{t.company.fields.appsNeedingAction}</dt><dd>{p.appsNeedingAction}</dd></div>
            <div className="fact-row"><dt>{t.company.fields.appsUnassessed}</dt><dd>{p.appsUnassessed}</dd></div>
          </dl>
        </>
      )}
      {m.lastShare && (
        <p role="status" className={'failed' in m.lastShare ? 'notice warn' : 'notice ok'}>
          {'failed' in m.lastShare ? t.company.shareFailed : t.company.shared[m.lastShare.disposition]}
        </p>
      )}
      <div className="button-row">
        {p && (
          <button type="button" className="primary" disabled={state.phase !== 'idle'} onClick={() => void api().shareSummary()}>
            {t.company.share}
          </button>
        )}
        <button type="button" className="outline" onClick={() => void api().leaveOrganization()}>
          {t.company.member.leave}
        </button>
      </div>
    </section>
  );
}

export function Organization({ state, onSetUp, onDone }: { state: UiState; onSetUp: () => void; onDone: () => void }) {
  const c = state.company;
  return (
    <section className="page organization" aria-labelledby="org-title">
      <Landscape className="page-landscape" />
      <h1 id="org-title">{t.company.title}</h1>
      {!c.configured ? (
        <p className="notice">{t.company.notConfigured}</p>
      ) : (
        <div className="stack">
          {(c.owner.state === 'created' || c.owner.state === 'inviting') && <OwnerPanel state={state} onDone={onDone} />}
          {c.member.state === 'joined' ? <MemberPanel state={state} /> : <JoinPanel state={state} onSetUp={onSetUp} />}
        </div>
      )}
    </section>
  );
}
