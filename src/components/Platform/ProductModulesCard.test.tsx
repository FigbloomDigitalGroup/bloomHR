import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ProductModules } from '../../lib/platformProductModules';

const api = vi.hoisted(() => ({
  modules: null as ProductModules | null,
  switches: [] as unknown[][],
  switchError: null as Error | null,
}));
vi.mock('../../lib/supabase', () => ({ supabase: {} }));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: toast }));
vi.mock('../../lib/platformProductModules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformProductModules')>()),
  getProductModules: async () => api.modules!,
  setProductModule: async (product: string, tenant: string, module: 'pos' | 'projects' | 'operations', on: boolean) => {
    api.switches.push([product, tenant, module, on]);
    if (api.switchError) throw api.switchError;
    const m = { ...api.modules! };
    m[module] = { on, status: on ? 'active' : 'suspended', set_up: on && module === 'projects' };
    if ((module === 'pos' || module === 'operations') && on) m.accounting = { on: true, status: 'active', set_up: true };
    return m;
  },
}));

import ProductModulesCard from './ProductModulesCard';

const off = { on: false, status: null, set_up: false };
beforeEach(() => {
  api.modules = { accounting: { on: true, status: 'active', set_up: true }, pos: off, projects: { on: true, status: 'active', set_up: true }, operations: off };
  api.switches = [];
  api.switchError = null;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const renderCard = (canManage = true, tenant: string | null = 't-1', hasAdmin = true) =>
  render(<ProductModulesCard product="accounting" name="Acme" platformTenantId={tenant} canManage={canManage} hasAdmin={hasAdmin} />);

const rowOf = async (label: string) => (await screen.findByText(label, { selector: 'dt' })).parentElement as HTMLElement;

describe('ProductModulesCard', () => {
  it('shows POS and Projects, On or Off', async () => {
    renderCard();
    expect(within(await rowOf('POS')).getByText('Off')).toBeTruthy();
    expect(within(await rowOf('Projects')).getByText('On')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Switch on POS for Acme' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Switch off Projects for Acme' })).toBeTruthy();
  });

  it('switching POS on asks first, and says Accounting is switched on too', async () => {
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Switch on POS for Acme' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Switch on POS for Acme?')).toBeTruthy();
    expect(within(dialog).getByText(/Accounting is switched on too/)).toBeTruthy();
    expect(api.switches).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Switch on' }));
    await waitFor(() => expect(api.switches).toEqual([['accounting', 't-1', 'pos', true]]));
    expect(within(await rowOf('POS')).getByText('On')).toBeTruthy();
    expect(toast.success).toHaveBeenCalledWith('Acme: POS is on, and Accounting with it.');
  });

  it('switching Operations on asks first, and says Accounting is switched on too', async () => {
    renderCard();
    expect(within(await rowOf('Operations')).getByText('Off')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Switch on Operations for Acme' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Accounting is switched on too, because Operations needs it/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Switch on' }));
    await waitFor(() => expect(api.switches).toEqual([['accounting', 't-1', 'operations', true]]));
    expect(toast.success).toHaveBeenCalledWith('Acme: Operations is on, and Accounting with it.');
  });

  it('switching Projects off', async () => {
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Switch off Projects for Acme' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByText(/Accounting/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Switch off' }));
    await waitFor(() => expect(api.switches).toEqual([['accounting', 't-1', 'projects', false]]));
    expect(within(await rowOf('Projects')).getByText('Off')).toBeTruthy();
  });

  it('a suspended product shows Off, and Switch on sets it back on', async () => {
    api.modules = { ...api.modules!, projects: { on: false, status: 'suspended', set_up: true } };
    renderCard();
    expect(within(await rowOf('Projects')).getByText('Off')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Switch on Projects for Acme' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Switch on' }));
    await waitFor(() => expect(api.switches).toEqual([['accounting', 't-1', 'projects', true]]));
    expect(within(await rowOf('Projects')).getByText('On')).toBeTruthy();
  });

  it("shows the platform's refusal and changes nothing", async () => {
    api.switchError = new Error('POS is on for this account and needs Accounting at least as on as POS (status and trial end): change POS first');
    renderCard();
    fireEvent.click(await screen.findByRole('button', { name: 'Switch on POS for Acme' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Switch on' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('change POS first')));
    expect(within(await rowOf('POS')).getByText('Off')).toBeTruthy();
  });

  it('support and viewers see the state but no buttons', async () => {
    renderCard(false);
    expect(within(await rowOf('POS')).getByText('Off')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Switch/ })).toBeNull();
  });

  it('no admin email: switching on is refused with a plain message, without asking the platform', async () => {
    renderCard(true, 't-1', false);
    fireEvent.click(await screen.findByRole('button', { name: 'Switch on POS for Acme' }));
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/^Acme has no admin with an email address, and Figbloom POS needs one/));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.switches).toEqual([]);
    // switching off needs no admin
    fireEvent.click(screen.getByRole('button', { name: 'Switch off Projects for Acme' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('on but not set up by the product: "Not set up" with Set up again, which asks again', async () => {
    api.modules = { ...api.modules!, pos: { on: true, status: 'active', set_up: false } };
    renderCard();
    const row = await rowOf('POS');
    expect(within(row).getByText('Not set up')).toBeTruthy();
    expect(within(await rowOf('Projects')).queryByText('Not set up')).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: 'Set up POS again for Acme' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Set up POS again for Acme?')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Set up again' }));
    await waitFor(() => expect(api.switches).toEqual([['accounting', 't-1', 'pos', true]]));
    expect(toast.success).toHaveBeenCalledWith('Acme: Figbloom POS was asked to set it up again.');
  });

  it('support and viewers get no Set up again', async () => {
    api.modules = { ...api.modules!, pos: { on: true, status: 'active', set_up: false } };
    renderCard(false);
    expect(within(await rowOf('POS')).getByText('Not set up')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Set up/ })).toBeNull();
  });

  it('nothing without a platform account', () => {
    const { container } = renderCard(true, null);
    expect(container.textContent).toBe('');
  });
});
