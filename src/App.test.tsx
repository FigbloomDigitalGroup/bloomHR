import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

// Which app an address gets: the console's own addresses get the console, every other one the company app as before.

const state = vi.hoisted(() => ({ console: false, start: vi.fn(() => Promise.resolve()) }));
vi.mock('./lib/console', () => ({ isConsoleHost: () => state.console }));
vi.mock('./lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: () => Promise.resolve({ data: { session: null }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
      signOut: vi.fn(),
    },
    rpc: vi.fn(() => Promise.resolve({ data: null, error: null })),
    from: vi.fn(),
  },
}));
vi.mock('./hooks/useCompanyProfile', () => ({
  useCompanyProfile: () => ({ status: 'loading' }),
  withProfileRole: (user: unknown) => user,
  landingTarget: () => null,
}));
vi.mock('./hooks/useMyCompanies', () => ({ useCompanySwitching: () => false }));
vi.mock('./components/Layout/useMobileNav', () => ({
  useMobileNav: () => ({ isMobile: false, open: false, openNav: vi.fn(), closeNav: vi.fn() }),
}));
vi.mock('./components/ProtectedRoutes/UserContext', () => ({ UserProvider: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('./lib/preferences', () => ({ syncThemeWithAccount: vi.fn() }));
vi.mock('./lib/mfaApi', () => ({ loadStaySignedIn: () => Promise.resolve(null) }));
vi.mock('./lib/figbloomSignIn', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/figbloomSignIn')>()),
  figbloomSignInEnabled: () => true,
  startFigbloomSignIn: state.start,
}));
vi.mock('./pages/Login', () => ({ default: () => <p>Company app sign-in</p> }));
vi.mock('./components/Console/ConsoleApp', () => ({ default: () => <p>The Figbloom console</p> }));

import App from './App';

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>
  );

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});
beforeEach(() => {
  state.console = false;
  state.start.mockClear();
  sessionStorage.clear();
});

describe('the app an address opens', () => {
  it('a normal address gets the company app, unchanged', async () => {
    renderAt('/platform/organisations');
    expect(await screen.findByText('Company app sign-in')).toBeTruthy();
    expect(screen.queryByText('The Figbloom console')).toBeNull();
  });

  it('a console address gets the console only', async () => {
    state.console = true;
    renderAt('/dashboard');
    expect(await screen.findByText('The Figbloom console')).toBeTruthy();
    expect(screen.queryByText('Company app sign-in')).toBeNull();
  });
});

describe('sign-in without a click (src/lib/figbloomAutoSignIn.ts)', () => {
  const COMPANY = '7a1c2a4e-3b7d-4c1e-9a55-2d8f0e7b9c10';
  it('from the portal or the bar (?figbloom_company=), no session, bar on: Figbloom sign-in starts by itself, back to that page', async () => {
    vi.stubEnv('VITE_FIGBLOOM_BAR', 'on');
    renderAt(`/payroll?figbloom_company=${COMPANY}`);
    await vi.waitFor(() => expect(state.start).toHaveBeenCalledWith('customers', null, { auto: true, returnTo: `/payroll?figbloom_company=${COMPANY}` }));
    expect(screen.queryByText('Company app sign-in')).toBeNull();
  });
  it('a direct visit (no flag): the sign-in page as today', async () => {
    vi.stubEnv('VITE_FIGBLOOM_BAR', 'on');
    renderAt('/payroll');
    expect(await screen.findByText('Company app sign-in')).toBeTruthy();
    expect(state.start).not.toHaveBeenCalled();
  });
  it('the bar switched off (the default): the sign-in page as today, even with the flag', async () => {
    vi.stubEnv('VITE_FIGBLOOM_BAR', '');
    renderAt(`/payroll?figbloom_company=${COMPANY}`);
    expect(await screen.findByText('Company app sign-in')).toBeTruthy();
    expect(state.start).not.toHaveBeenCalled();
  });
  it('right after a try in this tab: the sign-in page, no second try', async () => {
    vi.stubEnv('VITE_FIGBLOOM_BAR', 'on');
    sessionStorage.setItem('hr:figbloom-auto-sign-in', String(Date.now()));
    renderAt(`/payroll?figbloom_company=${COMPANY}`);
    expect(await screen.findByText('Company app sign-in')).toBeTruthy();
    expect(state.start).not.toHaveBeenCalled();
  });
  it('the console: untouched, even with the flag', async () => {
    vi.stubEnv('VITE_FIGBLOOM_BAR', 'on');
    state.console = true;
    renderAt(`/dashboard?figbloom_company=${COMPANY}`);
    expect(await screen.findByText('The Figbloom console')).toBeTruthy();
    expect(state.start).not.toHaveBeenCalled();
  });
});
