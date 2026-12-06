// Switching accounts (src/lib/figbloomAutoSignIn.ts, the bar's figbloom-bar-account-mismatch):
//   - taken only when productSub is HR's own Figbloom account and the portal's is another, the bar and auto sign-in
//     are on, it isn't the console, and this tab hasn't handled this account pair in the last 10 minutes
//   - the server says first whether the portal's account can sign in to HR at all; if not, nothing changes
//   - then every earlier sign-in state is forgotten, ONLY HR's session ends, and the silent sign-in starts back to the
//     same page
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SWITCH_COOLDOWN_MS, keepReturnPath, noteAccountSwitch, noteAutoAttempt, shouldSwitchAccount, switchTarget, switchToPortalAccount,
} from './figbloomAutoSignIn';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const NOW = 1_800_000_000_000;
const ctx = (extra: Record<string, unknown> = {}) =>
  ({ detail: { portalSub: A, productSub: B }, currentSub: B, consoleHost: false, enabled: true, storage: sessionStorage, now: NOW, ...extra });

beforeEach(() => sessionStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe('switchTarget()', () => {
  it("the bar's productSub is HR's own account and the portal's is another: the portal's account", () => {
    expect(switchTarget(ctx())).toBe(A);
    expect(shouldSwitchAccount(ctx())).toBe(true);
  });
  it("a productSub that is not HR's account: ignored", () => {
    expect(switchTarget(ctx({ detail: { portalSub: A, productSub: 'someone-else' } }))).toBeNull();
    expect(switchTarget(ctx({ currentSub: null }))).toBeNull();
  });
  it('no portal account, or the same one: ignored', () => {
    expect(switchTarget(ctx({ detail: { productSub: B } }))).toBeNull();
    expect(switchTarget(ctx({ detail: { portalSub: B, productSub: B } }))).toBeNull();
    expect(switchTarget(ctx({ detail: null }))).toBeNull();
  });
  it('a no-op on the console, and with the bar or auto sign-in off', () => {
    expect(switchTarget(ctx({ consoleHost: true }))).toBeNull();
    expect(switchTarget(ctx({ enabled: false }))).toBeNull();
  });
  it('no loop: a pair handled in this tab is left alone for 10 minutes; another pair is not', () => {
    noteAccountSwitch(A, B, sessionStorage, NOW);
    expect(switchTarget(ctx({ now: NOW + 1000 }))).toBeNull();
    expect(switchTarget(ctx({ now: NOW + SWITCH_COOLDOWN_MS - 1 }))).toBeNull();
    expect(switchTarget(ctx({ now: NOW + SWITCH_COOLDOWN_MS + 1 }))).toBe(A);
    expect(switchTarget(ctx({ detail: { portalSub: C, productSub: B }, now: NOW + 1000 }))).toBe(C);
  });
  it("not held back by the arrival's 10-minute pause", () => {
    noteAutoAttempt(sessionStorage, NOW);
    expect(switchTarget(ctx({ now: NOW + 1000 }))).toBe(A);
  });
});

describe('switchToPortalAccount()', () => {
  const here = { pathname: '/payroll', search: '?figbloom_company=c1', hash: '', origin: 'https://hr.figbloom.org' };
  const steps = (extra: Record<string, unknown> = {}) => {
    const order: string[] = [];
    const s = {
      portalSub: A,
      canSwitch: vi.fn(async () => {
        order.push('check');
        return true;
      }),
      signOutLocal: vi.fn(async () => {
        order.push('signOut');
      }),
      clearSignInState: vi.fn(() => {
        order.push('clear');
      }),
      start: vi.fn(async () => {
        order.push('start');
      }),
      location: here,
      ...extra,
    };
    return { s, order };
  };

  it("asks the server, forgets earlier sign-in state, ends HR's session only, then the silent sign-in back to this page", async () => {
    keepReturnPath('/leave');
    noteAutoAttempt();
    const { s, order } = steps();
    expect(await switchToPortalAccount(s)).toBe('switching');
    expect(order).toEqual(['check', 'clear', 'signOut', 'start']);
    expect(s.canSwitch).toHaveBeenCalledWith(A);
    expect(s.start).toHaveBeenCalledWith('customers', null, { auto: true, returnTo: '/payroll?figbloom_company=c1' });
    expect(sessionStorage.getItem('hr:figbloom-return')).toBeNull();
    // the earlier mark was cleared, and this try is noted so the tab's pause holds if it fails
    expect(Number(sessionStorage.getItem('hr:figbloom-auto-sign-in'))).toBeGreaterThan(0);
  });
  it("the portal's account can't sign in to HR: HR's session is kept, nothing else happens", async () => {
    const { s, order } = steps({ canSwitch: vi.fn(async () => false) });
    expect(await switchToPortalAccount(s)).toBe('kept');
    expect(order).toEqual([]);
  });
  it('the check not answering (network, 5xx, the route off): "unknown", the session is kept', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { s, order } = steps({ canSwitch: vi.fn(async () => { throw new Error('offline'); }) });
    expect(await switchToPortalAccount(s)).toBe('unknown');
    expect(order).toEqual([]);
  });
  it('a failed local sign-out is logged and the sign-in still starts', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { s } = steps({ signOutLocal: async () => { throw new Error('offline'); } });
    await switchToPortalAccount(s);
    expect(s.start).toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith('[figbloom-account-switch] HR sign-out:', 'offline');
  });
  it('a page that is not on this site falls back to /', async () => {
    const { s } = steps({ location: { ...here, pathname: '//evil.example/x', search: '' } });
    await switchToPortalAccount(s);
    expect(s.start).toHaveBeenCalledWith('customers', null, { auto: true, returnTo: '/' });
  });
});
