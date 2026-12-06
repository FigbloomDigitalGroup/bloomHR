// Switching accounts (src/lib/figbloomAutoSignIn.ts, the bar's figbloom-bar-account-mismatch): HR takes the event only
// when productSub is its own Figbloom account and the portal's is another; then it ends only its own session and starts
// the silent sign-in back to the same page; once per tab every 5 minutes (no loop), whatever the arrival pause says;
// never on the console.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SWITCH_COOLDOWN_MS, keepReturnPath, noteAccountSwitch, noteAutoAttempt, shouldSwitchAccount, switchToPortalAccount,
} from './figbloomAutoSignIn';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const NOW = 1_800_000_000_000;
const ctx = (extra: Record<string, unknown> = {}) =>
  ({ detail: { portalSub: A, productSub: B }, currentSub: B, consoleHost: false, enabled: true, storage: sessionStorage, now: NOW, ...extra });

beforeEach(() => sessionStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe('shouldSwitchAccount()', () => {
  it("the bar's productSub is HR's own account and the portal's is another: switch", () => {
    expect(shouldSwitchAccount(ctx())).toBe(true);
  });
  it('a productSub that is not HR\'s account (another tab, a stale bar): ignored', () => {
    expect(shouldSwitchAccount(ctx({ detail: { portalSub: A, productSub: 'someone-else' } }))).toBe(false);
    expect(shouldSwitchAccount(ctx({ currentSub: null }))).toBe(false);
  });
  it('no portal account, or the same one: ignored', () => {
    expect(shouldSwitchAccount(ctx({ detail: { productSub: B } }))).toBe(false);
    expect(shouldSwitchAccount(ctx({ detail: { portalSub: B, productSub: B } }))).toBe(false);
    expect(shouldSwitchAccount(ctx({ detail: null }))).toBe(false);
  });
  it('never on the console, never with the bar or Figbloom sign-in off', () => {
    expect(shouldSwitchAccount(ctx({ consoleHost: true }))).toBe(false);
    expect(shouldSwitchAccount(ctx({ enabled: false }))).toBe(false);
  });
  it('no loop: once per tab every 5 minutes', () => {
    noteAccountSwitch(sessionStorage, NOW);
    expect(shouldSwitchAccount(ctx({ now: NOW + 1000 }))).toBe(false);
    expect(shouldSwitchAccount(ctx({ now: NOW + SWITCH_COOLDOWN_MS - 1 }))).toBe(false);
    expect(shouldSwitchAccount(ctx({ now: NOW + SWITCH_COOLDOWN_MS + 1 }))).toBe(true);
  });
  it("not held back by the arrival's 10-minute pause", () => {
    noteAutoAttempt(sessionStorage, NOW);
    expect(shouldSwitchAccount(ctx({ now: NOW + 1000 }))).toBe(true);
  });
});

describe('switchToPortalAccount()', () => {
  const here = { pathname: '/payroll', search: '?figbloom_company=c1', hash: '', origin: 'https://hr.figbloom.org' };
  it("ends HR's session only, then the silent sign-in back to this page; notes the switch, forgets an old page", async () => {
    keepReturnPath('/leave');
    const order: string[] = [];
    const signOutLocal = vi.fn(async () => {
      order.push('signOut');
    });
    const start = vi.fn(async () => {
      order.push('start');
    });
    await switchToPortalAccount({ signOutLocal, start, location: here, now: NOW });
    expect(order).toEqual(['signOut', 'start']);
    expect(start).toHaveBeenCalledWith('customers', null, { auto: true, returnTo: '/payroll?figbloom_company=c1' });
    expect(sessionStorage.getItem('hr:figbloom-return')).toBeNull();
    expect(shouldSwitchAccount(ctx({ now: NOW + 1000 }))).toBe(false);
  });
  it('a failed local sign-out is logged and the sign-in still starts', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const start = vi.fn(async () => {});
    await switchToPortalAccount({ signOutLocal: async () => { throw new Error('offline'); }, start, location: here, now: NOW });
    expect(start).toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith('[figbloom-account-switch] HR sign-out:', 'offline');
  });
  it('a page that is not on this site falls back to /', async () => {
    const start = vi.fn(async () => {});
    await switchToPortalAccount({ signOutLocal: async () => {}, start, location: { ...here, pathname: '//evil.example/x', search: '' }, now: NOW });
    expect(start).toHaveBeenCalledWith('customers', null, { auto: true, returnTo: '/' });
  });
});
