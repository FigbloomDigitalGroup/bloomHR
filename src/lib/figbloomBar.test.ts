// The Figbloom bar's helpers (src/lib/figbloomBar.ts): the switch, the portal's address (only figbloom.org), the script
// added once, fixed page names, the sign-out address and the prerender cookie. Also vercel.json: the prerender header
// goes only to browsers with that cookie, so with the bar off HR's pages answer as before.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PORTAL_URL, PRERENDER_COOKIE, barCspSources, barPageName, barScriptUrl, figbloomBarEnabled, loadBarScript, portalSignOutUrl,
  portalUrl, syncPrerenderCookie,
} from './figbloomBar';

afterEach(() => {
  vi.unstubAllEnvs();
  document.head.innerHTML = '';
  document.cookie = `${PRERENDER_COOKIE}=; Path=/; Max-Age=0`;
});

describe('the switch', () => {
  it('is off unless VITE_FIGBLOOM_BAR is on (on, true, yes or 1, as the server reads its switches)', () => {
    for (const value of ['', 'off', 'false', '0', 'no']) {
      vi.stubEnv('VITE_FIGBLOOM_BAR', value);
      expect(figbloomBarEnabled()).toBe(false);
    }
    for (const value of ['on', 'true', 'YES', '1', ' on ']) {
      vi.stubEnv('VITE_FIGBLOOM_BAR', value);
      expect(figbloomBarEnabled()).toBe(true);
    }
  });
});

describe('the portal', () => {
  it('is erp.figbloom.org unless set to another https figbloom.org address', () => {
    expect(portalUrl(undefined)).toBe(DEFAULT_PORTAL_URL);
    expect(portalUrl('https://erp-staging.figbloom.org/')).toBe('https://erp-staging.figbloom.org');
    expect(portalUrl('https://evil.example')).toBe(DEFAULT_PORTAL_URL);
    expect(portalUrl('http://erp.figbloom.org')).toBe(DEFAULT_PORTAL_URL);
    expect(portalUrl('https://erp.figbloom.org.evil.example')).toBe(DEFAULT_PORTAL_URL);
  });
  it('serves the bar at /bar/v1/bar.js', () => {
    expect(barScriptUrl('https://erp.figbloom.org')).toBe('https://erp.figbloom.org/bar/v1/bar.js');
  });
  it('names what a Content Security Policy must allow (5.4)', () => {
    expect(barCspSources('https://erp.figbloom.org')).toEqual({
      'script-src': ['https://erp.figbloom.org', "'inline-speculation-rules'"],
      'style-src': ['https://erp.figbloom.org'],
      'connect-src': ['https://erp.figbloom.org'],
      'img-src': ['https://erp.figbloom.org'],
    });
  });
});

describe('loadBarScript()', () => {
  it('adds the module script once, anonymous', () => {
    loadBarScript(document, 'https://erp.figbloom.org');
    loadBarScript(document, 'https://erp.figbloom.org');
    const scripts = document.head.querySelectorAll('script');
    expect(scripts).toHaveLength(1);
    expect(scripts[0].getAttribute('src')).toBe('https://erp.figbloom.org/bar/v1/bar.js');
    expect(scripts[0].type).toBe('module');
    expect(scripts[0].crossOrigin).toBe('anonymous');
  });
});

describe('page names', () => {
  it('are fixed labels per section, never anything from the address', () => {
    expect(barPageName('/payroll')).toBe('Payroll');
    expect(barPageName('/employees')).toBe('Employees');
    expect(barPageName('/view-employee/1234')).toBe('Employees');
    expect(barPageName('/leave')).toBe('Leave');
    expect(barPageName('/attendance/today')).toBe('Attendance');
    expect(barPageName('/')).toBe('Dashboard');
    expect(barPageName('/Jane-Doe')).toBe('Figbloom HR');
  });
});

describe('sign-out', () => {
  it("ends at the portal's sign-out, back to HR's /login", () => {
    expect(portalSignOutUrl('https://hr.figbloom.org', 'https://erp.figbloom.org'))
      .toBe('https://erp.figbloom.org/auth/figbloom/sign-out?return=https%3A%2F%2Fhr.figbloom.org%2Flogin');
  });
});

describe('the prerender cookie', () => {
  it('is set while the bar is on and deleted when it is off', () => {
    const doc = { cookie: '' } as Document;
    const writes: string[] = [];
    Object.defineProperty(doc, 'cookie', { get: () => writes.join('; '), set: (v: string) => writes.push(v.split(';')[0]) });
    syncPrerenderCookie(false, doc);
    expect(writes).toEqual([]); // nothing to delete: nothing written
    syncPrerenderCookie(true, doc);
    expect(writes).toEqual(['figbloom_bar=on']);
    syncPrerenderCookie(false, doc);
    expect(writes.at(-1)).toBe('figbloom_bar=');
  });
});

describe('vercel.json', () => {
  const config = JSON.parse(readFileSync(join(__dirname, '..', '..', 'vercel.json'), 'utf8'));
  it('sends Supports-Loading-Mode only to a browser with the bar cookie', () => {
    const rules = (config.headers ?? []).filter((h: { headers: { key: string }[] }) => h.headers.some((x) => x.key === 'Supports-Loading-Mode'));
    expect(rules).toEqual([{
      source: '/(.*)',
      has: [{ type: 'cookie', key: PRERENDER_COOKIE, value: 'on' }],
      headers: [{ key: 'Supports-Loading-Mode', value: 'credentialed-prerender' }],
    }]);
  });
  it('adds no other header and keeps the rewrites', () => {
    expect(config.headers).toHaveLength(1);
    expect(config.rewrites.at(-1)).toEqual({ source: '/(.*)', destination: '/index.html' });
  });
});

describe('the space kept for the bar (src/index.css)', () => {
  const css = readFileSync(join(__dirname, '..', 'index.css'), 'utf8');
  const barCss = css.slice(css.indexOf('html.figbloom-bar-on {'));
  it("is #root's padding (zoomed with larger text, like the bar), never the body's", () => {
    expect(barCss).toContain('html.figbloom-bar-on #root { padding-top: var(--figbloom-bar-height); }');
    expect(barCss).not.toMatch(/body\s*\{[^}]*padding-top/);
  });
  it('takes the bar off the full-screen heights, so a page that fits the screen does not scroll', () => {
    expect(barCss).toContain('--screen-h: calc(100vh / var(--ui-zoom) - var(--figbloom-bar-height));');
    expect(barCss).toContain('--screen-dvh: calc(100dvh / var(--ui-zoom) - var(--figbloom-bar-height));');
  });
});

describe("the bar among HR's layers (src/index.css, App.tsx)", () => {
  const css = readFileSync(join(__dirname, '..', 'index.css'), 'utf8');
  const app = readFileSync(join(__dirname, '..', 'App.tsx'), 'utf8');
  it("sits below HR's modals and drawers (z-50): at the backdrops' layer, 40", () => {
    const rule = css.split(/\r?\n/).find((l) => l.startsWith('figbloom-bar.hr-figbloom-bar {'))!;
    const z = Number(/z-index: (\d+)/.exec(rule)![1]);
    expect(z).toBeGreaterThanOrEqual(40);
    expect(z).toBeLessThan(50);
  });
  it('toasts start below the bar while it is on', () => {
    expect(app).toContain("top: 'calc(20px + var(--figbloom-bar-height, 0px))'");
  });
});

