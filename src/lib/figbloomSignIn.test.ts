// The Figbloom sign-in round trip (src/lib/figbloomSignIn.ts) for a sign-in HR starts by itself: Figbloom is asked with
// prompt=none (silent with a live Figbloom session), the page to come back to is kept for the callback, and a failed
// try is marked as automatic so the callback goes to /login instead of an error screen. A click stays as before.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let assigned: string[] = [];
const realLocation = window.location;

beforeEach(() => {
  vi.stubEnv('VITE_COGNITO_CUSTOMERS_DOMAIN', 'https://figbloom-test.auth.eu-west-1.amazoncognito.com');
  vi.stubEnv('VITE_HR_SIGNIN_CLIENT_ID', 'hr-signin-client');
  sessionStorage.clear();
  assigned = [];
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...realLocation, origin: realLocation.origin, assign: (u: string | URL) => assigned.push(String(u)) },
  });
});
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

const load = () => import('./figbloomSignIn');
const sent = () => new URL(assigned[0]).searchParams;
const saved = () => JSON.parse(sessionStorage.getItem('hr:figbloom-sign-in') || 'null');

describe('startFigbloomSignIn()', () => {
  it('started by HR itself: prompt=none, the return page kept', async () => {
    const m = await load();
    await m.startFigbloomSignIn('customers', null, { auto: true, returnTo: '/payroll?figbloom_company=c1' });
    expect(sent().get('prompt')).toBe('none');
    expect(saved()).toMatchObject({ pool: 'customers', auto: true, returnTo: '/payroll?figbloom_company=c1' });
  });
  it('a click: no prompt, as before', async () => {
    const m = await load();
    await m.startFigbloomSignIn('customers', '/join?token=x');
    expect(sent().get('prompt')).toBeNull();
    expect(saved()).toMatchObject({ auto: false, returnTo: null, next: '/join?token=x' });
  });
});

describe('readFigbloomReturn()', () => {
  it('no Figbloom session (login_required) after an automatic try: an error marked automatic', async () => {
    const m = await load();
    await m.startFigbloomSignIn('customers', null, { auto: true, returnTo: '/payroll' });
    const state = saved().state;
    expect(m.readFigbloomReturn('customers', new URLSearchParams({ error: 'login_required', state }))).toMatchObject({ auto: true, error: expect.any(String) });
  });
  it('after a click, an error is not automatic (the error screen, as before)', async () => {
    const m = await load();
    await m.startFigbloomSignIn('customers');
    expect(m.readFigbloomReturn('customers', new URLSearchParams({ error: 'access_denied' }))).toMatchObject({ auto: false, error: 'Sign-in was cancelled.' });
  });
  it('a good return carries auto and the return page', async () => {
    const m = await load();
    await m.startFigbloomSignIn('customers', null, { auto: true, returnTo: '/leave' });
    const state = saved().state;
    expect(m.readFigbloomReturn('customers', new URLSearchParams({ code: 'abc', state }))).toMatchObject({ auto: true, returnTo: '/leave', code: 'abc' });
  });
});
