import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../../lib/adminApi';
import type { MinistryOrganisation, MinistryOrganisationsList, NewMinistryOrganisation } from '../../lib/platformMinistry';

const api = vi.hoisted(() => ({
  role: 'owner' as import('../../lib/platformRoles').PlatformRole | null,
  organisations: [] as MinistryOrganisation[],
  platform: { ok: true } as MinistryOrganisationsList['platform'],
  listErrors: [] as Error[],
  listCalls: 0,
  decisions: [] as unknown[][],
  decisionError: null as Error | null,
  created: [] as NewMinistryOrganisation[],
  createError: null as Error | null,
}));
vi.mock('../../lib/supabase', () => ({ supabase: {} }));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: toast }));
vi.mock('../../lib/platformRoles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformRoles')>()),
  myPlatformRole: () => Promise.resolve(api.role),
}));
vi.mock('../../lib/platformMinistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformMinistry')>()),
  listMinistryOrganisations: async () => {
    api.listCalls += 1;
    const error = api.listErrors.shift();
    if (error) throw error;
    return { organizations: api.organisations, truncated: false, platform: api.platform };
  },
  setMinistryOrganisationStatus: async (id: string, action: string, reason: string) => {
    api.decisions.push([id, action, reason]);
    if (api.decisionError) throw api.decisionError;
    const to = { approve: 'active', reject: 'rejected', suspend: 'suspended', reactivate: 'active' }[action] ?? 'active';
    return { organization_id: id, status: to, status_reason: reason.trim() || null };
  },
  createMinistryOrganisation: (input: NewMinistryOrganisation) => {
    api.created.push(input);
    if (api.createError) return Promise.reject(api.createError);
    return Promise.resolve(organisation('new1', 'Harvest Mission', null, { registration_pending: true, director_pending: true, churches: 0 }));
  },
}));

import MinistryOrganisationsPage from './MinistryOrganisationsPage';

function organisation(id: string, name: string, status: string | null, extra: Partial<MinistryOrganisation> = {}): MinistryOrganisation {
  return {
    id, name, ministry_status: 'active', created_at: '2026-12-01T08:00:00Z', platform_organization_id: status ? `org-${id}` : null,
    registration_pending: false, director_pending: false, churches: 12, leaders: 30, disciples: 400, baptisms: 25, missionaries: 4,
    active_field_phones: 6, records_awaiting_approval: 3, last_sync_at: '2026-12-14T09:00:00Z', in_ministry: true,
    organization_id: status ? `org-${id}` : null, status, status_reason: null, owner_email: null,
    ...extra,
  };
}

afterEach(cleanup);
beforeEach(() => {
  api.role = 'owner';
  api.platform = { ok: true };
  api.organisations = [
    organisation('o1', 'Grace Church', 'active'),
    organisation('o2', 'New Hope', 'pending', { churches: 3 }),
    organisation('o3', 'Paused Mission', 'suspended', { status_reason: 'Unpaid' }),
    organisation('o4', 'Fresh Start', null, { registration_pending: true, churches: 0 }),
  ];
  api.listErrors = [];
  api.listCalls = 0;
  api.decisions = [];
  api.decisionError = null;
  api.created = [];
  api.createError = null;
  toast.mockReset();
  toast.success.mockReset();
  toast.error.mockReset();
});

const renderPage = () =>
  render(
    <MemoryRouter>
      <MinistryOrganisationsPage />
    </MemoryRouter>
  );
const rowOf = async (name: string) => (await screen.findByRole('button', { name })).closest('tr') as HTMLElement;
const stat = (label: string) => screen.getByText(label, { selector: 'div' }).nextElementSibling?.textContent;

describe('the Ministry organisations page', () => {
  it('is for platform admins only', async () => {
    api.role = null;
    renderPage();
    expect(await screen.findByText('Only Figbloom platform admins can see Ministry organisations.')).toBeTruthy();
    expect(api.listCalls).toBe(0);
  });

  it('lists the organisations with their totals and the decisions each allows', async () => {
    renderPage();
    await rowOf('Grace Church');
    expect(stat('Organisations')).toBe('4');
    expect(stat('Waiting for approval')).toBe('1');
    expect(within(await rowOf('Grace Church')).getByText('Suspend')).toBeTruthy();
    const pending = await rowOf('New Hope');
    expect(within(pending).getByText('Approve')).toBeTruthy();
    expect(within(pending).getByText('Reject')).toBeTruthy();
    expect(within(await rowOf('Paused Mission')).getByText('Reactivate')).toBeTruthy();
    expect(within(await rowOf('Fresh Start')).getByText('Not on the platform yet')).toBeTruthy();
    expect(within(await rowOf('Fresh Start')).queryByRole('button', { name: /Approve|Suspend/ })).toBeNull();
  });

  it('shows the list without decisions or New organisation for a viewer', async () => {
    api.role = 'viewer';
    renderPage();
    await rowOf('New Hope');
    expect(within(await rowOf('New Hope')).queryByText('Approve')).toBeNull();
    expect(screen.queryByRole('button', { name: 'New organisation' })).toBeNull();
  });

  it("says Ministry isn't connected yet", async () => {
    api.listErrors = [new ApiError("Figbloom Ministry isn't connected to the console yet.", 503, 'ministry_not_connected')];
    renderPage();
    expect(await screen.findByText("Ministry isn't connected to the console yet")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it("offers nothing to decide when the platform can't be read", async () => {
    api.platform = { ok: false, code: 'platform_unavailable', message: 'timed out' };
    renderPage();
    await rowOf('New Hope');
    expect(screen.getByRole('note').textContent).toMatch(/couldn't be read \(timed out\)/);
    expect(within(await rowOf('New Hope')).queryByText('Approve')).toBeNull();
  });

  it('approves a pending organisation without a reason, and the row follows', async () => {
    renderPage();
    fireEvent.click(within(await rowOf('New Hope')).getByText('Approve'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(api.decisions).toEqual([['org-o2', 'approve', '']]));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('New Hope: active. Figbloom Ministry applies it within a minute.'));
    expect(within(await rowOf('New Hope')).getByText('Active')).toBeTruthy();
  });

  it('rejects only with a reason', async () => {
    renderPage();
    fireEvent.click(within(await rowOf('New Hope')).getByText('Reject'));
    const dialog = await screen.findByRole('dialog');
    const button = within(dialog).getByRole('button', { name: 'Reject' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(/Why\?/), { target: { value: 'Not a ministry' } });
    fireEvent.click(button);
    await waitFor(() => expect(api.decisions).toEqual([['org-o2', 'reject', 'Not a ministry']]));
    expect(within(await rowOf('New Hope')).getByText('Not approved')).toBeTruthy();
  });

  it("shows the platform's refusal and keeps the dialog open", async () => {
    api.decisionError = new ApiError("A suspended organisation can't be reactivated.", 409, 'invalid_transition');
    renderPage();
    fireEvent.click(within(await rowOf('Paused Mission')).getByText('Reactivate'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Reactivate' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("A suspended organisation can't be reactivated."));
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

describe('New organisation', () => {
  const fill = (dialog: HTMLElement, values: Record<string, string>) => {
    for (const [label, value] of Object.entries(values)) fireEvent.change(within(dialog).getByLabelText(label), { target: { value } });
  };

  it('creates it through Ministry, and it appears in the list', async () => {
    renderPage();
    await rowOf('Grace Church');
    fireEvent.click(screen.getByRole('button', { name: 'New organisation' }));
    const dialog = await screen.findByRole('dialog');
    const submit = within(dialog).getByRole('button', { name: 'Create organisation' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fill(dialog, { 'Organisation name': 'Harvest Mission', "Director's name": 'Wanjiru Kamau', "Director's email": 'wanjiru@harvest.org', 'Country code (optional)': 'KE' });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(api.created).toEqual([{ name: 'Harvest Mission', directorName: 'Wanjiru Kamau', directorEmail: 'wanjiru@harvest.org', country: 'KE' }]));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(toast.success).toHaveBeenCalledWith('Harvest Mission created in Figbloom Ministry. wanjiru@harvest.org can sign in once you approve it.');
    expect(within(await rowOf('Harvest Mission')).getByText("Director hasn't signed in yet")).toBeTruthy();
    expect(stat('Organisations')).toBe('5');
  });

  it("shows the API's field errors next to their fields, and keeps the form", async () => {
    api.createError = new ApiError('An organisation with that name exists', 409, 'duplicate_name', [{ path: 'name', message: 'Already taken' }]);
    renderPage();
    await rowOf('Grace Church');
    fireEvent.click(screen.getByRole('button', { name: 'New organisation' }));
    const dialog = await screen.findByRole('dialog');
    fill(dialog, { 'Organisation name': 'Grace Church', "Director's name": 'W', "Director's email": 'w@grace.org' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create organisation' }));
    const name = within(dialog).getByLabelText('Organisation name');
    await waitFor(() => expect(name.getAttribute('aria-invalid')).toBe('true'));
    expect(within(dialog).getByText('Already taken')).toBeTruthy();
    expect(within(dialog).getByRole('alert').textContent).toBe('An organisation with that name exists');
    expect((name as HTMLInputElement).value).toBe('Grace Church');
  });
});
