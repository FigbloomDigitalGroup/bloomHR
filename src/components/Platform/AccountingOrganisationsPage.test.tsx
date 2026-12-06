import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../../lib/adminApi';
import type {
  AccountingCounts, AccountingOrganisation, AccountingOrganisationsList, NewAccountingOrganisation,
} from '../../lib/platformAccounting';

const api = vi.hoisted(() => ({
  role: 'owner' as import('../../lib/platformRoles').PlatformRole | null,
  organisations: [] as AccountingOrganisation[],
  platform: { ok: true } as AccountingOrganisationsList['platform'],
  listErrors: [] as Error[],
  listCalls: 0,
  decisions: [] as unknown[][],
  decisionError: null as Error | null,
  created: [] as NewAccountingOrganisation[],
  createError: null as Error | null,
  detail: null as AccountingOrganisation | null,
  hrEnabled: [] as string[],
  hrError: null as Error | null,
  adminsInvited: 1,
  hrReads: [] as string[],
  hrAnswers: [] as (import('../../lib/platformAccounting').AccountingHr | Error)[],
  detailWait: null as Promise<void> | null,
  // held answers, for the tests where requests overlap
  listWait: null as Promise<void> | null,
  enableWait: null as Promise<void> | null,
  statusWait: null as Promise<void> | null,
  statusNull: false,
}));
vi.mock('../../lib/supabase', () => ({ supabase: {} }));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: toast }));
vi.mock('../../lib/platformRoles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformRoles')>()),
  myPlatformRole: () => Promise.resolve(api.role),
}));
vi.mock('../../lib/platformAccounting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformAccounting')>()),
  listAccountingOrganisations: async () => {
    api.listCalls += 1;
    const error = api.listErrors.shift();
    const organizations = api.organisations;
    if (api.listCalls > 1 && api.listWait) await api.listWait;
    if (error) throw error;
    return { organizations, truncated: false, platform: api.platform };
  },
  getAccountingOrganisation: async (id: string) => {
    if (api.detailWait) await api.detailWait;
    if (api.detail && api.detail.id === id) return api.detail;
    throw new Error('no');
  },
  getAccountingHr: (tenant: string) => {
    api.hrReads.push(tenant);
    const next = api.hrAnswers.shift();
    if (!next) return Promise.resolve({ state: 'enabling', module_status: 'active', hr_tenant_id: null });
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  },
  setAccountingOrganisationStatus: async (id: string, action: string, reason: string) => {
    api.decisions.push([id, action, reason]);
    if (api.statusWait) await api.statusWait;
    if (api.decisionError) throw api.decisionError;
    if (api.statusNull) return null;
    const to = action === 'suspend' ? 'suspended' : 'active';
    return { organization_id: id, status: to, status_reason: reason.trim() || null };
  },
  enableAccountingHr: async (tenant: string) => {
    api.hrEnabled.push(tenant);
    if (api.enableWait) await api.enableWait;
    if (api.hrError) throw api.hrError;
    return { hr: { state: 'enabling', module_status: 'active', hr_tenant_id: null }, admins_invited: api.adminsInvited };
  },
  createAccountingOrganisation: (input: NewAccountingOrganisation) => {
    api.created.push(input);
    if (api.createError) return Promise.reject(api.createError);
    return Promise.resolve(organisation('new1', 'Acme Insurance', null, {
      slug: 'acme', admin_name: input.adminName, admin_email: input.adminEmail,
    }, { active_members: 0, pending_invitations: 1, expenses_this_month: 0, invoices_this_month: 0, open_approvals: 0, connected_integrations: [] }));
  },
}));

import AccountingOrganisationsPage from './AccountingOrganisationsPage';

function organisation(
  id: string, name: string, status: string | null, extra: Partial<AccountingOrganisation> = {}, counts: Partial<AccountingCounts> = {}
): AccountingOrganisation {
  return {
    id, name, slug: name.toLowerCase().replace(/\s+/g, '-'), accounting_status: status ?? 'active', created_at: '2026-10-01T08:00:00Z',
    admin_name: `Admin ${name}`, admin_email: `admin@${id}.co.ke`,
    counts: {
      active_members: 7, pending_invitations: 1, expenses_this_month: 42, invoices_this_month: 18, open_approvals: 3,
      connected_integrations: ['eTIMS', 'Paystack'], ...counts,
    },
    last_activity_at: '2026-11-18T07:55:00Z',
    platform_organization_id: status ? `org-${id}` : null, in_accounting: true, organization_id: status ? `org-${id}` : null, status, status_reason: null,
    ...extra,
  };
}

afterEach(cleanup);
beforeEach(() => {
  api.role = 'owner';
  api.platform = { ok: true };
  api.organisations = [
    organisation('o1', 'Figbloom', 'active'),
    organisation('o2', 'Paused Ltd', 'suspended', { accounting_status: 'suspended', status_reason: 'Unpaid' }),
    organisation('o3', 'Fresh Start', null, { admin_name: null, admin_email: null, last_activity_at: null }, { active_members: 0 }),
  ];
  api.listErrors = [];
  api.listCalls = 0;
  api.decisions = [];
  api.decisionError = null;
  api.created = [];
  api.createError = null;
  api.detail = null;
  api.hrEnabled = [];
  api.hrError = null;
  api.adminsInvited = 1;
  api.hrReads = [];
  api.hrAnswers = [];
  api.detailWait = null;
  api.listWait = null;
  api.enableWait = null;
  api.statusWait = null;
  api.statusNull = false;
  toast.mockReset();
  toast.success.mockReset();
  toast.error.mockReset();
});

const renderPage = () =>
  render(
    <MemoryRouter>
      <AccountingOrganisationsPage />
    </MemoryRouter>
  );
const rowOf = async (name: string) => (await screen.findByRole('button', { name })).closest('tr') as HTMLElement;
const stat = (label: string) => screen.getByText(label, { selector: 'div' }).nextElementSibling?.textContent;

describe('the Accounting organisations page', () => {
  it('is for platform admins only', async () => {
    api.role = null;
    renderPage();
    expect(await screen.findByText('Only Figbloom platform admins can see Accounting organisations.')).toBeTruthy();
    expect(api.listCalls).toBe(0);
  });

  it("lists each organisation with Accounting's summary and its status", async () => {
    renderPage();
    const figbloom = await rowOf('Figbloom');
    expect(within(figbloom).getByText('figbloom')).toBeTruthy();
    expect(within(figbloom).getByText('Active')).toBeTruthy();
    expect(within(figbloom).getByText('Admin Figbloom')).toBeTruthy();
    expect(within(figbloom).getByText('admin@o1.co.ke')).toBeTruthy();
    expect(within(figbloom).getByText('7')).toBeTruthy();
    expect(within(figbloom).getByText('1 Oct 2026')).toBeTruthy();
    expect(within(await rowOf('Paused Ltd')).getByText('Unpaid')).toBeTruthy();
    // not on the platform yet: Accounting's own status, and nothing to do yet
    const fresh = await rowOf('Fresh Start');
    expect(within(fresh).getByText('Active')).toBeTruthy();
    expect(within(fresh).queryByText('Suspend')).toBeNull();
  });

  it('never shows amounts: the table has no such column', async () => {
    renderPage();
    await rowOf('Figbloom');
    const headers = screen.getAllByRole('columnheader').map((h) => h.textContent);
    expect(headers).toEqual(['Organisation', 'Slug', 'Status', 'Admin', 'Members', 'HR & Payroll', 'Last activity', 'Created', '']);
  });

  it('shows the totals', async () => {
    renderPage();
    await rowOf('Figbloom');
    expect(stat('Organisations')).toBe('3');
    expect(stat('Active')).toBe('2');
    expect(stat('Suspended')).toBe('1');
  });

  it('filters by status and searches by organisation or admin', async () => {
    renderPage();
    await rowOf('Figbloom');
    fireEvent.click(screen.getByRole('tab', { name: 'Suspended (1)' }));
    expect(screen.queryByRole('button', { name: 'Figbloom' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Paused Ltd' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'All' }));
    const search = screen.getByPlaceholderText('Search by organisation or admin');
    fireEvent.change(search, { target: { value: 'admin@o2' } });
    expect(screen.getByRole('button', { name: 'Paused Ltd' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Figbloom' })).toBeNull();
    fireEvent.change(search, { target: { value: 'nothing like it' } });
    expect(screen.getByText('No organisations match.')).toBeTruthy();
  });

  it("opens an organisation's details with its counts, refreshed from Accounting", async () => {
    api.detail = organisation('o1', 'Figbloom', 'active', {}, { open_approvals: 4 });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Figbloom' }));
    const dialog = await screen.findByRole('dialog');
    const details = within(dialog).getByLabelText('Organisation details');
    expect(within(details).getByText('Pending invitations')).toBeTruthy();
    expect(within(details).getByText('Expenses this month')).toBeTruthy();
    expect(within(details).getByText('42')).toBeTruthy();
    expect(within(details).getByText('Invoices this month')).toBeTruthy();
    expect(within(details).getByText('18')).toBeTruthy();
    expect(within(details).getByText('eTIMS, Paystack')).toBeTruthy();
    expect(await within(details).findByText('4')).toBeTruthy();
    expect(within(details).getByText('Open approvals')).toBeTruthy();
    expect(within(details).getByText('org-o1')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Suspend' })).toBeTruthy();
  });

  it("before Accounting has registered it: Suspend is off, and says why", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Fresh Start' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('not registered yet')).toBeTruthy();
    expect(within(dialog).getByRole('note').textContent).toMatch(/registers a new organisation with the Figbloom platform shortly after creating it/);
    expect((within(dialog).getByRole('button', { name: 'Suspend' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says Accounting isn't connected to the console yet (503), with no retry", async () => {
    api.listErrors = [new ApiError("Figbloom Accounting isn't connected to the console yet.", 503, 'accounting_not_connected')];
    renderPage();
    expect(await screen.findByText("Accounting isn't connected to the console yet")).toBeTruthy();
    expect(screen.getByText(/ACCOUNTING_PLATFORM_URL and ACCOUNTING_PLATFORM_SECRET/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New organisation' })).toBeNull();
  });

  it("says Accounting didn't answer (502), and tries again", async () => {
    api.listErrors = [new ApiError("Figbloom Accounting didn't answer. Try again.", 502, 'accounting_unavailable')];
    renderPage();
    expect(await screen.findByText("Figbloom Accounting didn't answer, try again")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await rowOf('Figbloom')).toBeTruthy();
    expect(api.listCalls).toBe(2);
  });

  it('without the platform, lists the organisations with a note, and offers no actions', async () => {
    api.platform = { ok: false, code: 'platform_not_connected', message: "The Figbloom platform isn't connected to the console yet." };
    api.organisations = api.organisations.map((o) => ({ ...o, status: null, organization_id: null }));
    renderPage();
    await rowOf('Figbloom');
    expect(screen.getByRole('note').textContent).toMatch(/The Figbloom platform isn't connected to the console/);
    for (const a of ['Suspend', 'Reactivate']) expect(screen.queryByText(a)).toBeNull();
  });
});

describe('the Accounting organisations page: suspend and reactivate by role', () => {
  const actionsOf = async (name: string) => {
    const row = await rowOf(name);
    return ['Suspend', 'Reactivate'].filter((a) => within(row).queryByText(a));
  };

  it.each(['owner', 'admin'] as const)('%s suspends and reactivates', async (role) => {
    api.role = role;
    renderPage();
    expect(await actionsOf('Figbloom')).toEqual(['Suspend']);
    expect(await actionsOf('Paused Ltd')).toEqual(['Reactivate']);
    expect(await actionsOf('Fresh Start')).toEqual([]);
  });

  it.each(['support', 'viewer'] as const)('%s sees every organisation but changes nothing, and creates nothing', async (role) => {
    api.role = role;
    renderPage();
    await rowOf('Figbloom');
    for (const a of ['Suspend', 'Reactivate']) expect(screen.queryByText(a)).toBeNull();
    expect(screen.queryByRole('button', { name: 'New organisation' })).toBeNull();
  });

  it("suspends only with a reason, on the platform (by the platform's ID), and the row follows", async () => {
    renderPage();
    fireEvent.click(within(await rowOf('Figbloom')).getByText('Suspend'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('alert').textContent).toMatch(/^Suspends the organisation/);
    const button = within(dialog).getByRole('button', { name: 'Suspend' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(/Why\?/), { target: { value: 'Unpaid' } });
    fireEvent.click(button);
    await waitFor(() => expect(api.decisions).toEqual([['org-o1', 'suspend', 'Unpaid']]));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Figbloom: suspended. Figbloom Accounting applies it shortly.'));
    expect(within(await rowOf('Figbloom')).getByText('Suspended')).toBeTruthy();
  });

  it('reactivates without a reason', async () => {
    renderPage();
    fireEvent.click(within(await rowOf('Paused Ltd')).getByText('Reactivate'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Reactivate' }));
    await waitFor(() => expect(api.decisions).toEqual([['org-o2', 'reactivate', '']]));
  });

  it("shows the platform's refusal and keeps the dialog open", async () => {
    api.decisionError = new ApiError("An active organisation can't be reactivated.", 409, 'invalid_transition');
    renderPage();
    fireEvent.click(within(await rowOf('Paused Ltd')).getByText('Reactivate'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Reactivate' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("An active organisation can't be reactivated."));
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

describe('New organisation', () => {
  const fill = (dialog: HTMLElement, values: Record<string, string>) => {
    for (const [label, value] of Object.entries(values)) fireEvent.change(within(dialog).getByLabelText(label), { target: { value } });
  };

  it('creates it through Accounting, and it appears in the list', async () => {
    renderPage();
    await rowOf('Figbloom');
    fireEvent.click(screen.getByRole('button', { name: 'New organisation' }));
    const dialog = await screen.findByRole('dialog');
    const submit = within(dialog).getByRole('button', { name: 'Create organisation' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fill(dialog, { 'Organisation name': 'Acme Insurance', "Admin's name": 'Wanjiru Kamau', "Admin's email": 'wanjiru@acme.co.ke' });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(api.created).toEqual([{ name: 'Acme Insurance', slug: '', adminName: 'Wanjiru Kamau', adminEmail: 'wanjiru@acme.co.ke' }]));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(toast.success).toHaveBeenCalledWith('Acme Insurance created in Figbloom Accounting. wanjiru@acme.co.ke has been invited.');
    expect(within(await rowOf('Acme Insurance')).getByText('acme')).toBeTruthy();
    expect(stat('Organisations')).toBe('4');
  });

  it("shows the API's field errors next to their fields, and keeps the form", async () => {
    api.createError = new ApiError('That slug is taken', 409, 'slug_taken', [{ path: 'slug', message: 'That slug is taken' }]);
    renderPage();
    await rowOf('Figbloom');
    fireEvent.click(screen.getByRole('button', { name: 'New organisation' }));
    const dialog = await screen.findByRole('dialog');
    fill(dialog, { 'Organisation name': 'Acme', 'Slug (optional)': 'figbloom', "Admin's name": 'W', "Admin's email": 'w@acme.co.ke' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create organisation' }));
    const slug = within(dialog).getByLabelText('Slug (optional)');
    await waitFor(() => expect(slug.getAttribute('aria-invalid')).toBe('true'));
    expect(within(dialog).getByText('That slug is taken')).toBeTruthy();
    // the same message isn't repeated under the form
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(within(dialog).getByLabelText('Organisation name').getAttribute('aria-invalid')).toBeNull();
    expect((within(dialog).getByLabelText('Organisation name') as HTMLInputElement).value).toBe('Acme');
  });

  it('shows any other refusal under the form', async () => {
    api.createError = new ApiError("Figbloom Accounting didn't answer. Try again.", 502, 'accounting_unavailable');
    renderPage();
    await rowOf('Figbloom');
    fireEvent.click(screen.getByRole('button', { name: 'New organisation' }));
    const dialog = await screen.findByRole('dialog');
    fill(dialog, { 'Organisation name': 'Acme', "Admin's name": 'W', "Admin's email": 'w@acme.co.ke' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create organisation' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe("Figbloom Accounting didn't answer. Try again.");
  });
});

describe('HR & Payroll per Accounting organisation (as for Fleet companies)', () => {
  const off = { state: 'off' as const, module_status: null, hr_tenant_id: null };
  const withHr = () => {
    api.organisations = [
      organisation('o1', 'Figbloom Digital Group', 'active', { platform_tenant_id: 't-1', hr: off }),
      organisation('o2', 'Kiruti Farms LTD', 'active', { platform_tenant_id: 't-2', hr: { state: 'on', module_status: 'active', hr_tenant_id: 'hr-2' } }),
      organisation('o3', 'Fresh Start', null, { platform_tenant_id: null, hr: null }),
    ];
  };

  it('shows Off / On, and nothing for an organisation without a platform account', async () => {
    withHr();
    renderPage();
    expect(within(await rowOf('Figbloom Digital Group')).getByText('Off')).toBeTruthy();
    expect(within(await rowOf('Kiruti Farms LTD')).getByText('On')).toBeTruthy();
    const fresh = await rowOf('Fresh Start');
    expect(within(fresh).getByText('—', { selector: 'span[title]' })).toBeTruthy();
    expect(within(fresh).queryByRole('button', { name: /Enable HR/ })).toBeNull();
  });

  it('an owner enables it after confirming: the platform is asked, the organisation shows Enabling', async () => {
    withHr();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Enable HR & Payroll for Figbloom Digital Group' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Switch HR & Payroll on for Figbloom Digital Group?')).toBeTruthy();
    expect(within(dialog).getByText(/emails the organisation's admin an invitation/)).toBeTruthy();
    expect(api.hrEnabled).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Enable' }));
    await waitFor(() => expect(api.hrEnabled).toEqual(['t-1']));
    expect(within(await rowOf('Figbloom Digital Group')).getByText('Enabling')).toBeTruthy();
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("invites the organisation's admin"));
  });

  it("shows the refusal and keeps it Off", async () => {
    withHr();
    api.hrError = new ApiError('Only an owner or admin can switch HR & Payroll on for an organisation.', 403, 'forbidden');
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Enable HR & Payroll for Figbloom Digital Group' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Enable' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Only an owner or admin can switch HR & Payroll on for an organisation.'));
    expect(within(await rowOf('Figbloom Digital Group')).getByText('Off')).toBeTruthy();
  });

  it('support and viewers see the state but no Enable', async () => {
    for (const role of ['support', 'viewer'] as const) {
      withHr();
      api.role = role;
      renderPage();
      expect(within(await rowOf('Figbloom Digital Group')).getByText('Off')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Enable HR/ })).toBeNull();
      cleanup();
    }
  });

  it('without the platform: no Enable', async () => {
    withHr();
    api.platform = { ok: false, code: 'platform_not_connected', message: 'Not connected' };
    renderPage();
    await rowOf('Figbloom Digital Group');
    expect(screen.queryByRole('button', { name: /Enable HR/ })).toBeNull();
  });

  it('the details show it too', async () => {
    withHr();
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Kiruti Farms LTD' }));
    const details = await screen.findByRole('dialog');
    expect(within(details).getByText('HR & Payroll')).toBeTruthy();
    expect(within(details).getByText('On')).toBeTruthy();
  });

  const enableFigbloom = async () => {
    const buttons = await screen.findAllByRole('button', { name: 'Enable HR & Payroll for Figbloom Digital Group' });
    fireEvent.click(buttons[buttons.length - 1]);
    const dialogs = await screen.findAllByRole('dialog');
    fireEvent.click(within(dialogs[dialogs.length - 1]).getByRole('button', { name: 'Enable' }));
    await waitFor(() => expect(api.hrEnabled).toEqual(['t-1']));
  };

  it('no admin sent (Accounting gave none, or was down): a warning to use Invite admin, not the usual message', async () => {
    withHr();
    api.adminsInvited = 0;
    renderPage();
    await enableFigbloom();
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringContaining('no admin was invited'), expect.anything()));
    expect(toast.mock.calls[0][0]).toMatch(/Use Invite admin/);
    expect(toast.success).not.toHaveBeenCalled();
    expect(within(await rowOf('Figbloom Digital Group')).getByText('Enabling')).toBeTruthy();
  });

  it('no Enable for an organisation that is not active (suspended), though its state shows', async () => {
    api.organisations = [
      organisation('o1', 'Paused Ltd', 'suspended', { platform_tenant_id: 't-1', hr: off }),
      organisation('o2', 'Kiruti Farms LTD', 'suspended', { platform_tenant_id: 't-2', hr: { state: 'on', module_status: 'active', hr_tenant_id: 'hr-2' } }),
    ];
    renderPage();
    expect(within(await rowOf('Paused Ltd')).getByText('Off')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Enable HR/ })).toBeNull();
    // once On, Invite admin still works
    expect(screen.getByRole('button', { name: 'Invite an HR admin for Kiruti Farms LTD' })).toBeTruthy();
  });

  it("a details answer asked for before Enable can't bring Off (and Enable) back", async () => {
    withHr();
    let release!: () => void;
    api.detailWait = new Promise<void>((r) => (release = r));
    api.detail = organisation('o1', 'Figbloom Digital Group', 'active', { platform_tenant_id: 't-1', hr: off });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Figbloom Digital Group' }));
    await enableFigbloom();
    const details = screen.getAllByRole('dialog')[0];
    await waitFor(() => expect(within(details).getByText('Enabling')).toBeTruthy());
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(within(details).getByText('Enabling')).toBeTruthy();
    expect(within(details).queryByRole('button', { name: /Enable HR/ })).toBeNull();
    expect(api.hrEnabled).toEqual(['t-1']);
  });

  it('while Enabling, asks about that organisation only, keeps asking after a failure, and updates the open details', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      withHr();
      renderPage();
      await enableFigbloom();
      fireEvent.click(await screen.findByRole('button', { name: 'Figbloom Digital Group' }));
      api.hrAnswers = [new Error('platform down'), { state: 'on', module_status: 'active', hr_tenant_id: 'hr-1' }];
      await vi.advanceTimersByTimeAsync(10_000);
      await waitFor(() => expect(api.hrReads).toEqual(['t-1']));
      await vi.advanceTimersByTimeAsync(10_000);
      await waitFor(() => expect(api.hrReads).toEqual(['t-1', 't-1']));
      const details = screen.getAllByRole('dialog')[0];
      await waitFor(() => expect(within(details).getByText('On')).toBeTruthy());
      expect(within(await rowOf('Figbloom Digital Group')).getByText('On')).toBeTruthy();
      // the whole list was read once, at the start
      expect(api.listCalls).toBe(1);
      // nothing Enabling any more: no more asking
      await vi.advanceTimersByTimeAsync(30_000);
      expect(api.hrReads).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  const held = () => {
    let release!: () => void;
    const wait = new Promise<void>((r) => (release = r));
    return { wait, release };
  };
  const suspendAccountingOther = async () => {
    fireEvent.click(within(await rowOf('Kiruti Farms LTD')).getByText('Suspend'));
    const dialogs = await screen.findAllByRole('dialog');
    const dialog = dialogs[dialogs.length - 1];
    fireEvent.change(within(dialog).getByLabelText(/Why\?/), { target: { value: 'Unpaid' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Suspend' }));
  };

  it("a list read that overlaps an Enable is still shown, with the Enable's state put back over it", async () => {
    withHr();
    const enabling = held();
    const listing = held();
    api.enableWait = enabling.wait;
    api.listWait = listing.wait;
    api.statusNull = true; // the platform's answer has no organisation: the page reads the list again
    renderPage();
    await enableFigbloom();
    // while the Enable is in flight, a status change makes the page read the list again
    await suspendAccountingOther();
    await waitFor(() => expect(api.listCalls).toBe(2));
    enabling.release();
    await new Promise((r) => setTimeout(r, 20));
    listing.release();
    // the list shows (not the loader for good), and the organisation stays Enabling though the list said Off
    expect(within(await rowOf('Figbloom Digital Group')).getByText('Enabling')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Enable HR & Payroll for Figbloom Digital Group/ })).toBeNull();
  });

  it('a status change keeps the HR states learnt while it was being saved', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      withHr();
      renderPage();
      await enableFigbloom();
      const saving = held();
      api.statusWait = saving.wait;
      await suspendAccountingOther();
      await waitFor(() => expect(api.decisions).toHaveLength(1));
      // meanwhile the check finds HR on
      api.hrAnswers = [{ state: 'on', module_status: 'active', hr_tenant_id: 'hr-1' }];
      await vi.advanceTimersByTimeAsync(10_000);
      await waitFor(() => expect(within(screen.getAllByRole('button', { name: 'Figbloom Digital Group' })[0].closest('tr') as HTMLElement).getByText('On')).toBeTruthy());
      saving.release();
      await waitFor(() => expect(within(screen.getAllByRole('button', { name: 'Kiruti Farms LTD' })[0].closest('tr') as HTMLElement).getByText('Suspended')).toBeTruthy());
      expect(within(screen.getAllByRole('button', { name: 'Figbloom Digital Group' })[0].closest('tr') as HTMLElement).getByText('On')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});
