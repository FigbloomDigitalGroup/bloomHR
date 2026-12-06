// Sign-in without a click (ERP/PORTAL_CONTRACT.md 5.2 and 11.3: "Start Figbloom sign-in by itself when someone arrives
// without a session ... and come back to the page they asked for"). Someone who opens HR from the ERP portal or the
// Figbloom bar, with no HR session, goes straight to the Figbloom (customers pool) sign-in instead of HR's /login. Their
// live Figbloom session answers without a password, and they come back to the page they asked for.
//
// The trigger: `?figbloom_company=<platform tenant id>`, which the portal adds to every product link it makes (home
// tiles and the bar: figbloom-erp-portal src/lib/catalogue.ts productLink(), and the bar's company switcher). A direct
// visit has no such flag and sees /login as today.
//
// The switch: VITE_FIGBLOOM_BAR (on, true, yes or 1), together with VITE_FIGBLOOM_SIGN_IN=on (the sign-in itself).
// Both are build settings: a change needs a new build (on Vercel, a redeploy).
//
// Guard rails:
//   - Figbloom is asked with prompt=none: with a live Figbloom session it signs in silently; without one, Cognito
//     answers login_required and HR shows its /login as usual. (Managed login only; the classic hosted UI ignores it
//     and shows its sign-in page.)
//   - Never a loop: one automatic try per tab per AUTO_COOLDOWN_MS. A failed or cancelled try lands on /login, and the
//     tab doesn't try by itself again for that long (sessionStorage).
//   - The page to come back to is a path on this site only (safeReturnPath()); anything else is dropped. It is kept for
//     the sign-in it was made for only: cleared on every sign-out and ignored after RETURN_TTL_MS, so a later sign-in in
//     the same tab is never sent to someone else's page.
//   - The return page is kept before the Figbloom code is turned into a session (FigbloomCallback), and App doesn't
//     run its own landing step for the sign-in that /auth/figbloom makes (signedInLandsOnItsOwn()): the callback's
//     usual next step (two-step code, then landing) opens it, once.
//   - Only the company app's customers sign-in: the console (its own host, the staff pool) never starts this.
import { figbloomBarEnabled } from './figbloomBar';
import { figbloomSignInEnabled } from './figbloomSignIn';

export const AUTO_FLAG = 'figbloom_company';
export const AUTO_COOLDOWN_MS = 10 * 60 * 1000;
// a kept return page older than this is ignored (the sign-in it was for is long over)
export const RETURN_TTL_MS = 15 * 60 * 1000;
const ATTEMPT_KEY = 'hr:figbloom-auto-sign-in';
const RETURN_KEY = 'hr:figbloom-return';

// pages that are a step of a sign-in or of an invitation themselves: never started from
const OWN_PAGES = /^\/(login|mfa|update-password|join|offer|create-company|handoff|auth)(\/|$)/;

export const autoSignInEnabled = (): boolean => figbloomBarEnabled() && figbloomSignInEnabled();

/**
 * A path on this site to come back to, or null: it must start with one "/", stay on this origin, and not be one of
 * the sign-in pages themselves.
 */
export function safeReturnPath(raw: unknown, origin: string = window.location.origin): string | null {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin) return null;
  if (OWN_PAGES.test(url.pathname)) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

/** Whether this tab tried by itself within the cool-down. */
function triedRecently(storage: Storage, now: number): boolean {
  const at = Number(storage.getItem(ATTEMPT_KEY));
  return Number.isFinite(at) && at > 0 && now - at < AUTO_COOLDOWN_MS;
}

export interface AutoSignInContext {
  location: { pathname: string; search: string; hash: string; origin: string };
  hasSession: boolean;
  consoleHost: boolean;
  enabled?: boolean;
  storage?: Storage;
  now?: number;
}

/** The page to come back to when HR should start Figbloom sign-in by itself now; otherwise null. */
export function autoSignInReturn(ctx: AutoSignInContext): string | null {
  const { location, hasSession, consoleHost, enabled = autoSignInEnabled(), storage = sessionStorage, now = Date.now() } = ctx;
  if (!enabled || hasSession || consoleHost) return null;
  if (!new URLSearchParams(location.search).get(AUTO_FLAG)) return null;
  if (OWN_PAGES.test(location.pathname)) return null;
  if (triedRecently(storage, now)) return null;
  return safeReturnPath(`${location.pathname}${location.search}${location.hash}`, location.origin) ?? '/';
}

/** Notes this tab's automatic try (before leaving for Figbloom). */
export const noteAutoAttempt = (storage: Storage = sessionStorage, now = Date.now()) => storage.setItem(ATTEMPT_KEY, String(now));
/** After a sign-in that worked: the next arrival without a session may try by itself again. */
export const clearAutoAttempt = (storage: Storage = sessionStorage) => storage.removeItem(ATTEMPT_KEY);

/** Keeps the page to open once signed in (checked again when read), with when it was kept. */
export function keepReturnPath(path: string | null, storage: Storage = sessionStorage, now = Date.now()) {
  const safe = safeReturnPath(path);
  if (safe) storage.setItem(RETURN_KEY, JSON.stringify({ path: safe, at: now }));
  else storage.removeItem(RETURN_KEY);
}

/** Forgets the kept page (every sign-out, a sign-in that failed). */
export const clearReturnPath = (storage: Storage = sessionStorage) => storage.removeItem(RETURN_KEY);

/** The page to open now that the person is signed in, once; null when there is none, or it is too old. */
export function takeReturnPath(storage: Storage = sessionStorage, now = Date.now()): string | null {
  const raw = storage.getItem(RETURN_KEY);
  storage.removeItem(RETURN_KEY);
  let kept: { path?: unknown; at?: unknown } | null = null;
  try {
    kept = JSON.parse(raw || 'null');
  } catch {
    kept = null;
  }
  if (!kept || typeof kept.at !== 'number' || now - kept.at > RETURN_TTL_MS || now < kept.at) return null;
  return safeReturnPath(kept.path);
}

/**
 * Whether the app's own SIGNED_IN handling should leave the landing to the page that signed the person in: the
 * Figbloom callback runs the usual next step itself (checks, two-step code, landing) once the session exists.
 */
export const signedInLandsOnItsOwn = (pathname: string): boolean => pathname === '/auth/figbloom';

// ---- switching accounts (the bar's figbloom-bar-account-mismatch)
//
// HR keeps its own session, so someone who arrives from the portal as account A while HR still has account B's
// session would stay B. The bar sees it (its portal session's sub differs from the user-sub HR gave it) and fires
// `figbloom-bar-account-mismatch` on document, detail { portalSub, productSub }, cancelable (at most once per page
// load, and once per 10 minutes per account pair in a tab).
//
// HR takes it (preventDefault) only when, at that moment: the bar and auto sign-in are on, it isn't the console,
// productSub is HR's own Figbloom account, portalSub is another one, and this tab hasn't handled this pair in the last
// SWITCH_COOLDOWN_MS (checked BEFORE preventDefault: otherwise the bar's own notice shows). Then (App, after
// switchToPortalAccount's server check, figbloom_bar_routes.js POST /can-switch) only if the portal's account can
// actually sign in to HR: HR ends ONLY its own session (no portal sign-out), forgets any earlier sign-in state, and
// starts the same silent sign-in (prompt=none). The Figbloom session is the portal's, so the person comes back as A, on
// the same page. If the portal's account can't get into HR, HR keeps the current session and says so.
//
// The listener is in place before the bar's script is loaded (FigbloomBar.tsx), so an event it fires at once is
// never missed.

export const ACCOUNT_MISMATCH_EVENT = 'figbloom-bar-account-mismatch';
export const SWITCH_COOLDOWN_MS = 10 * 60 * 1000;
const SWITCH_KEY = 'hr:figbloom-account-switch';
const pairKey = (portalSub: string, productSub: string) => `${SWITCH_KEY}:${portalSub}:${productSub}`;

export interface AccountMismatch {
  portalSub?: unknown;
  productSub?: unknown;
}

export interface SwitchContext {
  detail: AccountMismatch | null | undefined;
  /** HR's Figbloom account for the signed-in login (what HR gave the bar as user-sub) */
  currentSub: string | null | undefined;
  consoleHost: boolean;
  enabled?: boolean;
  storage?: Storage;
  now?: number;
}

/** The portal's account HR should switch to now, or null (see above). Doesn't note anything. */
export function switchTarget(ctx: SwitchContext): string | null {
  const { detail, currentSub, consoleHost, enabled = autoSignInEnabled(), storage = sessionStorage, now = Date.now() } = ctx;
  if (!enabled || consoleHost || !currentSub) return null;
  const portalSub = typeof detail?.portalSub === 'string' ? detail.portalSub : '';
  if (detail?.productSub !== currentSub || !portalSub || portalSub === currentSub) return null;
  const at = Number(storage.getItem(pairKey(portalSub, currentSub)));
  if (Number.isFinite(at) && at > 0 && now - at >= 0 && now - at < SWITCH_COOLDOWN_MS) return null;
  return portalSub;
}

/** Whether HR should switch to the portal's account now. */
export const shouldSwitchAccount = (ctx: SwitchContext): boolean => switchTarget(ctx) !== null;

/** Notes that this tab handled this account pair (before anything else happens). */
export const noteAccountSwitch = (portalSub: string, productSub: string, storage: Storage = sessionStorage, now = Date.now()) =>
  storage.setItem(pairKey(portalSub, productSub), String(now));

export interface SwitchSteps {
  portalSub: string;
  /** the server's word: can that Figbloom account sign in to HR at all (POST /api/figbloom-bar/can-switch) */
  canSwitch: (portalSub: string) => Promise<boolean>;
  /** ends HR's own session only (Supabase, this browser): never the portal's */
  signOutLocal: () => Promise<unknown>;
  /** forgets a sign-in round trip that never came back (lib/figbloomSignIn.ts clearFigbloomSignInState) */
  clearSignInState?: () => void;
  /** the customers-pool sign-in (lib/figbloomSignIn.ts startFigbloomSignIn) */
  start: (pool: 'customers', next: null, options: { auto: true; returnTo: string }) => Promise<void>;
  location?: { pathname: string; search: string; hash: string; origin: string };
  storage?: Storage;
}

/**
 * The switch: asks the server first. "kept": the server said the portal's account can't sign in to HR; "unknown": the
 * check didn't answer (network, 5xx, the route off). Either way nothing changes. Otherwise forgets every earlier
 * sign-in state, ends HR's session only, notes the tab's automatic try (so its pause holds if this one fails), and
 * starts the silent sign-in back to this page ("switching"). Rejects only when the sign-in can't start.
 */
export async function switchToPortalAccount(steps: SwitchSteps): Promise<'kept' | 'unknown' | 'switching'> {
  const { portalSub, canSwitch, signOutLocal, clearSignInState, start, location = window.location, storage = sessionStorage } = steps;
  let ok: boolean;
  try {
    ok = await canSwitch(portalSub);
  } catch (error) {
    console.error('[figbloom-account-switch] check:', error instanceof Error ? error.message : 'unknown error');
    return 'unknown';
  }
  if (!ok) return 'kept';
  const here = safeReturnPath(`${location.pathname}${location.search}${location.hash}`, location.origin) ?? '/';
  clearReturnPath(storage);
  clearAutoAttempt(storage);
  clearSignInState?.();
  try {
    await signOutLocal();
  } catch (error) {
    console.error('[figbloom-account-switch] HR sign-out:', error instanceof Error ? error.message : 'unknown error');
  }
  noteAutoAttempt(storage);
  await start('customers', null, { auto: true, returnTo: here });
  return 'switching';
}
