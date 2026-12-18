import { useEffect, useId, useState, type ReactElement } from 'react';
import { emailSchema, MAX_INVITES_PER_REQUEST, organizationNameSchema } from '../../shared/contracts/company';
import type { DashboardMemberView, UiState } from '../../shared/contracts/ipc';
import { formatTime, t } from '../i18n';
import { BackLink } from './AppDetail';
import { Dialog } from './Dialog';
import { commitEmails, EmailChips } from './EmailChips';
import { Landscape } from './Illustrations';

const api = () => window.cybertaiga;

export function OrgSetup({ state, onBack, onCreated, onSignIn }: { state: UiState; onBack: () => void; onCreated: () => void; onSignIn: () => void }) {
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
          {t.company.errors[owner.error]}{' '}
          {owner.error === 'organization_exists' && (
            <button type="button" className="link-button" onClick={onSignIn}>
              {t.company.signIn.verify}
            </button>
          )}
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

function OwnerError({ state }: { state: UiState }) {
  const o = state.company.owner;
  return (
    <>
      {o.error && (
        <p className="notice warn" role="alert">
          {t.company.errors[o.error]}
        </p>
      )}
      {o.notice && !o.error && (
        <p className="notice ok" role="status">
          {t.company.owner.notices[o.notice]}
        </p>
      )}
    </>
  );
}

function CodeForm(props: { label: string; button: string; busyLabel: string; busy: boolean; placeholder: string; onSubmit: (code: string) => Promise<{ ok: boolean }> }) {
  const id = useId();
  const [code, setCode] = useState('');
  return (
    <form
      className="join-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (code.trim()) void props.onSubmit(code).then((r) => r.ok && setCode(''));
      }}
    >
      <label htmlFor={id} className="field-label">
        {props.label}
      </label>
      <div className="inline-field">
        <input
          id={id}
          className="text-input code-input"
          autoComplete="one-time-code"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={32}
          placeholder={props.placeholder}
          value={code}
          onChange={(e) => setCode(e.target.value)}
        />
        <button type="submit" className="primary" disabled={props.busy || !code.trim()}>
          {props.busy ? props.busyLabel : props.button}
        </button>
      </div>
    </form>
  );
}

function ConfirmPanel({ state }: { state: UiState }) {
  const o = state.company.owner;
  return (
    <section className="card owner-panel" aria-labelledby="confirm-title">
      <h2 id="confirm-title">{t.company.confirm.title(o.organizationName ?? '')}</h2>
      <p>{t.company.confirm.intro(o.ownerEmail ?? '')}</p>
      <OwnerError state={state} />
      <CodeForm
        label={t.company.confirm.codeLabel}
        button={t.company.confirm.button}
        busyLabel={t.company.confirm.confirming}
        busy={o.busy}
        placeholder="ABCD-1234"
        onSubmit={(c) => api().confirmOwner(c)}
      />
      <div className="button-row">
        <button type="button" className="link-button" disabled={o.busy} onClick={() => void api().resendConfirmation()}>
          {t.company.confirm.resend}
        </button>
      </div>
      <p className="muted small">{t.company.confirm.held}</p>
    </section>
  );
}

function SignInPanel({ state, onBack }: { state: UiState; onBack: () => void }) {
  const o = state.company.owner;
  const id = useId();
  const [email, setEmail] = useState('');
  const [invalid, setInvalid] = useState(false);
  const awaiting = o.state === 'awaiting_sign_in_code';
  return (
    <section className="card owner-panel" aria-labelledby="signin-title">
      <h2 id="signin-title">{t.company.signIn.title}</h2>
      <OwnerError state={state} />
      {awaiting ? (
        <>
          <p>{t.company.signIn.codeIntro(o.signInEmail ?? '')}</p>
          <CodeForm
            label={t.company.signIn.codeLabel}
            button={t.company.signIn.verify}
            busyLabel={t.company.signIn.verifying}
            busy={o.busy}
            placeholder="ABCD-1234"
            onSubmit={(c) => api().verifySignIn(c)}
          />
          <p className="small">
            <button type="button" className="link-button" disabled={o.busy} onClick={() => void api().ownerSignOut()}>
              {t.company.signIn.otherEmail}
            </button>
          </p>
        </>
      ) : (
        <form
          className="join-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            const r = emailSchema.safeParse(email);
            setInvalid(!r.success);
            if (r.success) void api().startSignIn(r.data);
          }}
        >
          <p>{t.company.signIn.emailIntro}</p>
          <label htmlFor={id} className="field-label">
            {t.company.signIn.emailLabel}
          </label>
          <div className="inline-field">
            <input
              id={id}
              className="text-input"
              type="email"
              maxLength={254}
              autoComplete="email"
              spellCheck={false}
              value={email}
              aria-invalid={invalid || undefined}
              onChange={(e) => setEmail(e.target.value)}
            />
            <button type="submit" className="primary" disabled={o.busy || !email.trim()}>
              {o.busy ? t.company.signIn.sending : t.company.signIn.send}
            </button>
          </div>
          {invalid && <p className="field-error">{t.company.setup.emailInvalid}</p>}
          <p className="small">
            <button type="button" className="link-button" onClick={onBack}>
              {t.company.signIn.back}
            </button>
          </p>
        </form>
      )}
    </section>
  );
}

function MemberRow({ m, busy, onRemove }: { m: DashboardMemberView; busy: boolean; onRemove: () => void }) {
  const s = m.summary;
  return (
    <li className="member-row">
      <div>
        <strong>{m.email}</strong> <span className="muted small">{t.company.owner.status[m.status]}</span>
      </div>
      {m.inviteDelivery === 'failed' && (
        <p className="notice warn small" role="note">
          {t.company.owner.deliveryFailed}
        </p>
      )}
      {m.status === 'joined' &&
        (s ? (
          <p className="small">
            {t.company.owner.summaryLine(s.appsChecked, s.appsNeedingAction, s.appsUnassessed)}
            <br />
            <span className="muted">
              {t.company.owner.scannedAt(formatTime(s.scannedAt))}
              {s.coverage === 'partial' ? ` · ${t.company.owner.coveragePartial}` : ''}
            </span>
          </p>
        ) : (
          <p className="muted small">{t.company.owner.noScan}</p>
        ))}
      <div className="button-row">
        {m.status !== 'awaiting_owner_confirmation' && (
          <button type="button" className="outline" disabled={busy} onClick={() => void api().resendInvite(m.memberId)}>
            {t.company.owner.resend}
          </button>
        )}
        <button type="button" className="outline" disabled={busy} onClick={onRemove}>
          {t.company.owner.remove}
        </button>
      </div>
    </li>
  );
}

function OwnerDashboard({ state }: { state: UiState }) {
  const o = state.company.owner;
  const [invites, setInvites] = useState<string[]>([]);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<DashboardMemberView | null>(null);
  const [deleting, setDeleting] = useState(false);
  useEffect(() => {
    void api().refreshDashboard();
  }, []);
  const members = o.dashboard?.members ?? [];
  const pending = commitEmails(invites, draft);
  const send = async () => {
    if (pending.invalid) return setError(t.company.setup.inviteInvalid(pending.invalid));
    if (pending.list.length === 0) return;
    if (pending.list.length > MAX_INVITES_PER_REQUEST) return setError(t.company.setup.tooMany(MAX_INVITES_PER_REQUEST));
    const r = await api().inviteToOrganization(pending.list);
    if (r.ok) {
      setInvites([]);
      setDraft('');
      setError(null);
    }
  };
  return (
    <section className="card owner-panel" aria-labelledby="owner-title">
      <h2 id="owner-title">{t.company.owner.title(o.organizationName ?? '')}</h2>
      {o.ownerEmail && <p className="muted small">{t.company.owner.signedInAs(o.ownerEmail)}</p>}
      <OwnerError state={state} />
      <div className="button-row">
        <button type="button" className="outline" disabled={o.busy} onClick={() => void api().refreshDashboard()}>
          {t.company.owner.refresh}
        </button>
        {o.dashboard && <span className="muted small">{t.company.owner.refreshedAt(formatTime(o.dashboard.refreshedAt))}</span>}
      </div>
      <h3>{t.company.owner.membersTitle}</h3>
      {o.dashboard && <p className="muted small">{t.company.owner.memberLimit(members.length, o.dashboard.memberLimit)}</p>}
      {members.length === 0 ? (
        <p className="muted">{t.company.owner.noMembers}</p>
      ) : (
        <ul className="member-list">
          {members.map((m) => (
            <MemberRow key={m.memberId} m={m} busy={o.busy} onRemove={() => setRemoving(m)} />
          ))}
        </ul>
      )}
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
        <button type="button" className="primary" disabled={o.busy || pending.list.length === 0} onClick={() => void send()}>
          {o.busy ? t.company.owner.sending : t.company.owner.sendInvites(pending.list.length)}
        </button>
      </p>
      <p className="muted small">{t.company.owner.ownerJoinHint}</p>
      <div className="button-row">
        <button type="button" className="outline" onClick={() => void api().ownerSignOut()}>
          {t.company.owner.signOut}
        </button>
        <button type="button" className="danger" disabled={o.busy} onClick={() => setDeleting(true)}>
          {t.company.owner.deleteOrg}
        </button>
      </div>
      <Dialog
        title={removing ? t.company.owner.removeTitle(removing.email) : ''}
        open={removing !== null}
        onClose={() => setRemoving(null)}
        actions={
          <button
            type="button"
            className="danger"
            onClick={() => {
              if (removing) void api().removeMember(removing.memberId);
              setRemoving(null);
            }}
          >
            {t.company.owner.remove}
          </button>
        }
      >
        <p>{t.company.owner.removeBody}</p>
      </Dialog>
      <Dialog
        title={t.company.owner.deleteTitle}
        open={deleting}
        onClose={() => setDeleting(false)}
        actions={
          <button
            type="button"
            className="danger"
            onClick={() => {
              void api().deleteOrganization();
              setDeleting(false);
            }}
          >
            {t.company.owner.deleteOrg}
          </button>
        }
      >
        <p>{t.company.owner.deleteBody}</p>
      </Dialog>
    </section>
  );
}

function JoinPanel({ state, onSetUp, onSignIn }: { state: UiState; onSetUp: () => void; onSignIn: () => void }) {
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
        <>
          <p className="small">
            <button type="button" className="link-button" onClick={onSetUp}>
              {t.company.join.setUpInstead}
            </button>
          </p>
          <p className="small">
            <button type="button" className="link-button" onClick={onSignIn}>
              {t.company.signIn.entry}
            </button>
          </p>
        </>
      )}
    </section>
  );
}

function MemberPanel({ state }: { state: UiState }) {
  const m = state.company.member;
  const p = state.summaryPreview;
  const [leaving, setLeaving] = useState(false);
  return (
    <section className="card member-panel" aria-labelledby="member-title">
      <h2 id="member-title">{t.company.member.connected(m.organizationName ?? '', m.email)}</h2>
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
      {m.error && (
        <p className="notice warn" role="alert">
          {t.company.errors[m.error]}
        </p>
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
        <button type="button" className="outline" disabled={m.state === 'leaving'} onClick={() => setLeaving(true)}>
          {m.state === 'leaving' ? t.company.member.leaving : t.company.member.leave}
        </button>
      </div>
      <Dialog
        title={t.company.member.leaveTitle}
        open={leaving}
        onClose={() => setLeaving(false)}
        actions={
          <button
            type="button"
            className="danger"
            onClick={() => {
              void api().leaveOrganization();
              setLeaving(false);
            }}
          >
            {t.company.member.leave}
          </button>
        }
      >
        <p>{t.company.member.leaveBody}</p>
      </Dialog>
    </section>
  );
}

export function Organization({ state, onSetUp, signIn: signInRequested = false }: { state: UiState; onSetUp: () => void; signIn?: boolean }) {
  const c = state.company;
  const o = c.owner;
  const [signIn, setSignIn] = useState(signInRequested);
  let ownerPanel: ReactElement | null = null;
  if (o.state === 'awaiting_confirmation' || o.state === 'confirming') ownerPanel = <ConfirmPanel state={state} />;
  else if (o.state === 'signed_in') ownerPanel = <OwnerDashboard state={state} />;
  else if (o.state === 'signing_in' || o.state === 'awaiting_sign_in_code' || signIn) ownerPanel = <SignInPanel state={state} onBack={() => setSignIn(false)} />;
  return (
    <section className="page organization" aria-labelledby="org-title">
      <Landscape className="page-landscape" />
      <h1 id="org-title">{t.company.title}</h1>
      {!c.configured ? (
        <p className="notice">{t.company.notConfigured}</p>
      ) : (
        <div className="stack">
          {ownerPanel}
          {c.member.state === 'joined' || c.member.state === 'leaving' ? (
            <MemberPanel state={state} />
          ) : (
            <JoinPanel state={state} onSetUp={onSetUp} onSignIn={() => setSignIn(true)} />
          )}
        </div>
      )}
    </section>
  );
}
