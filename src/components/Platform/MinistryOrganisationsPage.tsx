import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import toast from 'react-hot-toast';
import { AlertTriangle, Info, Plus } from 'lucide-react';
import { Button, Card, Modal, PageHeader, SearchInput, StatusPill, TableScroll } from '../UI';
import type { StatusTone } from '../UI';
import FigbloomLoader from '../UI/FigbloomLoader';
import ConsoleStatRow, { ConsoleStat } from './ConsoleStat';
import { myPlatformRole, roleCan, type PlatformRole } from '../../lib/platformRoles';
import {
  MAX_MINISTRY_REASON, MINISTRY_STATUSES, MINISTRY_STATUS_LABELS, createMinistryOrganisation, fieldErrorsByPath, filterOrganisations,
  listMinistryOrganisations, ministryActions, ministryProblem, ministryTotals, needsReason, setMinistryOrganisationStatus, statusOf,
  type MinistryAction, type MinistryOrganisation, type MinistryOrganisationsList, type MinistryProblem,
} from '../../lib/platformMinistry';

// Figbloom Ministry's organisations: Ministry's own summaries (counts only: churches, leaders, disciples, baptisms,
// missionaries, field phones, records awaiting approval) with the platform's decision for each. Figbloom staff create
// organisations here (New organisation: Ministry creates it, and its director gets in on first sign-in with that email);
// people can also create their own in Ministry. Either way it waits for approval here, as Fleet companies do: approve
// or reject (with a reason) a pending one, suspend (with a reason) or reactivate one, on the Figbloom platform, which
// tells Ministry. Creating and deciding are Owner/Admin (approve_companies); every console role sees the list.

const TONES: Record<string, StatusTone> = {
  pending: 'warning', active: 'success', suspended: 'neutral', rejected: 'danger', archived: 'neutral', unregistered: 'neutral',
};

const LABELS: Record<MinistryAction, string> = { approve: 'Approve', reject: 'Reject', suspend: 'Suspend', reactivate: 'Reactivate' };

const ACTION_TEXT: Record<MinistryAction, string> = {
  approve: 'The organisation can start using Figbloom Ministry.',
  reject: "The organisation won't be able to use Figbloom Ministry. Its director sees the reason you give.",
  suspend: "Suspends the organisation: its people can't use Figbloom Ministry until it is reactivated. Its records are kept.",
  reactivate: 'The organisation can use Figbloom Ministry again, with everything as it was.',
};

const NOT_REGISTERED =
  'Figbloom Ministry sends a new organisation to the Figbloom platform within a minute. It can be approved once it has.';

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const moment = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('en-KE', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
const n = (v: number) => v.toLocaleString('en-KE');
const num = (v: number | null) => (v === null ? '—' : n(v));

type Load = MinistryOrganisationsList | { problem: MinistryProblem; message: string } | null;

const EMPTY_FORM = { name: '', directorName: '', directorEmail: '', country: '' };
type FormField = keyof typeof EMPTY_FORM;
const FORM_FIELDS: { key: FormField; label: string; type: string; max: number; hint?: string }[] = [
  { key: 'name', label: 'Organisation name', type: 'text', max: 200 },
  { key: 'directorName', label: "Director's name", type: 'text', max: 200 },
  { key: 'directorEmail', label: "Director's email", type: 'email', max: 254, hint: 'They sign in to Figbloom Ministry with this email and can then add everyone else.' },
  { key: 'country', label: 'Country code (optional)', type: 'text', max: 2, hint: 'Two letters, e.g. KE. The director can add more countries later.' },
];

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-4 border-t border-border/60 py-1.5 text-xs">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right text-ink">{children}</dd>
    </div>
  );
}

export default function MinistryOrganisationsPage() {
  // undefined while loading; null when not a platform admin
  const [role, setRole] = useState<PlatformRole | null | undefined>(undefined);
  const allowed = role === undefined ? null : role !== null;
  const [load, setLoad] = useState<Load>(null);
  const [status, setStatus] = useState('all');
  const [search, setSearch] = useState('');
  const [viewing, setViewing] = useState<MinistryOrganisation | null>(null);
  const [acting, setActing] = useState<{ organisation: MinistryOrganisation; action: MinistryAction } | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [formErrors, setFormErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    void myPlatformRole().then(setRole);
  }, []);

  const fetchOrganisations = useCallback(async () => {
    setLoad(null);
    try {
      setLoad(await listMinistryOrganisations());
    } catch (err) {
      setLoad({ problem: ministryProblem(err), message: err instanceof Error ? err.message : 'Could not load the Ministry organisations.' });
    }
  }, []);

  useEffect(() => {
    if (allowed) void fetchOrganisations();
  }, [allowed, fetchOrganisations]);

  const list = load && 'organizations' in load ? load : null;
  const organisations = list?.organizations ?? null;
  const platformOk = !list || list.platform.ok;
  const totals = useMemo(() => (organisations ? ministryTotals(organisations) : null), [organisations]);
  const shown = useMemo(() => filterOrganisations(organisations ?? [], { status, search }), [organisations, status, search]);
  const canManage = roleCan(role, 'approve_companies');
  const actionsFor = (o: MinistryOrganisation) => (platformOk && canManage ? ministryActions(o) : []);

  const open = (organisation: MinistryOrganisation, action: MinistryAction) => {
    setReason('');
    setViewing(null);
    setActing({ organisation, action });
  };

  const reasonOk = !acting || !needsReason(acting.action) || reason.trim().length > 0;

  const confirm = async () => {
    if (!acting || !reasonOk || !acting.organisation.organization_id) return;
    setBusy(true);
    try {
      const updated = await setMinistryOrganisationStatus(acting.organisation.organization_id, acting.action, reason);
      const label = MINISTRY_STATUS_LABELS[updated?.status ?? ''] ?? updated?.status ?? 'changed';
      toast.success(`${acting.organisation.name}: ${label.toLowerCase()}. Figbloom Ministry applies it within a minute.`);
      setActing(null);
      if (updated) {
        setLoad((l) => (l && 'organizations' in l ? {
          ...l,
          organizations: l.organizations.map((o) =>
            o.organization_id === updated.organization_id ? { ...o, status: updated.status, status_reason: updated.status_reason } : o
          ),
        } : l));
      } else await fetchOrganisations();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'The organisation was not changed.');
    } finally {
      setBusy(false);
    }
  };

  const startCreate = () => {
    setForm(EMPTY_FORM);
    setFormErrors({});
    setFormError(null);
    setCreating(true);
  };

  const formOk = !!(form.name.trim() && form.directorName.trim() && form.directorEmail.trim());

  const submitCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!formOk || busy) return;
    setBusy(true);
    setFormErrors({});
    setFormError(null);
    try {
      const created = await createMinistryOrganisation(form);
      toast.success(`${created.name} created in Figbloom Ministry. ${form.directorEmail.trim()} can sign in once you approve it.`);
      setCreating(false);
      setLoad((l) => (l && 'organizations' in l ? { ...l, organizations: [created, ...l.organizations.filter((o) => o.id !== created.id)] } : l));
    } catch (err) {
      const fields = fieldErrorsByPath(err);
      setFormErrors(fields);
      const message = err instanceof Error ? err.message : 'The organisation was not created.';
      if (!Object.values(fields).includes(message)) setFormError(message);
    } finally {
      setBusy(false);
    }
  };

  const header = (
    <PageHeader title="Ministry organisations" subtitle="Figbloom Ministry's organisations: create one, approve new ones, suspend or reactivate"
      actions={canManage && list ? <Button icon={<Plus className="w-4 h-4" aria-hidden="true" />} onClick={startCreate}>New organisation</Button> : undefined} />
  );

  if (allowed === null) return <FigbloomLoader label="Loading" />;
  if (!allowed) {
    return (
      <div className="space-y-4">
        {header}
        <Card>
          <p className="text-sm text-ink">Only Figbloom platform admins can see Ministry organisations.</p>
        </Card>
      </div>
    );
  }

  if (load && 'problem' in load) {
    return (
      <div className="space-y-4">
        {header}
        <Card>
          {load.problem === 'not_connected' ? (
            <>
              <h2 className="text-sm font-semibold text-ink">Ministry isn't connected to the console yet</h2>
              <p className="mt-1 text-xs text-muted-foreground">
                The console needs Ministry's address and its shared secret (MINISTRY_PLATFORM_URL and MINISTRY_PLATFORM_SECRET),
                and Ministry's platform link switched on. The other Figbloom products work as usual.
              </p>
            </>
          ) : (
            <>
              <h2 className="text-sm font-semibold text-ink">
                {load.problem === 'unavailable' ? "Figbloom Ministry didn't answer, try again" : 'Could not load the Ministry organisations'}
              </h2>
              <p className="mt-1 text-xs text-muted-foreground">{load.message}</p>
              <div className="mt-3">
                <Button variant="secondary" onClick={() => void fetchOrganisations()}>Try again</Button>
              </div>
            </>
          )}
        </Card>
      </div>
    );
  }

  const extra = Object.keys(MINISTRY_STATUS_LABELS).filter((s) => !MINISTRY_STATUSES.includes(s) && (organisations ?? []).some((o) => statusOf(o) === s));
  const tabs = ['all', ...MINISTRY_STATUSES, ...extra];

  return (
    <div className="space-y-4">
      {header}

      {list && !list.platform.ok && (
        <p className="flex items-start gap-2 rounded-lg border border-border bg-white px-4 py-3 text-xs text-ink" role="note">
          <Info className="w-4 h-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span>
            {list.platform.code === 'platform_not_connected'
              ? "The Figbloom platform isn't connected to the console, so organisations can't be approved, suspended or reactivated here."
              : `The Figbloom platform couldn't be read (${list.platform.message}), so nothing can be decided until it is back.`}
          </span>
        </p>
      )}

      {totals && (
        <ConsoleStatRow label="Ministry organisation totals">
          <ConsoleStat label="Organisations" value={n(totals.organisations)} sub={`${n(totals.churches)} churches`} />
          <ConsoleStat label="Waiting for approval" value={n(totals.pending)} />
          <ConsoleStat label="Active" value={n(totals.active)} />
          <ConsoleStat label="Suspended" value={n(totals.suspended)} />
        </ConsoleStatRow>
      )}

      <Card>
        <div className="flex flex-wrap items-center gap-2 mb-3">
          <div className="flex flex-wrap gap-1" role="tablist" aria-label="Status">
            {tabs.map((s) => (
              <button key={s} type="button" role="tab" aria-selected={status === s} onClick={() => setStatus(s)}
                className={`px-3 py-1.5 rounded-tile border text-[11.5px] font-semibold ${status === s ? 'border-brand bg-brand/10 text-brand' : 'border-border bg-white text-ink hover:bg-secondary'}`}>
                {s === 'all' ? 'All' : `${MINISTRY_STATUS_LABELS[s]} (${(organisations ?? []).filter((o) => statusOf(o) === s).length})`}
              </button>
            ))}
          </div>
          <div className="ml-auto w-full sm:w-72">
            <SearchInput placeholder="Search by organisation" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
        </div>

        {!organisations ? (
          <FigbloomLoader label="Loading Ministry organisations" size={48} />
        ) : organisations.length === 0 ? (
          <p className="text-sm text-muted-foreground py-6 text-center">No organisations in Figbloom Ministry yet.</p>
        ) : shown.length === 0 ? (
          <p className="text-sm text-muted-foreground py-6 text-center">No organisations match.</p>
        ) : (
          <TableScroll>
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th className="py-1 pr-3 font-medium">Organisation</th>
                  <th className="py-1 pr-3 font-medium">Status</th>
                  <th className="py-1 pr-3 font-medium text-right">Churches</th>
                  <th className="py-1 pr-3 font-medium text-right">Leaders</th>
                  <th className="py-1 pr-3 font-medium">Last field sync</th>
                  <th className="py-1 pr-3 font-medium">Created</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {shown.map((o) => {
                  const s = statusOf(o);
                  return (
                    <tr key={o.organization_id ?? o.id} className="border-t border-border/60 align-top">
                      <td className="py-1.5 pr-3">
                        <button type="button" onClick={() => setViewing(o)} className="text-left font-semibold text-ink hover:text-brand hover:underline">
                          {o.name}
                        </button>
                        {o.director_pending && <span className="block text-muted-foreground">Director hasn't signed in yet</span>}
                      </td>
                      <td className="py-1.5 pr-3">
                        <StatusPill label={MINISTRY_STATUS_LABELS[s] ?? s} tone={TONES[s] ?? 'neutral'} />
                        {o.status_reason && <span className="block mt-1 text-muted-foreground">{o.status_reason}</span>}
                      </td>
                      <td className="py-1.5 pr-3 text-right text-ink tabular-nums">{num(o.churches)}</td>
                      <td className="py-1.5 pr-3 text-right text-ink tabular-nums">{num(o.leaders)}</td>
                      <td className="py-1.5 pr-3 text-muted-foreground whitespace-nowrap">{moment(o.last_sync_at)}</td>
                      <td className="py-1.5 pr-3 text-muted-foreground whitespace-nowrap">{day(o.created_at)}</td>
                      <td className="py-1.5 text-right whitespace-nowrap">
                        {actionsFor(o).map((a) => (
                          <button key={a} type="button" onClick={() => open(o, a)}
                            className={`ml-3 font-semibold ${a === 'reject' || a === 'suspend' ? 'text-status-danger' : 'text-brand'}`}>
                            {LABELS[a]}
                          </button>
                        ))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableScroll>
        )}
        {list?.truncated && <p className="mt-2 text-[11.5px] text-muted-foreground">Showing the newest 2,000 organisations on the platform.</p>}
      </Card>

      <Modal open={!!viewing} onClose={() => setViewing(null)} title={viewing?.name ?? ''} size="md">
        {viewing && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill label={MINISTRY_STATUS_LABELS[statusOf(viewing)] ?? statusOf(viewing)} tone={TONES[statusOf(viewing)] ?? 'neutral'} />
              {viewing.status_reason && <span className="text-xs text-muted-foreground">{viewing.status_reason}</span>}
            </div>
            {!viewing.in_ministry && (
              <p className="text-xs text-muted-foreground">On the Figbloom platform, but not in Figbloom Ministry's list: Ministry sent no summary for it.</p>
            )}
            <dl aria-label="Organisation details">
              <Detail label="Churches">{num(viewing.churches)}</Detail>
              <Detail label="Leaders">{num(viewing.leaders)}</Detail>
              <Detail label="Disciples">{num(viewing.disciples)}</Detail>
              <Detail label="Baptisms">{num(viewing.baptisms)}</Detail>
              <Detail label="Missionaries">{num(viewing.missionaries)}</Detail>
              <Detail label="Active field phones">{num(viewing.active_field_phones)}</Detail>
              <Detail label="Records awaiting approval">{num(viewing.records_awaiting_approval)}</Detail>
              <Detail label="Last field sync">{moment(viewing.last_sync_at)}</Detail>
              <Detail label="Created">{day(viewing.created_at)}</Detail>
              <Detail label="Director">{viewing.director_pending ? "Hasn't signed in yet" : viewing.owner_email ?? '—'}</Detail>
              <Detail label="Status in Ministry">
                {viewing.ministry_status ? MINISTRY_STATUS_LABELS[viewing.ministry_status] ?? viewing.ministry_status : '—'}
              </Detail>
              <Detail label="Ministry ID"><span className="font-mono text-[11px]">{viewing.id || '—'}</span></Detail>
              <Detail label="Platform ID">
                <span className="font-mono text-[11px]">{viewing.organization_id ?? viewing.platform_organization_id ?? 'not registered yet'}</span>
              </Detail>
            </dl>
            {canManage && platformOk && !viewing.organization_id && (
              <p className="flex items-start gap-2 text-xs text-muted-foreground" role="note">
                <Info className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{NOT_REGISTERED}</span>
              </p>
            )}
            {actionsFor(viewing).length > 0 && (
              <div className="flex justify-end gap-2">
                {actionsFor(viewing).map((a) => (
                  <Button key={a} variant={a === 'reject' || a === 'suspend' ? 'secondary' : undefined} onClick={() => open(viewing, a)}>
                    {LABELS[a]}
                  </Button>
                ))}
              </div>
            )}
          </div>
        )}
      </Modal>

      <Modal open={!!acting} onClose={() => !busy && setActing(null)}
        title={acting ? `${LABELS[acting.action]} ${acting.organisation.name}?` : ''} size="sm" closeOnBackdrop={!busy}>
        {acting && (
          <div className="space-y-4">
            {needsReason(acting.action) ? (
              <p className="flex items-start gap-2 rounded-lg bg-secondary px-3 py-2 text-sm text-ink" role="alert">
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-status-danger" aria-hidden="true" />
                <span>{ACTION_TEXT[acting.action]}</span>
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">{ACTION_TEXT[acting.action]}</p>
            )}
            {needsReason(acting.action) && (
              <label className="block text-xs text-ink">
                Why? (recorded on the platform with your email)
                <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} maxLength={MAX_MINISTRY_REASON}
                  className="block mt-1 w-full rounded-lg border border-border px-2 py-1 text-sm" />
              </label>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setActing(null)} disabled={busy}>Cancel</Button>
              <Button onClick={() => void confirm()} disabled={busy || !reasonOk}>
                {busy ? 'Saving…' : LABELS[acting.action]}
              </Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={creating} onClose={() => !busy && setCreating(false)} title="New Ministry organisation" size="md" closeOnBackdrop={!busy}>
        <form className="space-y-3" onSubmit={(e) => void submitCreate(e)} noValidate>
          <p className="text-xs text-muted-foreground">
            Figbloom Ministry creates the organisation with its usual defaults, with your email recorded as who asked.
            It then waits for approval on this page.
          </p>
          {FORM_FIELDS.map((f) => {
            const error = formErrors[f.key];
            const id = `ministry-new-${f.key}`;
            const noteId = `${id}-note`;
            const note = error ?? f.hint;
            return (
              <div key={f.key} className="text-xs text-ink">
                <label htmlFor={id} className="block">{f.label}</label>
                <input id={id} type={f.type} value={form[f.key]} maxLength={f.max} autoComplete="off"
                  onChange={(e) => setForm((v) => ({ ...v, [f.key]: e.target.value }))}
                  aria-invalid={error ? true : undefined} aria-describedby={note ? noteId : undefined}
                  className={`block mt-1 w-full rounded-lg border px-2 py-1.5 text-sm ${error ? 'border-status-danger' : 'border-border'}`} />
                {note && <span id={noteId} className={`block mt-1 ${error ? 'text-status-danger' : 'text-muted-foreground'}`}>{note}</span>}
              </div>
            );
          })}
          {formError && <p className="text-xs text-status-danger" role="alert">{formError}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setCreating(false)} disabled={busy}>Cancel</Button>
            <Button type="submit" disabled={busy || !formOk}>{busy ? 'Creating…' : 'Create organisation'}</Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
