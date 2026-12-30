// Back from Figbloom's sign-in (src/pages/FigbloomCallback.tsx) after a sign-in HR started by itself: a failure (no
// Figbloom session: login_required, or cancelled) goes to /login as usual, with no error screen and no new try; a
// sign-in that worked keeps the page asked for and clears the tab's "tried" mark. After a click, an error still shows
// the error screen, and the console's staff pool is untouched.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  exchange: vi.fn(),
  start: vi.fn(),
  verifyOtp: vi.fn(),
  check: vi.fn(),
  replace: vi.fn(),
  assign: vi.fn(),
}));

vi.mock('../lib/figbloomSignIn', () => ({
  readFigbloomReturn: mocks.read,
  exchangeFigbloomCode: mocks.exchange,
  startFigbloomSignIn: mocks.start,
}));
vi.mock('../lib/supabase', () => ({ supabase: { auth: { verifyOtp: mocks.verifyOtp } } }));
vi.mock('../lib/signInChecks', () => ({ checkCanSignIn: mocks.check }));

import FigbloomCallback from './FigbloomCallback';
import { takeReturnPath } from '../lib/figbloomAutoSignIn';

const realLocation = window.location;
beforeEach(() => {
  sessionStorage.clear();
  Object.values(mocks).forEach((m) => m.mockReset());
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...realLocation, pathname: '/auth/figbloom', search: '?code=x', replace: mocks.replace, assign: mocks.assign },
  });
  vi.spyOn(window.history, 'replaceState').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
  vi.restoreAllMocks();
});

describe('after a sign-in HR started by itself', () => {
  it('no Figbloom session (or cancelled): /login as usual, no error screen, no new try', async () => {
    mocks.read.mockReturnValue({ auto: true, error: "Figbloom couldn't sign you in. Please try again." });
    render(<FigbloomCallback pool="customers" onLoginSuccess={vi.fn()} />);
    expect(mocks.replace).toHaveBeenCalledWith('/login');
    expect(screen.queryByText("Sign-in didn't finish")).toBeNull();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.exchange).not.toHaveBeenCalled();
  });
  it('signed in: the page asked for is kept for the landing step, and the "tried" mark is cleared', async () => {
    sessionStorage.setItem('hr:figbloom-auto-sign-in', String(Date.now()));
    mocks.read.mockReturnValue({ pool: 'customers', code: 'c', codeVerifier: 'v', redirectUri: 'r', next: null, auto: true, returnTo: '/payroll?figbloom_company=c1' });
    mocks.exchange.mockResolvedValue({ tokenHash: 'h', firstSignIn: false });
    mocks.verifyOtp.mockResolvedValue({ data: { user: { id: 'u1', email: 'mike@example.com' } }, error: null });
    mocks.check.mockResolvedValue({ ok: true, userData: { role: 'ADMIN' } });
    const onLoginSuccess = vi.fn();
    render(<FigbloomCallback pool="customers" onLoginSuccess={onLoginSuccess} />);
    await waitFor(() => expect(onLoginSuccess).toHaveBeenCalledWith({ role: 'ADMIN' }));
    expect(sessionStorage.getItem('hr:figbloom-auto-sign-in')).toBeNull();
    expect(takeReturnPath()).toBe('/payroll?figbloom_company=c1');
  });
  it('the page is kept BEFORE the session exists (verifying fires SIGNED_IN, which may land the person at once)', async () => {
    mocks.read.mockReturnValue({ pool: 'customers', code: 'c', codeVerifier: 'v', redirectUri: 'r', next: null, auto: true, returnTo: '/leave' });
    mocks.exchange.mockResolvedValue({ tokenHash: 'h', firstSignIn: false });
    let keptWhenVerifying: string | null = 'not called';
    mocks.verifyOtp.mockImplementation(async () => {
      keptWhenVerifying = takeReturnPath();
      return { data: { user: { id: 'u1', email: 'mike@example.com' } }, error: null };
    });
    mocks.check.mockResolvedValue({ ok: true, userData: { role: 'ADMIN' } });
    const onLoginSuccess = vi.fn();
    render(<FigbloomCallback pool="customers" onLoginSuccess={onLoginSuccess} />);
    await waitFor(() => expect(onLoginSuccess).toHaveBeenCalled());
    expect(keptWhenVerifying).toBe('/leave');
  });
  it('a sign-in that fails its checks forgets the page', async () => {
    mocks.read.mockReturnValue({ pool: 'customers', code: 'c', codeVerifier: 'v', redirectUri: 'r', next: null, auto: true, returnTo: '/leave' });
    mocks.exchange.mockResolvedValue({ tokenHash: 'h', firstSignIn: false });
    mocks.verifyOtp.mockResolvedValue({ data: { user: { id: 'u1', email: 'mike@example.com' } }, error: null });
    mocks.check.mockResolvedValue({ ok: false, message: 'Your account is suspended.' });
    render(<FigbloomCallback pool="customers" onLoginSuccess={vi.fn()} />);
    expect(await screen.findByText('Your account is suspended.')).toBeTruthy();
    expect(sessionStorage.getItem('hr:figbloom-return')).toBeNull();
  });
  it('a return page off this site is dropped', async () => {
    mocks.read.mockReturnValue({ pool: 'customers', code: 'c', codeVerifier: 'v', redirectUri: 'r', next: null, auto: true, returnTo: 'https://evil.example/' });
    mocks.exchange.mockResolvedValue({ tokenHash: 'h', firstSignIn: false });
    mocks.verifyOtp.mockResolvedValue({ data: { user: { id: 'u1', email: 'mike@example.com' } }, error: null });
    mocks.check.mockResolvedValue({ ok: true, userData: { role: 'ADMIN' } });
    const onLoginSuccess = vi.fn();
    render(<FigbloomCallback pool="customers" onLoginSuccess={onLoginSuccess} />);
    await waitFor(() => expect(onLoginSuccess).toHaveBeenCalled());
    expect(sessionStorage.getItem('hr:figbloom-return')).toBeNull();
  });
});

describe('someone invited who has joined no company yet', () => {
  const arrive = () => {
    mocks.read.mockReturnValue({ pool: 'customers', code: 'c', codeVerifier: 'v', redirectUri: 'r', next: null, auto: false, returnTo: null });
    mocks.exchange.mockResolvedValue({ tokenHash: 'h', firstSignIn: true });
    mocks.verifyOtp.mockResolvedValue({ data: { user: { id: 'u1', email: 'invited@example.com' } }, error: null });
  };
  it('goes on, signed in, to the page with their invitations: no error screen', async () => {
    arrive();
    mocks.check.mockResolvedValue({ ok: false, message: 'Your account could not be loaded. Please try again.', noCompany: true });
    const onLoginSuccess = vi.fn();
    render(<FigbloomCallback pool="customers" onLoginSuccess={onLoginSuccess} />);
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith('/dashboard'));
    expect(screen.queryByText("Sign-in didn't finish")).toBeNull();
    expect(onLoginSuccess).not.toHaveBeenCalled();
  });
  it('an account that could not be loaded for another reason still stops with the error', async () => {
    arrive();
    mocks.check.mockResolvedValue({ ok: false, message: 'Your account could not be loaded. Please try again.' });
    render(<FigbloomCallback pool="customers" onLoginSuccess={vi.fn()} />);
    expect(await screen.findByText('Your account could not be loaded. Please try again.')).toBeTruthy();
    expect(mocks.assign).not.toHaveBeenCalled();
  });
});

describe('as before', () => {
  it('after a click, an error shows the error screen (Try again, Back to sign in)', async () => {
    mocks.read.mockReturnValue({ auto: false, error: 'Sign-in was cancelled.' });
    render(<FigbloomCallback pool="customers" onLoginSuccess={vi.fn()} />);
    expect(await screen.findByText("Sign-in didn't finish")).toBeTruthy();
    expect(mocks.replace).not.toHaveBeenCalled();
  });
  it('the console (staff pool): an error shows the error screen, never /login', async () => {
    mocks.read.mockReturnValue({ auto: true, error: 'x' });
    render(<FigbloomCallback pool="staff" onLoginSuccess={vi.fn()} />);
    expect(await screen.findByText("Sign-in didn't finish")).toBeTruthy();
    expect(mocks.replace).not.toHaveBeenCalled();
  });
});
