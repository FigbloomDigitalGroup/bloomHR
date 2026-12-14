import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ProductRequest, ProductRequestsList } from '../../lib/platformProductRequests';

const api = vi.hoisted(() => ({
  list: null as ProductRequestsList | null,
  loadError: null as Error | null,
  decisions: [] as unknown[][],
  decideError: null as Error | null,
}));
vi.mock('../../lib/supabase', () => ({ supabase: {} }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: toast }));
vi.mock('../../lib/platformProductRequests', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformProductRequests')>()),
  listProductRequests: () => (api.loadError ? Promise.reject(api.loadError) : Promise.resolve(api.list)),
  decideProductRequest: (id: string, decision: string, reason = '') => {
    api.decisions.push([id, decision, reason]);
    return api.decideError ? Promise.reject(api.decideError) : Promise.resolve();
  },
}));

import RequestsPage from './RequestsPage';

const request = (id: string, module: string, company: string, extra: Partial<ProductRequest> = {}): ProductRequest => ({
  id, module, status: 'requested',
  company: { platform_tenant_id: `t-${id}`, name: company, status: 'active' },
  requested_by: { name: 'Mike Owner', email: 'mike@figbloom.org' },
  note: null, created_at: '2026-12-09T08:00:00.000Z', module_status: null,
  decided_elsewhere: ['hr', 'schools', 'property'].includes(module),
  can_switch_on: ['pos', 'projects', 'operations', 'fleet'].includes(module),
  ...extra,
});

afterEach(cleanup);
beforeEach(() => {
  api.loadError = null;
  api.decideError = null;
  api.decisions = [];
  api.list = {
    can_decide: true,
    requests: [
      request('r-ops', 'operations', 'Figbloom Digital Group', { note: 'For the warehouse' }),
      request('r-crm', 'crm', 'Kiruti Farms'),
      request('r-hr', 'hr', 'Acme Ltd'),
      request('r-fleet', 'fleet', 'Figbloom Digital Group'),
    ],
  };
  toast.success.mockReset();
  toast.error.mockReset();
});

const rowOf = async (label: string) => screen.findByRole('listitem', { name: label });

describe('the Requests page', () => {
  it('lists open requests across products: company, product, who asked, when and the note; HR read-only', async () => {
    render(<RequestsPage />);
    const ops = await rowOf('Operations for Figbloom Digital Group');
    expect(within(ops).getByText(/Mike Owner \(mike@figbloom.org\), 9 Dec 2026/)).toBeTruthy();
    expect(within(ops).getByText(/For the warehouse/)).toBeTruthy();
    expect(within(ops).getByRole('button', { name: 'Approve' })).toBeTruthy();
    // CRM can't be switched on here, but can be declined or marked done
    const crm = await rowOf('CRM for Kiruti Farms');
    expect(within(crm).queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(within(crm).getByRole('button', { name: 'Decline' })).toBeTruthy();
    // HR decides its own companies: shown, nothing to do
    const hr = await rowOf('HR & Payroll for Acme Ltd');
    expect(within(hr).queryByRole('button')).toBeNull();
    expect(within(hr).getByText(/Decided by Figbloom HR & Payroll/)).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Requests decided by the product' })).toBeTruthy();
  });

  it('approves Operations after confirming, and takes it off the list', async () => {
    render(<RequestsPage />);
    fireEvent.click(within(await rowOf('Operations for Figbloom Digital Group')).getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Accounting is switched on too/)).toBeTruthy();
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(api.decisions).toEqual([['r-ops', 'approve', '']]));
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'Operations for Figbloom Digital Group' })).toBeNull());
    expect(toast.success).toHaveBeenCalledWith('Operations for Figbloom Digital Group: approved and switched on.');
  });

  it('approves Fleet here: no longer waiting in the product', async () => {
    render(<RequestsPage />);
    const fleet = await rowOf('Fleet for Figbloom Digital Group');
    expect(within(screen.getByRole('list', { name: 'Requests waiting for Figbloom' })).getByRole('listitem', { name: 'Fleet for Figbloom Digital Group' })).toBeTruthy();
    expect(screen.queryByText(/nothing to do on this page/)).toBeNull();
    fireEvent.click(within(fleet).getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Figbloom Fleet is switched on for this company/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(api.decisions).toEqual([['r-fleet', 'approve', '']]));
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'Fleet for Figbloom Digital Group' })).toBeNull());
  });

  it('declines with an optional reason, and marks one done', async () => {
    render(<RequestsPage />);
    fireEvent.click(within(await rowOf('CRM for Kiruti Farms')).getByRole('button', { name: 'Decline' }));
    let dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Not in Uganda yet' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(api.decisions).toEqual([['r-crm', 'decline', 'Not in Uganda yet']]));

    fireEvent.click(within(await rowOf('Operations for Figbloom Digital Group')).getByRole('button', { name: 'Mark as done' }));
    dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Mark as done' }));
    await waitFor(() => expect(api.decisions[1]).toEqual(['r-ops', 'mark-done', '']));
  });

  it("shows the backend's refusal (no admin) and keeps the request", async () => {
    api.decideError = new Error('Figbloom Digital Group has no admin with an email address in Figbloom Accounting');
    render(<RequestsPage />);
    fireEvent.click(within(await rowOf('Operations for Figbloom Digital Group')).getByRole('button', { name: 'Approve' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(api.decideError!.message));
    expect(await rowOf('Operations for Figbloom Digital Group')).toBeTruthy();
  });

  it('lets other console roles look, not decide', async () => {
    api.list!.can_decide = false;
    render(<RequestsPage />);
    const ops = await rowOf('Operations for Figbloom Digital Group');
    expect(within(ops).queryByRole('button')).toBeNull();
    expect(screen.getByText('Only owners and admins approve or decline requests.')).toBeTruthy();
  });

  it('says when nothing is waiting, and when the list could not load', async () => {
    api.list = { can_decide: true, requests: [] };
    render(<RequestsPage />);
    expect(await screen.findByText('No open requests')).toBeTruthy();
    cleanup();
    api.loadError = new Error('The Figbloom platform did not answer.');
    render(<RequestsPage />);
    expect((await screen.findByRole('alert')).textContent).toBe('The Figbloom platform did not answer.');
  });
});
