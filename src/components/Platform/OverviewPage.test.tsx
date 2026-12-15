import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../../lib/adminApi';
import type { OrganisationTotals } from '../../lib/platformOrganisations';
import type { School } from '../../lib/platformSchools';
import type { FleetCompaniesList, FleetCompany } from '../../lib/platformFleet';
import type { CrmOrganisation, CrmOrganisationsList } from '../../lib/platformCrm';
import type { AccountingOrganisation, AccountingOrganisationsList } from '../../lib/platformAccounting';
import type { PropertyWorkspace, PropertyWorkspacesList } from '../../lib/platformProperty';
import type { MinistryOrganisation, MinistryOrganisationsList } from '../../lib/platformMinistry';

const api = vi.hoisted(() => ({
  role: 'viewer' as import('../../lib/platformRoles').PlatformRole | null,
  totals: null as OrganisationTotals | null,
  totalsError: null as Error | null,
  schools: [] as School[],
  schoolsErrors: [] as Error[],
  schoolsCalls: 0,
  fleet: null as FleetCompaniesList | null,
  fleetErrors: [] as Error[],
  fleetCalls: 0,
  crm: null as CrmOrganisationsList | null,
  crmErrors: [] as Error[],
  crmCalls: 0,
  accounting: null as AccountingOrganisationsList | null,
  accountingErrors: [] as Error[],
  accountingCalls: 0,
  property: null as PropertyWorkspacesList | null,
  propertyErrors: [] as Error[],
  propertyCalls: 0,
  ministry: null as MinistryOrganisationsList | null,
  ministryErrors: [] as Error[],
  ministryCalls: 0,
}));
vi.mock('../../lib/supabase', () => ({ supabase: {} }));
vi.mock('../../lib/platformRoles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformRoles')>()),
  myPlatformRole: () => Promise.resolve(api.role),
}));
vi.mock('../../lib/platformOrganisations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformOrganisations')>()),
  organisationTotals: () => (api.totalsError ? Promise.reject(api.totalsError) : Promise.resolve(api.totals)),
}));
vi.mock('../../lib/platformSchools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformSchools')>()),
  listSchools: () => {
    api.schoolsCalls += 1;
    const error = api.schoolsErrors.shift();
    return error ? Promise.reject(error) : Promise.resolve({ generated_at: '2026-11-02T10:00:00Z', schools: api.schools });
  },
}));

vi.mock('../../lib/platformFleet', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformFleet')>()),
  listFleetCompanies: () => {
    api.fleetCalls += 1;
    const error = api.fleetErrors.shift();
    return error ? Promise.reject(error) : Promise.resolve(api.fleet!);
  },
}));

vi.mock('../../lib/platformAccounting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformAccounting')>()),
  listAccountingOrganisations: () => {
    api.accountingCalls += 1;
    const error = api.accountingErrors.shift();
    return error ? Promise.reject(error) : Promise.resolve(api.accounting!);
  },
}));

vi.mock('../../lib/platformCrm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformCrm')>()),
  listCrmOrganisations: () => {
    api.crmCalls += 1;
    const error = api.crmErrors.shift();
    return error ? Promise.reject(error) : Promise.resolve(api.crm!);
  },
}));

vi.mock('../../lib/platformProperty', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformProperty')>()),
  listPropertyWorkspaces: () => {
    api.propertyCalls += 1;
    const error = api.propertyErrors.shift();
    return error ? Promise.reject(error) : Promise.resolve(api.property!);
  },
}));

vi.mock('../../lib/platformMinistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformMinistry')>()),
  listMinistryOrganisations: () => {
    api.ministryCalls += 1;
    const error = api.ministryErrors.shift();
    return error ? Promise.reject(error) : Promise.resolve(api.ministry!);
  },
}));

import OverviewPage from './OverviewPage';
import { ConsoleBadgesContext } from '../Console/consoleBadges';

const school = (name: string, status: string, students: number, lastActive: string | null): School => ({
  id: name, name, slug: name, status, status_reason: null, organization: null, created_at: '2026-09-01T08:00:00Z',
  admin_email: null, students, teachers: 0, parents: 0, last_activity_at: lastActive,
});

const company = (id: string, status: FleetCompany['status'], vehicles: number, drivers: number, trips: number): FleetCompany => ({
  id, name: id, fleet_status: status, plan: 'trial', created_at: null, owner_name: null, owner_email: null, vehicles, drivers, admins: 1,
  trips_last_30_days: trips, last_location_at: null, in_fleet: true, organization_id: status ? `org-${id}` : null, status, status_reason: null,
});

const crmOrg = (id: string, status: string | null, crmStatus = 'active'): CrmOrganisation => ({
  id, name: id, slug: id, crm_status: crmStatus, created_at: null, admin_name: null, admin_email: null, active_members: 2,
  pending_invitations: 0, leads: 5, open_deals: 1, companies: 3, last_activity_at: null, platform_organization_id: status ? `org-${id}` : null,
  in_crm: true, organization_id: status ? `org-${id}` : null, status, status_reason: null,
});

const accountingOrg = (id: string, status: string | null): AccountingOrganisation => ({
  id, name: id, slug: id, accounting_status: 'active', created_at: null, admin_name: null, admin_email: null,
  counts: {
    active_members: 2, pending_invitations: 0, expenses_this_month: 4, open_approvals: 1, invoices_this_month: 6,
    connected_integrations: [],
  },
  last_activity_at: null, platform_organization_id: status ? `org-${id}` : null, in_accounting: true,
  organization_id: status ? `org-${id}` : null, status, status_reason: null,
});

const propertyWorkspace = (id: string, status: string | null, active = true): PropertyWorkspace => ({
  id, name: id, slug: id, property_active: active, created_at: null, creator_name: null, creator_email: null, plan_name: null,
  plan_status: null, trial_ends_at: null, properties: 1, units: 10, occupied_units: 8, team_members: 2, tenants: 8,
  platform_organization_id: status ? `org-${id}` : null, platform_tenant_id: null, registered_at: null,
  in_property: true, organization_id: status ? `org-${id}` : null, status, status_reason: null,
});

const ministryOrg = (id: string, status: string | null, churches: number): MinistryOrganisation => ({
  id, name: id, ministry_status: 'active', created_at: null, platform_organization_id: status ? `org-${id}` : null,
  registration_pending: !status, director_pending: false, churches, leaders: 1, disciples: 10, baptisms: 1, missionaries: 0,
  active_field_phones: 0, records_awaiting_approval: 0, last_sync_at: null, in_ministry: true, organization_id: status ? `org-${id}` : null,
  status, status_reason: null, owner_email: null,
});

afterEach(cleanup);
beforeEach(() => {
  api.role = 'viewer';
  api.totals = {
    by_status: { pending: 2, active: 7, rejected: 1, suspended: 3, total: 13 },
    signups_by_week: [],
    active_last_7_days: 5,
    auto_approve: false,
  };
  api.totalsError = null;
  api.schools = [
    school('A', 'active', 1200, new Date().toISOString()),
    school('B', 'active', 300, null),
    school('C', 'suspended', 50, null),
    school('D', 'trial', 0, new Date(Date.now() - 40 * 86_400_000).toISOString()),
  ];
  api.schoolsErrors = [];
  api.schoolsCalls = 0;
  api.fleet = {
    generated_at: null,
    truncated: false,
    platform: { ok: true },
    companies: [company('a', 'pending', 3, 2, 10), company('b', 'pending', 0, 0, 0), company('c', 'active', 20, 15, 400), company('d', null, 1, 1, 0)],
  };
  api.fleetErrors = [];
  api.fleetCalls = 0;
  api.crm = {
    truncated: false,
    platform: { ok: true },
    organizations: [crmOrg('a', 'active'), crmOrg('b', 'suspended'), crmOrg('c', null)],
  };
  api.crmErrors = [];
  api.crmCalls = 0;
  api.accounting = {
    truncated: false,
    platform: { ok: true },
    organizations: [accountingOrg('a', 'active'), accountingOrg('b', 'suspended'), accountingOrg('c', 'suspended'), accountingOrg('d', null)],
  };
  api.accountingErrors = [];
  api.accountingCalls = 0;
  api.property = {
    truncated: false,
    platform: { ok: true },
    workspaces: [
      propertyWorkspace('a', 'active'), propertyWorkspace('b', 'suspended', false), propertyWorkspace('c', null),
      propertyWorkspace('d', 'active', false),
    ],
  };
  api.propertyErrors = [];
  api.propertyCalls = 0;
  api.ministry = {
    truncated: false,
    platform: { ok: true },
    organizations: [ministryOrg('a', 'active', 12), ministryOrg('b', 'pending', 3), ministryOrg('c', 'pending', 0)],
  };
  api.ministryErrors = [];
  api.ministryCalls = 0;
});

const renderPage = () =>
  render(
    <MemoryRouter>
      <OverviewPage />
    </MemoryRouter>
  );

const card = (name: string) => screen.getByRole('region', { name });
/** the figure under a label, in a card */
const figure = (region: HTMLElement, label: string) => within(region).getByText(label, { selector: 'div' }).nextElementSibling?.textContent;

describe('the console overview', () => {
  it('shows Figbloom HR and Figbloom Schools, each with its numbers and links, for any role', async () => {
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeTruthy();
    await waitFor(() => expect(within(card('Figbloom HR')).queryByText('Companies')).toBeTruthy());
    const hr = card('Figbloom HR');
    expect(figure(hr, 'Companies')).toBe('13');
    expect(figure(hr, 'Waiting for approval')).toBe('2');
    expect(figure(hr, 'Active in the last 7 days')).toBe('5');
    expect(figure(hr, 'Suspended')).toBe('3');
    expect(within(hr).getByRole('link', { name: 'Organisations' }).getAttribute('href')).toBe('/platform/organisations');
    expect(within(hr).getByRole('link', { name: 'Statutory rates' }).getAttribute('href')).toBe('/platform/rates');

    await waitFor(() => expect(within(card('Figbloom Schools')).queryByText('Students')).toBeTruthy());
    const schools = card('Figbloom Schools');
    expect(figure(schools, 'Schools')).toBe('4');
    expect(figure(schools, 'Active')).toBe('2');
    expect(figure(schools, 'Suspended')).toBe('1');
    expect(figure(schools, 'Students')).toBe('1,550');
    expect(figure(schools, 'Active in the last 7 days')).toBe('1');
    expect(within(schools).getByRole('link', { name: 'Schools' }).getAttribute('href')).toBe('/platform/schools');
  });

  it("says Figbloom Schools isn't connected, and HR still shows", async () => {
    api.schoolsErrors = [new ApiError("Figbloom Schools isn't connected yet.", 503, 'schools_not_connected')];
    renderPage();
    expect(await within(await screen.findByRole('region', { name: 'Figbloom Schools' })).findByText("Figbloom Schools isn't connected yet")).toBeTruthy();
    expect(within(card('Figbloom Schools')).queryByRole('button', { name: 'Try again' })).toBeNull();
    await waitFor(() => expect(figure(card('Figbloom HR'), 'Companies')).toBe('13'));
  });

  it("says Figbloom Schools didn't answer, and tries again", async () => {
    api.schoolsErrors = [new ApiError("Figbloom Schools didn't answer. Try again.", 502, 'schools_unavailable')];
    renderPage();
    const schools = await screen.findByRole('region', { name: 'Figbloom Schools' });
    expect(await within(schools).findByText("Figbloom Schools didn't answer")).toBeTruthy();
    fireEvent.click(within(schools).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(figure(card('Figbloom Schools'), 'Schools')).toBe('4'));
    expect(api.schoolsCalls).toBe(2);
  });

  it('keeps Schools when Figbloom HR fails', async () => {
    api.totalsError = new Error('permission denied');
    renderPage();
    expect(await within(await screen.findByRole('region', { name: 'Figbloom HR' })).findByText(/Could not load Figbloom HR: permission denied/)).toBeTruthy();
    await waitFor(() => expect(figure(card('Figbloom Schools'), 'Schools')).toBe('4'));
  });

  it('shows Figbloom Fleet: companies, waiting for approval, vehicles and trips, with a link to its companies', async () => {
    renderPage();
    await waitFor(() => expect(within(card('Figbloom Fleet')).queryByText('Vehicles')).toBeTruthy());
    const fleet = card('Figbloom Fleet');
    expect(figure(fleet, 'Companies')).toBe('4');
    expect(figure(fleet, 'Waiting for approval')).toBe('2');
    expect(figure(fleet, 'Vehicles')).toBe('24');
    expect(figure(fleet, 'Trips, last 30 days')).toBe('410');
    expect(within(fleet).getByRole('link', { name: 'Companies' }).getAttribute('href')).toBe('/platform/fleet/companies');
  });

  it("says Fleet isn't connected to the console yet, and the others still show", async () => {
    api.fleetErrors = [new ApiError("Figbloom Fleet isn't connected to the console yet.", 503, 'fleet_not_connected')];
    renderPage();
    const fleet = await screen.findByRole('region', { name: 'Figbloom Fleet' });
    expect(await within(fleet).findByText("Fleet isn't connected to the console yet")).toBeTruthy();
    expect(within(fleet).getByText(/FLEET_PLATFORM_URL and FLEET_PLATFORM_SECRET/)).toBeTruthy();
    expect(within(fleet).queryByRole('button', { name: 'Try again' })).toBeNull();
    await waitFor(() => expect(figure(card('Figbloom Schools'), 'Schools')).toBe('4'));
    await waitFor(() => expect(figure(card('Figbloom HR'), 'Companies')).toBe('13'));
  });

  it("says Fleet didn't answer, and tries again", async () => {
    api.fleetErrors = [new ApiError("Figbloom Fleet didn't answer. Try again.", 502, 'fleet_unavailable')];
    renderPage();
    const fleet = await screen.findByRole('region', { name: 'Figbloom Fleet' });
    fireEvent.click(await within(fleet).findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(figure(card('Figbloom Fleet'), 'Companies')).toBe('4'));
    expect(api.fleetCalls).toBe(2);
  });

  it("without the platform's statuses, Fleet's waiting count is unknown, not zero", async () => {
    api.fleet = { ...api.fleet!, platform: { ok: false, code: 'platform_not_connected', message: 'x' }, companies: api.fleet!.companies.map((c) => ({ ...c, status: null })) };
    renderPage();
    await waitFor(() => expect(within(card('Figbloom Fleet')).queryByText('Vehicles')).toBeTruthy());
    expect(figure(card('Figbloom Fleet'), 'Waiting for approval')).toBe('—');
  });

  it('shows Figbloom CRM: organisations and suspended, with a link to its organisations', async () => {
    renderPage();
    await waitFor(() => expect(within(card('Figbloom CRM')).queryByText('Organisations', { selector: 'div' })).toBeTruthy());
    const crm = card('Figbloom CRM');
    expect(figure(crm, 'Organisations')).toBe('3');
    expect(figure(crm, 'Suspended')).toBe('1');
    expect(within(crm).getByRole('link', { name: 'Organisations' }).getAttribute('href')).toBe('/platform/crm/organisations');
  });

  it("says CRM isn't connected to the console yet, and the others still show", async () => {
    api.crmErrors = [new ApiError("Figbloom CRM isn't connected to the console yet.", 503, 'crm_not_connected')];
    renderPage();
    const crm = await screen.findByRole('region', { name: 'Figbloom CRM' });
    expect(await within(crm).findByText("CRM isn't connected to the console yet")).toBeTruthy();
    expect(within(crm).getByText(/CRM_PLATFORM_URL and CRM_PLATFORM_SECRET/)).toBeTruthy();
    expect(within(crm).queryByRole('button', { name: 'Try again' })).toBeNull();
    await waitFor(() => expect(figure(card('Figbloom Fleet'), 'Companies')).toBe('4'));
  });

  it("says CRM didn't answer, and tries again", async () => {
    api.crmErrors = [new ApiError("Figbloom CRM didn't answer. Try again.", 502, 'crm_unavailable')];
    renderPage();
    const crm = await screen.findByRole('region', { name: 'Figbloom CRM' });
    fireEvent.click(await within(crm).findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(figure(card('Figbloom CRM'), 'Organisations')).toBe('3'));
    expect(api.crmCalls).toBe(2);
  });

  it('shows Figbloom Ministry: organisations, waiting for approval and churches, with a link to its organisations', async () => {
    renderPage();
    await waitFor(() => expect(within(card('Figbloom Ministry')).queryByText('Organisations', { selector: 'div' })).toBeTruthy());
    const ministry = card('Figbloom Ministry');
    expect(figure(ministry, 'Organisations')).toBe('3');
    expect(figure(ministry, 'Waiting for approval')).toBe('2');
    expect(figure(ministry, 'Churches')).toBe('15');
    expect(within(ministry).getByRole('link', { name: 'Organisations' }).getAttribute('href')).toBe('/platform/ministry/organisations');
  });

  it("says Ministry isn't connected to the console yet, and the others still show", async () => {
    api.ministryErrors = [new ApiError("Figbloom Ministry isn't connected to the console yet.", 503, 'ministry_not_connected')];
    renderPage();
    const ministry = await screen.findByRole('region', { name: 'Figbloom Ministry' });
    expect(await within(ministry).findByText("Ministry isn't connected to the console yet")).toBeTruthy();
    expect(within(ministry).getByText(/MINISTRY_PLATFORM_URL and MINISTRY_PLATFORM_SECRET/)).toBeTruthy();
    await waitFor(() => expect(figure(card('Figbloom CRM'), 'Organisations')).toBe('3'));
  });

  it('shows Figbloom Accounting: organisations and suspended, with a link to its organisations', async () => {
    renderPage();
    await waitFor(() => expect(within(card('Figbloom Accounting')).queryByText('Organisations', { selector: 'div' })).toBeTruthy());
    const accounting = card('Figbloom Accounting');
    expect(figure(accounting, 'Organisations')).toBe('4');
    expect(figure(accounting, 'Suspended')).toBe('2');
    expect(within(accounting).getByRole('link', { name: 'Organisations' }).getAttribute('href')).toBe('/platform/accounting/organisations');
  });

  it("says Accounting isn't connected to the console yet, and the others still show", async () => {
    api.accountingErrors = [new ApiError("Figbloom Accounting isn't connected to the console yet.", 503, 'accounting_not_connected')];
    renderPage();
    const accounting = await screen.findByRole('region', { name: 'Figbloom Accounting' });
    expect(await within(accounting).findByText("Accounting isn't connected to the console yet")).toBeTruthy();
    expect(within(accounting).getByText(/ACCOUNTING_PLATFORM_URL and ACCOUNTING_PLATFORM_SECRET/)).toBeTruthy();
    expect(within(accounting).queryByRole('button', { name: 'Try again' })).toBeNull();
    await waitFor(() => expect(figure(card('Figbloom CRM'), 'Organisations')).toBe('3'));
  });

  it("says Accounting didn't answer, and tries again", async () => {
    api.accountingErrors = [new ApiError("Figbloom Accounting didn't answer. Try again.", 502, 'accounting_unavailable')];
    renderPage();
    const accounting = await screen.findByRole('region', { name: 'Figbloom Accounting' });
    fireEvent.click(await within(accounting).findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(figure(card('Figbloom Accounting'), 'Organisations')).toBe('4'));
    expect(api.accountingCalls).toBe(2);
  });

  it('shows Figbloom Property: workspaces, active and suspended, with a link to its workspaces', async () => {
    renderPage();
    await waitFor(() => expect(within(card('Figbloom Property')).queryByText('Workspaces', { selector: 'div' })).toBeTruthy());
    const property = card('Figbloom Property');
    expect(figure(property, 'Workspaces')).toBe('4');
    expect(figure(property, 'Active')).toBe('2');
    expect(within(property).getByText('1 deactivated by their owner')).toBeTruthy();
    expect(figure(property, 'Suspended')).toBe('1');
    expect(within(property).getByRole('link', { name: 'Workspaces' }).getAttribute('href')).toBe('/platform/property/workspaces');
  });

  it("says Property isn't connected to the console yet, and the others still show", async () => {
    api.propertyErrors = [new ApiError("Figbloom Property isn't connected to the console yet.", 503, 'property_not_connected')];
    renderPage();
    const property = await screen.findByRole('region', { name: 'Figbloom Property' });
    expect(await within(property).findByText("Property isn't connected to the console yet")).toBeTruthy();
    expect(within(property).getByText(/PROPERTY_PLATFORM_URL and PROPERTY_PLATFORM_SECRET/)).toBeTruthy();
    expect(within(property).queryByRole('button', { name: 'Try again' })).toBeNull();
    await waitFor(() => expect(figure(card('Figbloom CRM'), 'Organisations')).toBe('3'));
  });

  it("says Property didn't answer, and tries again", async () => {
    api.propertyErrors = [new ApiError("Figbloom Property didn't answer. Try again.", 502, 'property_unavailable')];
    renderPage();
    const property = await screen.findByRole('region', { name: 'Figbloom Property' });
    fireEvent.click(await within(property).findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(figure(card('Figbloom Property'), 'Workspaces')).toBe('4'));
    expect(api.propertyCalls).toBe(2);
  });

  it('is for platform admins only', async () => {
    api.role = null;
    renderPage();
    expect(await screen.findByText('Only Figbloom platform admins can see the console.')).toBeTruthy();
    expect(api.schoolsCalls).toBe(0);
    expect(api.fleetCalls).toBe(0);
    expect(api.crmCalls).toBe(0);
    expect(api.propertyCalls).toBe(0);
    expect(api.accountingCalls).toBe(0);
  });

  it('publishes the menu badges: companies waiting for approval, schools needing attention', async () => {
    const published: Record<string, unknown> = {};
    render(
      <ConsoleBadgesContext.Provider value={(path, badge) => { published[path] = badge; }}>
        <MemoryRouter>
          <OverviewPage />
        </MemoryRouter>
      </ConsoleBadgesContext.Provider>
    );
    // B and C never signed in and have no admin; C is suspended, so left out; A and D have no admin
    await waitFor(() => expect(published['/platform/schools']).toEqual({ count: 3, label: '3 need attention' }));
    expect(published['/platform/organisations']).toEqual({ count: 2, label: '2 waiting for approval' });
    await waitFor(() => expect(published['/platform/fleet/companies']).toEqual({ count: 2, label: '2 waiting for approval' }));
    expect(figure(card('Figbloom Schools'), 'Needs attention')).toBe('3');
    // nobody asked for HR: no Property badge
    await waitFor(() => expect('/platform/property/workspaces' in published).toBe(true));
    expect(published['/platform/property/workspaces']).toBeNull();
  });

  it('counts the HR & Payroll requests from Fleet and Property in their menu badges', async () => {
    const off = { state: 'off' as const, module_status: null, hr_tenant_id: null };
    const at = '2026-11-20T09:00:00Z';
    api.fleet!.companies[2] = { ...api.fleet!.companies[2], hr: off, hr_requested_at: at };
    api.property!.workspaces[0] = { ...api.property!.workspaces[0], hr: off, hr_requested_at: at };
    // switched on already: not counted
    api.property!.workspaces[1] = { ...api.property!.workspaces[1], hr: { ...off, state: 'on' }, hr_requested_at: at };
    const published: Record<string, unknown> = {};
    render(
      <ConsoleBadgesContext.Provider value={(path, badge) => { published[path] = badge; }}>
        <MemoryRouter>
          <OverviewPage />
        </MemoryRouter>
      </ConsoleBadgesContext.Provider>
    );
    await waitFor(() =>
      expect(published['/platform/fleet/companies']).toEqual({ count: 3, label: '2 waiting for approval, 1 asking for HR & Payroll' })
    );
    await waitFor(() => expect(published['/platform/property/workspaces']).toEqual({ count: 1, label: '1 asking for HR & Payroll' }));
  });
});
