import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { HrPayrollCell } from './SchoolHr';
import { hrEnableable, withOrgHr, type OrgHr } from '../../lib/platformOrgHr';

// "HR & Payroll" per organisation on the console pages of products whose organisations have nothing to approve
// (Accounting organisations, CRM organisations): Off / Enabling / On, with Enable for Owner/Admin on an active
// organisation (Invite admin, once On, whatever its status), as on the Fleet companies page. Figbloom HR then sets up the
// company (or finds the one it already has for that platform account) and invites the organisation's admin. "—" when
// the organisation has no platform account (or the platform isn't connected).
//
// - HR states learnt here (an Enable's answer, a check's) are remembered with a counter. An answer to a request that
//   started before one of them (the list, the details, a check) may still say Off: it is used, but each remembered
//   state newer than the request is put back over it (withLatestHr() / latestHrOf()), so a stale Off never brings
//   Enable back, and a whole answer is never dropped.
// - While some are Enabling, only those are asked about (getHr), every 10 seconds for a minute; a failed ask is tried
//   again at the next one; each answer updates the list and the open details.
// - No admin sent (admins_invited 0): a warning to use Invite admin instead of the usual message.

export const HR_POLL_MS = 10 * 1000;
export const HR_MAX_POLLS = 6; // a minute of "Enabling" before it waits for a reload

/** What an organisation needs for its HR cell. */
export interface HrOrganisation {
  name: string;
  status: string | null;
  platform_tenant_id?: string | null;
  hr?: OrgHr | null;
}

interface Options<T extends HrOrganisation, L> {
  /** the page's loaded list (or its problem, or null while loading) */
  load: L;
  setLoad: Dispatch<SetStateAction<L>>;
  setViewing: Dispatch<SetStateAction<T | null>>;
  getHr: (platformTenantId: string) => Promise<OrgHr>;
  enable: (platformTenantId: string) => Promise<{ hr: OrgHr; admins_invited: number }>;
  /** the product's name, in the no-admin warning ("Figbloom Accounting") */
  product: string;
  /** what HR does, for the confirm dialog */
  explain: string;
}

const organisationsOf = <T,>(load: unknown): T[] | null =>
  load && typeof load === 'object' && 'organizations' in load ? (load as { organizations: T[] }).organizations : null;

export function useOrganisationHr<T extends HrOrganisation, L>({ load, setLoad, setViewing, getHr, enable, product, explain }: Options<T, L>) {
  // the counter, and each tenant's latest HR state learnt here with the counter's value then
  const changes = useRef(0);
  const learnt = useRef(new Map<string, { hr: OrgHr; at: number }>());
  /** A marker for a request starting now (pass it to withLatestHr() / latestHrOf() with its answer). */
  const mark = useCallback(() => changes.current, []);
  /** A tenant's HR state learnt since the marker, if any. */
  const newerHr = useCallback((tenant: string | null | undefined, marker: number) => {
    const known = tenant ? learnt.current.get(tenant) : undefined;
    return known && known.at > marker ? known.hr : null;
  }, []);
  /** A list answered to a request marked `marker`, with the HR states learnt since put back over it. */
  const withLatestHr = useCallback(<O extends HrOrganisation>(list: O[], marker: number): O[] =>
    list.map((o) => {
      const hr = newerHr(o.platform_tenant_id, marker);
      return hr ? { ...o, hr } : o;
    }), [newerHr]);
  /** One organisation answered to a request marked `marker`, the same way. */
  const latestHrOf = useCallback(<O extends HrOrganisation>(o: O, marker: number): O => withLatestHr([o], marker)[0], [withLatestHr]);
  const learn = useCallback((tenant: string, hr: OrgHr) => {
    changes.current += 1;
    learnt.current.set(tenant, { hr, at: changes.current });
  }, []);

  /** One organisation's new HR state, in the list and in the open details. */
  const applyHr = useCallback((tenant: string, hr: OrgHr) => {
    setLoad((l) => {
      const list = organisationsOf<T>(l);
      return list ? ({ ...(l as object), organizations: withOrgHr(list, tenant, hr) } as L) : l;
    });
    setViewing((v) => (v && v.platform_tenant_id === tenant ? { ...v, hr } : v));
  }, [setLoad, setViewing]);

  const polls = useRef(0);
  const [pollTick, setPollTick] = useState(0);
  const organisations = organisationsOf<T>(load);
  const enablingKey = organisations
    ? [...new Set(organisations.filter((o) => o.hr?.state === 'enabling' && o.platform_tenant_id).map((o) => o.platform_tenant_id as string))].sort().join(',')
    : '';
  useEffect(() => {
    if (!enablingKey || polls.current >= HR_MAX_POLLS) return;
    let live = true;
    const timer = setTimeout(() => {
      polls.current += 1;
      const at = changes.current;
      void Promise.allSettled(enablingKey.split(',').map((t) => getHr(t).then((hr) => ({ t, hr })))).then((answers) => {
        if (!live) return;
        for (const a of answers) {
          // a state learnt since this check started (an Enable's answer) is newer than the check's
          if (a.status !== 'fulfilled' || newerHr(a.value.t, at)) continue;
          learn(a.value.t, a.value.hr);
          applyHr(a.value.t, a.value.hr);
        }
        setPollTick((n) => n + 1);
      });
    }, HR_POLL_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [enablingKey, pollTick, applyHr, getHr, newerHr, learn]);

  const enableHr = async (o: T) => {
    const tenant = o.platform_tenant_id;
    if (!tenant) throw new Error('This organisation has no Figbloom platform account yet.');
    const { hr, admins_invited } = await enable(tenant);
    // anything asked before this answer gets this state put back over its own
    learn(tenant, hr);
    polls.current = 0;
    applyHr(tenant, hr);
    return {
      state: hr.state,
      warning: hr.state !== 'on' && admins_invited === 0
        ? `${o.name}: HR & Payroll is being switched on, but no admin was invited (${product} gave no admin address, or ` +
          "didn't answer). Use Invite admin once it is On."
        : null,
    };
  };

  /** The HR cell for one organisation. */
  const hrCell = (o: T, { canManage, platformOk, labelled = false }: { canManage: boolean; platformOk: boolean; labelled?: boolean }) =>
    o.hr ? (
      <HrPayrollCell name={o.name} state={o.hr.state} labelled={labelled}
        canEnable={canManage && platformOk && !!o.platform_tenant_id && (o.hr.state !== 'off' || hrEnableable(o))}
        platformTenantId={o.platform_tenant_id ?? null} enable={() => enableHr(o)} explain={explain} invitees="the organisation's admin" />
    ) : (
      <span className="text-muted-foreground" title="This organisation has no Figbloom platform account yet">{labelled ? 'HR & Payroll: ' : ''}—</span>
    );

  return { mark, withLatestHr, latestHrOf, hrCell };
}
