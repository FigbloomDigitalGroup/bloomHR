// Sign-in without a click (src/lib/figbloomAutoSignIn.ts): from the portal or the bar (?figbloom_company=) with no HR
// session, HR starts Figbloom sign-in by itself; a direct visit, the console, a tab that just tried, and HR's own
// sign-in pages don't; the page to come back to stays on this site; the switch is VITE_FIGBLOOM_BAR with
// VITE_FIGBLOOM_SIGN_IN.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_COOLDOWN_MS, RETURN_TTL_MS, autoSignInEnabled, autoSignInReturn, clearAutoAttempt, clearReturnPath, keepReturnPath,
  noteAutoAttempt, safeReturnPath, signedInLandsOnItsOwn, takeReturnPath,
} from './figbloomAutoSignIn';

const ORIGIN = 'https://hr.figbloom.org';
const COMPANY = '7a1c2a4e-3b7d-4c1e-9a55-2d8f0e7b9c10';
const at = (path: string) => {
  const u = new URL(path, ORIGIN);
  return { pathname: u.pathname, search: u.search, hash: u.hash, origin: ORIGIN };
};
const NOW = 1_800_000_000_000;
const ctx = (path: string, extra: Record<string, unknown> = {}) =>
  ({ location: at(path), hasSession: false, consoleHost: false, enabled: true, storage: sessionStorage, now: NOW, ...extra });

beforeEach(() => sessionStorage.clear());
afterEach(() => vi.unstubAllEnvs());

describe('when HR starts Figbloom sign-in by itself', () => {
  it('from the portal or the bar (?figbloom_company=), with no session: yes, back to the same page', () => {
    expect(autoSignInReturn(ctx(`/payroll?figbloom_company=${COMPANY}`))).toBe(`/payroll?figbloom_company=${COMPANY}`);
    expect(autoSignInReturn(ctx(`/?figbloom_company=${COMPANY}`))).toBe(`/?figbloom_company=${COMPANY}`);
  });
  it('a direct visit (no flag): no, /login as today', () => {
    expect(autoSignInReturn(ctx('/payroll'))).toBeNull();
    expect(autoSignInReturn(ctx('/'))).toBeNull();
    expect(autoSignInReturn(ctx('/payroll?figbloom_company='))).toBeNull();
  });
  it('already signed in to HR: no', () => {
    expect(autoSignInReturn(ctx(`/payroll?figbloom_company=${COMPANY}`, { hasSession: true }))).toBeNull();
  });
  it('the console (staff pool, its own host): never', () => {
    expect(autoSignInReturn(ctx(`/?figbloom_company=${COMPANY}`, { consoleHost: true }))).toBeNull();
  });
  it("HR's own sign-in and invitation pages: never", () => {
    for (const p of ['/login', '/auth/figbloom', '/auth/staff/callback', '/mfa', '/join', '/offer', '/create-company', '/handoff', '/update-password']) {
      expect(autoSignInReturn(ctx(`${p}?figbloom_company=${COMPANY}`))).toBeNull();
    }
  });
  it('switched off: never', () => {
    expect(autoSignInReturn(ctx(`/payroll?figbloom_company=${COMPANY}`, { enabled: false }))).toBeNull();
  });
});

describe('never a loop', () => {
  it('after a try, this tab does not try by itself again for a while, then may', () => {
    noteAutoAttempt(sessionStorage, NOW);
    expect(autoSignInReturn(ctx(`/payroll?figbloom_company=${COMPANY}`, { now: NOW + 1000 }))).toBeNull();
    expect(autoSignInReturn(ctx(`/payroll?figbloom_company=${COMPANY}`, { now: NOW + AUTO_COOLDOWN_MS - 1 }))).toBeNull();
    expect(autoSignInReturn(ctx(`/payroll?figbloom_company=${COMPANY}`, { now: NOW + AUTO_COOLDOWN_MS + 1 }))).not.toBeNull();
  });
  it('a sign-in that worked clears it, so a later arrival may try again', () => {
    noteAutoAttempt(sessionStorage, NOW);
    clearAutoAttempt();
    expect(autoSignInReturn(ctx(`/payroll?figbloom_company=${COMPANY}`, { now: NOW + 1000 }))).not.toBeNull();
  });
});

describe('the page to come back to', () => {
  it('only a path on this site', () => {
    expect(safeReturnPath('/payroll?x=1#top', ORIGIN)).toBe('/payroll?x=1#top');
    for (const bad of ['https://evil.example/payroll', '//evil.example/x', '/\\evil.example', '\\\\evil', 'javascript:alert(1)', 'payroll', '', null, 42, '/a\u0000b']) {
      expect(safeReturnPath(bad, ORIGIN)).toBeNull();
    }
  });
  it("never one of HR's sign-in pages (it would start over)", () => {
    expect(safeReturnPath('/login', ORIGIN)).toBeNull();
    expect(safeReturnPath('/auth/figbloom?code=x', ORIGIN)).toBeNull();
  });
  it('kept once and read once, checked again when read', () => {
    keepReturnPath(`/payroll?figbloom_company=${COMPANY}`);
    expect(takeReturnPath()).toBe(`/payroll?figbloom_company=${COMPANY}`);
    expect(takeReturnPath()).toBeNull();
    sessionStorage.setItem('hr:figbloom-return', 'https://evil.example/');
    expect(takeReturnPath()).toBeNull();
    sessionStorage.setItem('hr:figbloom-return', JSON.stringify({ path: 'https://evil.example/', at: Date.now() }));
    expect(takeReturnPath()).toBeNull();
  });
  it('only for the sign-in it was kept for: too old is ignored, a sign-out clears it', () => {
    keepReturnPath('/payroll', sessionStorage, NOW);
    expect(takeReturnPath(sessionStorage, NOW + RETURN_TTL_MS + 1)).toBeNull();
    keepReturnPath('/payroll', sessionStorage, NOW);
    expect(takeReturnPath(sessionStorage, NOW + 1000)).toBe('/payroll');
    keepReturnPath('/payroll');
    clearReturnPath();
    expect(takeReturnPath()).toBeNull();
  });
  it("App's own SIGNED_IN handling leaves the landing to /auth/figbloom only", () => {
    expect(signedInLandsOnItsOwn('/auth/figbloom')).toBe(true);
    expect(signedInLandsOnItsOwn('/login')).toBe(false);
    expect(signedInLandsOnItsOwn('/auth/staff/callback')).toBe(false);
  });
});

describe('the switch', () => {
  it('VITE_FIGBLOOM_BAR on, with VITE_FIGBLOOM_SIGN_IN on', () => {
    vi.stubEnv('VITE_FIGBLOOM_SIGN_IN', 'on');
    vi.stubEnv('VITE_FIGBLOOM_BAR', '');
    expect(autoSignInEnabled()).toBe(false);
    vi.stubEnv('VITE_FIGBLOOM_BAR', 'on');
    expect(autoSignInEnabled()).toBe(true);
    vi.stubEnv('VITE_FIGBLOOM_SIGN_IN', '');
    expect(autoSignInEnabled()).toBe(false);
  });
  it('off by default: reads the real settings when not given', () => {
    vi.stubEnv('VITE_FIGBLOOM_BAR', '');
    vi.stubEnv('VITE_FIGBLOOM_SIGN_IN', '');
    expect(autoSignInReturn({ location: at(`/payroll?figbloom_company=${COMPANY}`), hasSession: false, consoleHost: false })).toBeNull();
  });
});
