import { afterEach, describe, expect, it, vi } from 'vitest';

const http = vi.hoisted(() => ({ calls: [] as unknown[][], answer: null as unknown }));
vi.mock('./supabase', () => ({ supabase: {} }));
vi.mock('./adminApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./adminApi')>()),
  apiRequest: (...args: unknown[]) => {
    http.calls.push(args);
    return Promise.resolve(http.answer);
  },
}));

import { ApiError } from './adminApi';
import {
  accountingActions, accountingProblem, accountingTotals, createAccountingOrganisation, enableAccountingHr, fieldErrorsByPath, filterOrganisations, getAccountingHr, hrEnableable,
  listAccountingOrganisations, registered, setAccountingOrganisationStatus, statusOf, withAccountingHr, type AccountingOrganisation,
} from './platformAccounting';

const organisation = (id: string, status: string | null, extra: Partial<AccountingOrganisation> = {}): AccountingOrganisation => ({
  id, name: `Org ${id}`, slug: id, accounting_status: 'active', created_at: null, admin_name: `Admin ${id}`, admin_email: `${id}@admin.co`,
  counts: {
    active_members: 3, pending_invitations: 0, expenses_this_month: 12, open_approvals: 2, invoices_this_month: 5,
    connected_integrations: ['eTIMS'],
  },
  last_activity_at: null, platform_organization_id: status ? `org-${id}` : null, in_accounting: true,
  organization_id: status ? `org-${id}` : null, status, status_reason: null,
  ...extra,
});

afterEach(() => {
  http.calls = [];
  http.answer = null;
});

describe('Accounting organisations', () => {
  it("shows the platform's status, else Accounting's own, else not on the platform yet", () => {
    expect(statusOf(organisation('a', 'suspended'))).toBe('suspended');
    expect(statusOf(organisation('b', null))).toBe('active');
    expect(statusOf(organisation('c', null, { accounting_status: null }))).toBe('unregistered');
  });

  it('suspends an active one, reactivates a suspended one, nothing before the platform knows it', () => {
    expect(accountingActions(organisation('a', 'active'))).toEqual(['suspend']);
    expect(accountingActions(organisation('b', 'suspended'))).toEqual(['reactivate']);
    expect(accountingActions(organisation('c', null))).toEqual([]);
    expect(accountingActions(organisation('d', 'pending'))).toEqual([]);
    expect(registered(organisation('c', null))).toBe(false);
    expect(registered(organisation('e', null, { organization_id: 'org-e' }))).toBe(true);
  });

  it('adds up the totals', () => {
    const noMembers = organisation('c', null);
    noMembers.counts.active_members = null;
    const t = accountingTotals([organisation('a', 'active'), organisation('b', 'suspended'), noMembers]);
    expect(t).toEqual({ organisations: 3, active: 2, suspended: 1, members: 6 });
  });

  it('filters by status and searches by name, slug, admin or the exact Accounting ID', () => {
    const list = [organisation('acme', 'active'), organisation('beta', 'suspended', { admin_name: 'Wanjiru Kamau' }), organisation('cmx9', null)];
    expect(filterOrganisations(list, { status: 'suspended', search: '' }).map((o) => o.id)).toEqual(['beta']);
    expect(filterOrganisations(list, { status: 'all', search: 'wanjiru' }).map((o) => o.id)).toEqual(['beta']);
    expect(filterOrganisations(list, { status: 'all', search: 'ACME' }).map((o) => o.id)).toEqual(['acme']);
    expect(filterOrganisations(list, { status: 'suspended', search: 'acme' })).toEqual([]);
  });

  it('tells not connected, unavailable and other problems apart', () => {
    expect(accountingProblem(new ApiError('x', 503, 'accounting_not_connected'))).toBe('not_connected');
    expect(accountingProblem(new ApiError('x', 502, 'accounting_unavailable'))).toBe('unavailable');
    expect(accountingProblem(new ApiError('x', 403, 'forbidden'))).toBe('other');
    expect(accountingProblem(new Error('x'))).toBe('other');
  });

  it("reads the API's field errors by field", () => {
    const err = new ApiError('Taken', 409, 'slug_taken', [{ path: 'slug', message: 'That slug is taken' }, { path: 'slug', message: 'second' }]);
    expect(fieldErrorsByPath(err)).toEqual({ slug: 'That slug is taken' });
    expect(fieldErrorsByPath(new Error('x'))).toEqual({});
  });
});

describe('the Accounting console API', () => {
  it('lists through the backend, and always gives each organisation its counts', async () => {
    const bare = { ...organisation('a', 'active'), counts: undefined } as unknown as AccountingOrganisation;
    http.answer = { organizations: [bare], truncated: false, platform: { ok: true } };
    const list = await listAccountingOrganisations();
    expect(http.calls).toEqual([['GET', '/platform/accounting/organizations']]);
    expect(list.organizations[0].counts).toEqual({
      active_members: null, pending_invitations: null, expenses_this_month: null, open_approvals: null, invoices_this_month: null,
      connected_integrations: null,
    });
    expect(list.platform).toEqual({ ok: true });
  });

  it('refuses an answer without a list', async () => {
    http.answer = { rows: [] };
    await expect(listAccountingOrganisations()).rejects.toThrow(/does not understand/);
  });

  it('creates with the trimmed fields, leaving an empty slug out', async () => {
    http.answer = { organization: organisation('new', null) };
    await createAccountingOrganisation({ name: ' Acme ', slug: '  ', adminName: ' W ', adminEmail: ' w@acme.co.ke ' });
    expect(http.calls).toEqual([['POST', '/platform/accounting/organizations', { name: 'Acme', adminName: 'W', adminEmail: 'w@acme.co.ke' }]]);
  });

  it("suspends by the platform's ID, with the reason", async () => {
    http.answer = { organization: { organization_id: 'org-a', status: 'suspended', status_reason: 'Unpaid' } };
    expect(await setAccountingOrganisationStatus('org-a', 'suspend', ' Unpaid ')).toEqual({ organization_id: 'org-a', status: 'suspended', status_reason: 'Unpaid' });
    expect(http.calls).toEqual([['POST', '/platform/accounting/organizations/org-a/status', { action: 'suspend', reason: 'Unpaid' }]]);
  });

  it("switches HR & Payroll on by the platform tenant's ID, says how many admins were sent, and puts the new state in the list", async () => {
    const hr = { state: 'enabling' as const, module_status: 'active', hr_tenant_id: null };
    http.answer = { organization: { platform_tenant_id: 't-1', hr, admins_invited: 1 } };
    expect(await enableAccountingHr('t-1')).toEqual({ hr, admins_invited: 1 });
    expect(http.calls).toEqual([['POST', '/platform/accounting/hr/t-1/enable']]);
    http.answer = { organization: { platform_tenant_id: 't-1', hr } };
    expect((await enableAccountingHr('t-1')).admins_invited).toBe(0);
    const off = { state: 'off' as const, module_status: null, hr_tenant_id: null };
    const list = [organisation('a', 'active', { platform_tenant_id: 't-1', hr: off }), organisation('b', 'active', { platform_tenant_id: 't-2', hr: off })];
    expect(withAccountingHr(list, 't-1', hr).map((o) => o.hr?.state)).toEqual(['enabling', 'off']);
    http.answer = { organization: {} };
    await expect(enableAccountingHr('t-1')).rejects.toThrow(/does not understand/);
  });

  it('reads one HR state by the platform tenant', async () => {
    const hr = { state: 'on' as const, module_status: 'active', hr_tenant_id: 'hr-1' };
    http.answer = { organization: { platform_tenant_id: 't-1', hr } };
    expect(await getAccountingHr('t-1')).toEqual(hr);
    expect(http.calls).toEqual([['GET', '/platform/accounting/hr/t-1']]);
  });

  it('HR can be switched on only for an active organisation with a platform account', () => {
    expect(hrEnableable(organisation('a', 'active', { platform_tenant_id: 't-1' }))).toBe(true);
    expect(hrEnableable(organisation('a', 'suspended', { platform_tenant_id: 't-1' }))).toBe(false);
    expect(hrEnableable(organisation('a', 'active', { platform_tenant_id: null }))).toBe(false);
    expect(hrEnableable(organisation('a', null, { platform_tenant_id: 't-1' }))).toBe(false);
  });
});
