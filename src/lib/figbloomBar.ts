// The Figbloom bar (ERP/PORTAL_CONTRACT.md 5 and 11.3, figbloom-erp-portal docs/INCLUDE_THE_BAR.md): one bar across the
// top of the ERP portal (erp.figbloom.org) and of every Figbloom product, drawn by a script the portal serves
// (/bar/v1/bar.js, the <figbloom-bar> element). HR puts it above its own header (src/components/Layout/FigbloomBar.tsx).
//
// Settings (public build settings; none is a secret):
//   VITE_FIGBLOOM_BAR=on            the switch (with the API's FIGBLOOM_BAR, figbloom_bar_routes.js; on, true, yes or
//                                   1, as every stage 1 switch). Off, or not set:
//                                   no bar, no script, no cookie: HR looks and works as before.
//   VITE_FIGBLOOM_PORTAL_URL        the portal's address: https://erp.figbloom.org (the default) or, on staging,
//                                   https://erp-staging.figbloom.org. Only an https *.figbloom.org address is taken.
//
// Prerendering (5.3): the bar asks the browser to prerender the product a person is about to open. The browser keeps
// such a prerender only when the page answers "Supports-Loading-Mode: credentialed-prerender". On Vercel HR sends that
// header only to a browser with the cookie below (vercel.json "has"), which the app sets while the bar is on and
// deletes when it is off. So with the switch off, HR's pages answer exactly as before.
//
// Content Security Policy (5.4): HR sends none today (not in vercel.json, index.html or the API), so nothing blocks
// the bar's script, its styles, its calls to the portal or its speculation rules. When HR gets a policy, it needs
// barCspSources() below.

export const DEFAULT_PORTAL_URL = 'https://erp.figbloom.org';
export const PRERENDER_COOKIE = 'figbloom_bar';
const PORTAL_RE = /^https:\/\/([a-z0-9-]+\.)*figbloom\.org$/;

/** On, true, yes or 1 (any case): the same reading as the server's switches (switches.js). */
export const switchOn = (value: unknown): boolean => /^(1|true|yes|on)$/i.test(String(value ?? '').trim());
export const figbloomBarEnabled = (): boolean => switchOn(import.meta.env.VITE_FIGBLOOM_BAR);

/** The portal's origin: the setting when it is an https figbloom.org address, else erp.figbloom.org. */
export function portalUrl(setting: string | undefined = import.meta.env.VITE_FIGBLOOM_PORTAL_URL): string {
  const value = String(setting ?? '').trim().replace(/\/+$/, '').toLowerCase();
  return PORTAL_RE.test(value) ? value : DEFAULT_PORTAL_URL;
}

export const barScriptUrl = (portal = portalUrl()) => `${portal}/bar/v1/bar.js`;

/** What a product's Content Security Policy must allow for the bar (5.4), for when HR has one. */
export function barCspSources(portal = portalUrl()) {
  return {
    'script-src': [portal, "'inline-speculation-rules'"],
    'style-src': [portal],
    'connect-src': [portal],
    'img-src': [portal],
  };
}

/** Adds the bar's script to the page once (a module, so it never blocks the page). */
export function loadBarScript(doc: Document = document, portal = portalUrl()): void {
  const src = barScriptUrl(portal);
  if (doc.querySelector(`script[src="${src}"]`)) return;
  const s = doc.createElement('script');
  s.type = 'module';
  s.src = src;
  s.crossOrigin = 'anonymous';
  doc.head.append(s);
}

// HR's pages, by their first path part, as the bar names them: a fixed label, never a person's name or a record's
// title (5.5). The first four are the ones the portal's search lists for HR.
const PAGE_NAMES: Record<string, string> = {
  employees: 'Employees',
  payroll: 'Payroll',
  leave: 'Leave',
  attendance: 'Attendance',
  '': 'Dashboard',
  dashboard: 'Dashboard',
  'view-employee': 'Employees',
  'edit-employee': 'Employees',
  'add-employee': 'Employees',
  onboarding: 'Onboarding',
  recruitment: 'Recruitment',
  loanadmin: 'Loans',
  loans: 'Loans',
  reports: 'Reports',
  settings: 'Settings',
  calendar: 'Calendar',
  tasks: 'Tasks',
  'invite-people': 'People',
};

/** The bar's page-name for a path: HR's label for its section, else "Figbloom HR". */
export function barPageName(pathname: string): string {
  const first = pathname.replace(/^\/+/, '').split('/')[0].toLowerCase();
  return PAGE_NAMES[first] ?? 'Figbloom HR';
}

/** Where the bar's Sign out ends, after HR's own sign-out: the portal's, which ends the Figbloom session too (5.4). */
export function portalSignOutUrl(origin: string = window.location.origin, portal = portalUrl()): string {
  return `${portal}/auth/figbloom/sign-out?return=${encodeURIComponent(`${origin}/login`)}`;
}

const hasCookie = (doc: Document) => doc.cookie.split(';').some((c) => c.trim().startsWith(`${PRERENDER_COOKIE}=`));

/** The prerender cookie (see above): set while the bar is on, deleted when it is off. Never throws. */
export function syncPrerenderCookie(on: boolean, doc: Document = document): void {
  try {
    if (on) doc.cookie = `${PRERENDER_COOKIE}=on; Path=/; Max-Age=31536000; SameSite=Lax; Secure`;
    else if (hasCookie(doc)) doc.cookie = `${PRERENDER_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; Secure`;
  } catch {
    // cookies blocked: no prerender, nothing else changes
  }
}
