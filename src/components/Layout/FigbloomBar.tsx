// The Figbloom bar at the top of HR (src/lib/figbloomBar.ts, ERP/PORTAL_CONTRACT.md 5.4): the portal's <figbloom-bar>
// element, with the person's Figbloom account (user-sub), the platform tenant of the company they work in (company)
// and a fixed name for the page. Its children are the fallback, shown only if the bar's script doesn't load: a link to
// the Figbloom home and HR's own Sign out. Rendered only while VITE_FIGBLOOM_BAR is on (App.tsx).
//
// Sign out from the bar: HR ends its own session, then the portal's sign-out ends the Figbloom session and comes back
// to HR's /login.
//
// Another account in the portal (figbloom-bar-account-mismatch, lib/figbloomAutoSignIn.ts): when the bar's productSub
// is the Figbloom account HR gave it, HR takes the event and switches to the portal's account (onAccountMismatch).
import { createElement, useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { apiRequest } from '../../lib/adminApi';
import { barPageName, loadBarScript, portalSignOutUrl, portalUrl } from '../../lib/figbloomBar';
import { ACCOUNT_MISMATCH_EVENT, noteAccountSwitch, switchTarget, type AccountMismatch } from '../../lib/figbloomAutoSignIn';
import { isConsoleHost } from '../../lib/console';

interface BarContext {
  sub: string | null;
  company: string | null;
}

interface Props {
  /** the signed-in person's email: passed only when HR knows no Figbloom account for them */
  email?: string | null;
  /** HR's own sign-out, then the browser goes to `then` */
  onSignOut: (then: string) => void | Promise<void>;
  /** the portal is signed in as another account (portalSub) than HR's: end HR's session only and sign in again */
  onAccountMismatch?: (portalSub: string) => void | Promise<void>;
}

export default function FigbloomBar({ email, onSignOut, onAccountMismatch }: Props) {
  const location = useLocation();
  const [context, setContext] = useState<BarContext | null>(null);

  useEffect(() => {
    document.documentElement.classList.add('figbloom-bar-on');
    return () => document.documentElement.classList.remove('figbloom-bar-on');
  }, []);

  useEffect(() => {
    let live = true;
    apiRequest<BarContext>('GET', '/figbloom-bar/context')
      .then((c) => live && setContext({ sub: c?.sub ?? null, company: c?.company ?? null }))
      // the bar still draws (it asks the portal for the person's companies); it just can't name the company
      .catch(() => live && setContext({ sub: null, company: null }));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    const signOut = (event: Event) => {
      event.preventDefault();
      void onSignOut(portalSignOutUrl());
    };
    document.addEventListener('figbloom-bar-sign-out', signOut);
    return () => document.removeEventListener('figbloom-bar-sign-out', signOut);
  }, [onSignOut]);

  // Another account in the portal. The listener goes on before the bar's script is loaded (it may fire as soon as it
  // runs), and the script waits for HR's own account, so the comparison is always against it.
  const currentSub = context?.sub ?? null;
  useEffect(() => {
    if (!context) return;
    const mismatch = (event: Event) => {
      if (!onAccountMismatch) return;
      const detail = (event as CustomEvent<AccountMismatch>).detail;
      // only HR's own account, a pair not handled in this tab lately, never the console; otherwise not cancelled, so
      // the bar shows its own notice
      const portalSub = switchTarget({ detail, currentSub, consoleHost: isConsoleHost() });
      if (!portalSub || !currentSub) return;
      noteAccountSwitch(portalSub, currentSub);
      event.preventDefault();
      void onAccountMismatch(portalSub);
    };
    document.addEventListener(ACCOUNT_MISMATCH_EVENT, mismatch);
    loadBarScript();
    return () => document.removeEventListener(ACCOUNT_MISMATCH_EVENT, mismatch);
  }, [context, currentSub, onAccountMismatch]);

  const fallback = [
    createElement('a', { key: 'home', href: `${portalUrl()}/home` }, 'Figbloom home'),
    createElement(
      'button',
      { key: 'out', type: 'button', 'data-figbloom-sign-out': '', onClick: () => void onSignOut(portalSignOutUrl()) },
      'Sign out',
    ),
  ];
  // until HR knows the person's account the element waits (the 48 pixels are kept by the page's padding)
  if (!context) return null;
  const attributes: Record<string, string> = { class: 'hr-figbloom-bar', product: 'hr', 'page-name': barPageName(location.pathname) };
  if (context.sub) attributes['user-sub'] = context.sub;
  else if (email) attributes['user-email'] = email;
  if (context.company) attributes.company = context.company;
  // the element is the portal's web component: React 18 sets these as plain attributes (so "class", not className)
  return createElement('figbloom-bar', attributes, fallback);
}
