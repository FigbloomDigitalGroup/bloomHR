import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';

type AuthListener = (event: string, session: unknown) => void;

const state = vi.hoisted(() => ({
  session: null as unknown,
  admin: true,
  role: 'owner' as import('../../lib/platformRoles').PlatformRole,
  mfa: false,
  listeners: [] as ((event: string, session: unknown) => void)[],
  rpc: vi.fn(),
  from: vi.fn(),
  signOut: vi.fn(),
}));
vi.mock('../../lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: () => Promise.resolve({ data: { session: state.session } }),
      onAuthStateChange: (listener: AuthListener) => {
        state.listeners.push(listener);
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      },
      signOut: (...args: unknown[]) => state.signOut(...args),
    },
    rpc: (...args: unknown[]) => state.rpc(...args),
    // nothing in the console reads a company's tables
    from: (...args: unknown[]) => state.from(...args),
  },
}));
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../../lib/platformRates', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformRates')>()),
  isPlatformAdmin: () => Promise.resolve(state.admin),
  platformRows: () => Promise.resolve([]),
  latestApprovedMonth: () => Promise.resolve(null),
}));
vi.mock('../../lib/platformRoles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformRoles')>()),
  myPlatformRole: () => Promise.resolve(state.admin ? state.role : null),
}));
vi.mock('../../lib/platformOrganisations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformOrganisations')>()),
  listOrganisations: () => Promise.resolve([]),
  organisationTotals: () => Promise.resolve(null),
}));
vi.mock('../../lib/platformStaff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformStaff')>()),
  listPlatformStaff: () => Promise.resolve([]),
  recentPlatformAdminChanges: () => Promise.resolve([]),
}));
vi.mock('../../lib/platformSchools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformSchools')>()),
  listSchools: () => Promise.resolve({ generated_at: '2026-11-02T10:00:00Z', schools: [] }),
}));
vi.mock('../../lib/platformFleet', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformFleet')>()),
  listFleetCompanies: () => Promise.resolve({ generated_at: null, companies: [], truncated: false, platform: { ok: true } }),
}));
vi.mock('../../lib/platformCrm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformCrm')>()),
  listCrmOrganisations: () => Promise.resolve({ organizations: [], truncated: false, platform: { ok: true } }),
}));
vi.mock('../../lib/platformProperty', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformProperty')>()),
  listPropertyWorkspaces: () => Promise.resolve({ workspaces: [], truncated: false, platform: { ok: true } }),
}));
vi.mock('../../lib/platformAccounting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/platformAccounting')>()),
  listAccountingOrganisations: () => Promise.resolve({ organizations: [], truncated: false, platform: { ok: true } }),
}));
// the sign-in pages have tests of their own
vi.mock('./ConsoleLogin', () => ({ default: () => <p>Sign-in form</p> }));
vi.mock('../../pages/MFAverification', () => ({ default: () => <p>Two-step code form</p> }));
vi.mock('../../pages/UpdatePassword', () => ({ default: () => <p>New password form</p> }));

import ConsoleApp from './ConsoleApp';

const signedIn = (role?: string) => ({ user: { id: 'u1', email: 'ops@figbloom.org', user_metadata: role ? { role } : {} } });

const Where = () => <p data-testid="path">{useLocation().pathname}</p>;
const renderAt = (path = '/') =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <ConsoleApp />
      <Where />
    </MemoryRouter>
  );

afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
  // a desktop screen: jsdom has no matchMedia, which the sidebar asks whether this is a phone
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  state.session = null;
  state.admin = true;
  state.role = 'owner';
  state.mfa = false;
  state.listeners = [];
  state.rpc.mockReset().mockImplementation((name: string) =>
    Promise.resolve(name === 'mfa_required' ? { data: state.mfa, error: null } : { data: null, error: { message: `unexpected ${name}` } })
  );
  state.from.mockReset();
  state.signOut.mockReset().mockResolvedValue({ error: null });
});

describe('the Figbloom console', () => {
  it('asks a signed-out visitor to sign in, whatever the address', async () => {
    renderAt('/platform/rates');
    expect(await screen.findByText('Sign-in form')).toBeTruthy();
    expect(screen.queryByText('Figbloom console')).toBeNull();
  });

  it('keeps the password reset page', async () => {
    renderAt('/update-password');
    expect(await screen.findByText('New password form')).toBeTruthy();
  });

  it('moves on once someone signs in', async () => {
    renderAt('/login');
    await screen.findByText('Sign-in form');
    state.session = signedIn();
    act(() => state.listeners.forEach((l) => l('SIGNED_IN', state.session)));
    expect((await screen.findAllByText('Figbloom console')).length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.getByTestId('path').textContent).toBe('/platform/overview'));
  });

  it('tells someone who is not a platform admin, by name, and lets them sign out', async () => {
    state.session = signedIn('ADMIN');
    state.admin = false;
    renderAt('/platform/organisations');
    expect(await screen.findByText('No console access')).toBeTruthy();
    expect(screen.getByText('ops@figbloom.org')).toBeTruthy();
    expect(screen.queryByText('Organisations')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(state.signOut).toHaveBeenCalledWith({ scope: 'local' }));
  });

  it('opens the Overview for a platform admin in no company', async () => {
    state.session = signedIn();
    renderAt('/');
    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeTruthy();
    expect(screen.getByTestId('path').textContent).toBe('/platform/overview');
    // first in the menu, above the products
    const menu = screen.getByRole('navigation', { name: 'Console' });
    expect(within(menu).getAllByRole('link')[0].textContent).toBe('Overview');
    expect(within(menu).getByRole('link', { name: 'Overview' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByText('ops@figbloom.org')).toBeTruthy();
    expect(document.title).toBe('Figbloom console');
    // two products: each group carries its product's name
    const products = screen.getByRole('navigation', { name: 'Console' });
    expect(within(products).getByText('Figbloom HR')).toBeTruthy();
    expect(within(products).getByText('Figbloom Schools')).toBeTruthy();
    expect(state.from).not.toHaveBeenCalled();
  });

  it('opens the platform pages for a platform admin who is staff in their company', async () => {
    state.session = signedIn('STAFF');
    renderAt('/platform/rates');
    expect(await screen.findByRole('heading', { name: 'Statutory rates' })).toBeTruthy();
    expect(screen.queryByText(/staff portal/i)).toBeNull();
    const hr = within(screen.getByRole('navigation', { name: 'Console' })).getByRole('group', { name: 'Figbloom HR' });
    fireEvent.click(within(hr).getByRole('link', { name: 'Organisations' }));
    expect(await screen.findByRole('heading', { name: 'Organisations' })).toBeTruthy();
    expect(state.from).not.toHaveBeenCalled();
  });

  it('has a Staff page apart from the product menu, for a platform admin in no company', async () => {
    state.session = signedIn();
    renderAt('/platform/organisations');
    await screen.findByRole('heading', { name: 'Organisations' });
    const products = screen.getByRole('navigation', { name: 'Console' });
    expect(within(products).queryByRole('link', { name: 'Staff' })).toBeNull();
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Figbloom' })).getByRole('link', { name: 'Staff' }));
    expect(await screen.findByRole('heading', { name: 'Staff' })).toBeTruthy();
    expect(screen.getByTestId('path').textContent).toBe('/platform/staff');
    expect(state.from).not.toHaveBeenCalled();
  });

  it('opens Figbloom Schools > Schools from the product menu', async () => {
    state.session = signedIn();
    renderAt('/platform/organisations');
    await screen.findByRole('heading', { name: 'Organisations' });
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Console' })).getByRole('link', { name: 'Schools' }));
    expect(await screen.findByRole('heading', { name: 'Schools' })).toBeTruthy();
    expect(screen.getByTestId('path').textContent).toBe('/platform/schools');
    expect(await screen.findByText('No schools on Figbloom Schools yet.')).toBeTruthy();
    expect(state.from).not.toHaveBeenCalled();
  });

  it('opens Figbloom CRM > Organisations from the product menu', async () => {
    state.session = signedIn();
    renderAt('/platform/organisations');
    await screen.findByRole('heading', { name: 'Organisations' });
    const crm = within(screen.getByRole('navigation', { name: 'Console' })).getByRole('group', { name: 'Figbloom CRM' });
    fireEvent.click(within(crm).getByRole('link', { name: 'Organisations' }));
    expect(await screen.findByRole('heading', { name: 'CRM organisations' })).toBeTruthy();
    expect(screen.getByTestId('path').textContent).toBe('/platform/crm/organisations');
    expect(await screen.findByText('No organisations in Figbloom CRM yet.')).toBeTruthy();
    expect(state.from).not.toHaveBeenCalled();
  });

  it('opens Figbloom Accounting > Organisations from the product menu', async () => {
    state.session = signedIn();
    renderAt('/platform/organisations');
    await screen.findByRole('heading', { name: 'Organisations' });
    const accounting = within(screen.getByRole('navigation', { name: 'Console' })).getByRole('group', { name: 'Figbloom Accounting' });
    fireEvent.click(within(accounting).getByRole('link', { name: 'Organisations' }));
    expect(await screen.findByRole('heading', { name: 'Accounting organisations' })).toBeTruthy();
    expect(screen.getByTestId('path').textContent).toBe('/platform/accounting/organisations');
    expect(await screen.findByText('No organisations in Figbloom Accounting yet.')).toBeTruthy();
    expect(state.from).not.toHaveBeenCalled();
  });

  it('opens Figbloom Property > Workspaces from the product menu', async () => {
    state.session = signedIn();
    renderAt('/platform/organisations');
    await screen.findByRole('heading', { name: 'Organisations' });
    const property = within(screen.getByRole('navigation', { name: 'Console' })).getByRole('group', { name: 'Figbloom Property' });
    fireEvent.click(within(property).getByRole('link', { name: 'Workspaces' }));
    expect(await screen.findByRole('heading', { name: 'Property workspaces' })).toBeTruthy();
    expect(screen.getByTestId('path').textContent).toBe('/platform/property/workspaces');
    expect(await screen.findByText('No workspaces in Figbloom Property yet.')).toBeTruthy();
    expect(state.from).not.toHaveBeenCalled();
  });

  it('opens Figbloom Fleet > Companies from the product menu', async () => {
    state.session = signedIn();
    renderAt('/platform/organisations');
    await screen.findByRole('heading', { name: 'Organisations' });
    const fleet = within(screen.getByRole('navigation', { name: 'Console' })).getByRole('group', { name: 'Figbloom Fleet' });
    fireEvent.click(within(fleet).getByRole('link', { name: 'Companies' }));
    expect(await screen.findByRole('heading', { name: 'Fleet companies' })).toBeTruthy();
    expect(screen.getByTestId('path').textContent).toBe('/platform/fleet/companies');
    expect(await screen.findByText('No companies in Figbloom Fleet yet.')).toBeTruthy();
    expect(state.from).not.toHaveBeenCalled();
  });

  it('shows the signed-in person\'s role next to their email', async () => {
    state.session = signedIn();
    state.role = 'support';
    renderAt('/platform/staff');
    await screen.findByRole('heading', { name: 'Staff' });
    const account = within(screen.getByRole('complementary', { name: 'Console menu' })).getByRole('group', { name: 'Signed in' });
    expect(within(account).getByText('ops@figbloom.org')).toBeTruthy();
    expect(within(account).getByTitle('Your console role').textContent).toBe('Support');
  });

  it('sends any other address to the Overview', async () => {
    state.session = signedIn();
    renderAt('/dashboard');
    await waitFor(() => expect(screen.getByTestId('path').textContent).toBe('/platform/overview'));
  });

  it('asks for the two-step code first when the sign-in still needs one', async () => {
    state.session = signedIn();
    state.mfa = true;
    renderAt('/platform/organisations');
    expect(await screen.findByText('Two-step code form')).toBeTruthy();
    expect(screen.getByTestId('path').textContent).toBe('/mfa');
    expect(screen.queryByText('Figbloom console')).toBeNull();
  });
});
