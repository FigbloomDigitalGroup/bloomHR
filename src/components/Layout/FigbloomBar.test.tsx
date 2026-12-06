// The Figbloom bar in HR (FigbloomBar.tsx): the portal's <figbloom-bar> with the person's Figbloom account and the
// company's platform tenant, a fixed page name, the fallback children, the script loaded once, and Sign out that ends
// HR's session and then the portal's.
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ answer: null as unknown, fail: false, calls: [] as string[] }));
vi.mock('../../lib/adminApi', () => ({
  apiRequest: async (method: string, path: string) => {
    api.calls.push(`${method} ${path}`);
    if (api.fail) throw new Error('down');
    return api.answer;
  },
}));

const consoleHost = vi.hoisted(() => ({ on: false }));
vi.mock('../../lib/console', () => ({ isConsoleHost: () => consoleHost.on }));

import FigbloomBar from './FigbloomBar';

const SUB = '9f1c0c3e-1d2b-4c5a-8e7f-001122334455';
const PT = '7a1c2a4e-3b7d-4c1e-9a55-2d8f0e7b9c10';

beforeEach(() => {
  api.answer = { sub: SUB, company: PT };
  api.fail = false;
  api.calls = [];
});
afterEach(() => {
  cleanup();
  document.head.innerHTML = '';
});

const show = (path = '/payroll', onSignOut = vi.fn()) =>
  ({ onSignOut, ...render(<MemoryRouter initialEntries={[path]}><FigbloomBar email="jane@acme.example" onSignOut={onSignOut} /></MemoryRouter>) });

describe('FigbloomBar', () => {
  it('draws the bar with the account, the company and the page name, and keeps its space', async () => {
    const { container } = show();
    await waitFor(() => expect(container.querySelector('figbloom-bar')).not.toBeNull());
    const bar = container.querySelector('figbloom-bar')!;
    expect(bar.getAttribute('product')).toBe('hr');
    expect(bar.getAttribute('user-sub')).toBe(SUB);
    expect(bar.getAttribute('user-email')).toBeNull();
    expect(bar.getAttribute('company')).toBe(PT);
    expect(bar.getAttribute('page-name')).toBe('Payroll');
    expect(bar.className).toBe('hr-figbloom-bar');
    expect(document.documentElement.classList.contains('figbloom-bar-on')).toBe(true);
    expect(api.calls).toEqual(['GET /figbloom-bar/context']);
  });
  it('loads the portal\'s script once', async () => {
    show();
    await waitFor(() => expect(document.head.querySelectorAll('script[src="https://erp.figbloom.org/bar/v1/bar.js"]')).toHaveLength(1));
  });
  it('the fallback: a link home and HR\'s own Sign out', async () => {
    const { container, onSignOut } = show();
    await waitFor(() => expect(container.querySelector('figbloom-bar a')).not.toBeNull());
    expect(container.querySelector('figbloom-bar a')!.getAttribute('href')).toBe('https://erp.figbloom.org/home');
    (container.querySelector('figbloom-bar button[data-figbloom-sign-out]') as HTMLButtonElement).click();
    expect(onSignOut).toHaveBeenCalledWith(`https://erp.figbloom.org/auth/figbloom/sign-out?return=${encodeURIComponent(`${window.location.origin}/login`)}`);
  });
  it('the bar\'s own Sign out event: HR signs out itself (the bar does not go on by itself)', async () => {
    const { container, onSignOut } = show();
    await waitFor(() => expect(container.querySelector('figbloom-bar')).not.toBeNull());
    const event = new CustomEvent('figbloom-bar-sign-out', { bubbles: true, composed: true, cancelable: true });
    act(() => {
      container.querySelector('figbloom-bar')!.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(onSignOut).toHaveBeenCalledTimes(1);
  });
  it('a login with no Figbloom account, in a company not linked: the email instead, no company', async () => {
    api.answer = { sub: null, company: null };
    const { container } = show('/employees');
    await waitFor(() => expect(container.querySelector('figbloom-bar')).not.toBeNull());
    const bar = container.querySelector('figbloom-bar')!;
    expect(bar.getAttribute('user-email')).toBe('jane@acme.example');
    expect(bar.hasAttribute('user-sub')).toBe(false);
    expect(bar.hasAttribute('company')).toBe(false);
  });
  it('still draws when HR can\'t answer', async () => {
    api.fail = true;
    const { container } = show();
    await waitFor(() => expect(container.querySelector('figbloom-bar')).not.toBeNull());
  });
  it('takes its class off the page when it goes', async () => {
    const { unmount } = show();
    unmount();
    expect(document.documentElement.classList.contains('figbloom-bar-on')).toBe(false);
  });
});

describe('another account in the portal (figbloom-bar-account-mismatch)', () => {
  const PORTAL = '33333333-3333-4333-8333-333333333333';
  const mismatch = (detail: Record<string, unknown>) => {
    const event = new CustomEvent('figbloom-bar-account-mismatch', { detail, cancelable: true });
    document.dispatchEvent(event);
    return event;
  };
  const showWith = (onAccountMismatch = vi.fn()) => {
    const r = render(
      <MemoryRouter initialEntries={['/payroll']}>
        <FigbloomBar email="jane@acme.example" onSignOut={vi.fn()} onAccountMismatch={onAccountMismatch} />
      </MemoryRouter>,
    );
    return { onAccountMismatch, ...r };
  };
  beforeEach(() => {
    vi.stubEnv('VITE_FIGBLOOM_BAR', 'on');
    vi.stubEnv('VITE_FIGBLOOM_SIGN_IN', 'on');
    consoleHost.on = false;
    sessionStorage.clear();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("HR's own account in productSub: HR takes the event and switches", async () => {
    const { container, onAccountMismatch } = showWith();
    await waitFor(() => expect(container.querySelector('figbloom-bar')?.getAttribute('user-sub')).toBe(SUB));
    const event = mismatch({ portalSub: PORTAL, productSub: SUB });
    expect(event.defaultPrevented).toBe(true);
    expect(onAccountMismatch).toHaveBeenCalledWith(PORTAL);
    // the same pair again in this tab (another page load): left to the bar
    expect(mismatch({ portalSub: PORTAL, productSub: SUB }).defaultPrevented).toBe(false);
    expect(onAccountMismatch).toHaveBeenCalledTimes(1);
  });
  it("the listener is on before the bar's script is added, so an event fired at once is never missed", async () => {
    const seen: boolean[] = [];
    const observer = new MutationObserver(() => {
      if (document.head.querySelector('script[src*="/bar/v1/bar.js"]') && !seen.length) {
        seen.push(mismatch({ portalSub: PORTAL, productSub: SUB }).defaultPrevented);
      }
    });
    observer.observe(document.head, { childList: true });
    const { onAccountMismatch } = showWith();
    await waitFor(() => expect(seen).toEqual([true]));
    observer.disconnect();
    expect(onAccountMismatch).toHaveBeenCalledWith(PORTAL);
  });
  it('a no-op with the bar or auto sign-in switched off', async () => {
    vi.stubEnv('VITE_FIGBLOOM_SIGN_IN', '');
    const { container, onAccountMismatch } = showWith();
    await waitFor(() => expect(container.querySelector('figbloom-bar')).not.toBeNull());
    expect(mismatch({ portalSub: PORTAL, productSub: SUB }).defaultPrevented).toBe(false);
    expect(onAccountMismatch).not.toHaveBeenCalled();
  });
  it('another productSub: ignored (the bar does its own thing)', async () => {
    const { container, onAccountMismatch } = showWith();
    await waitFor(() => expect(container.querySelector('figbloom-bar')).not.toBeNull());
    const event = mismatch({ portalSub: PORTAL, productSub: 'not-hrs-account' });
    expect(event.defaultPrevented).toBe(false);
    expect(onAccountMismatch).not.toHaveBeenCalled();
  });
  it('no loop: right after a switch in this tab, the next one is left to the bar', async () => {
    sessionStorage.setItem(`hr:figbloom-account-switch:${PORTAL}:${SUB}`, String(Date.now()));
    const { container, onAccountMismatch } = showWith();
    await waitFor(() => expect(container.querySelector('figbloom-bar')).not.toBeNull());
    expect(mismatch({ portalSub: PORTAL, productSub: SUB }).defaultPrevented).toBe(false);
    expect(onAccountMismatch).not.toHaveBeenCalled();
  });
  it('the console: never', async () => {
    consoleHost.on = true;
    const { container, onAccountMismatch } = showWith();
    await waitFor(() => expect(container.querySelector('figbloom-bar')).not.toBeNull());
    expect(mismatch({ portalSub: PORTAL, productSub: SUB }).defaultPrevented).toBe(false);
    expect(onAccountMismatch).not.toHaveBeenCalled();
  });
});

