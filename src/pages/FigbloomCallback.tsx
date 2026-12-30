import { useEffect, useRef, useState } from 'react';
import { supabase } from '../lib/supabase';
import AuthShell, { authLinkClass } from '../components/Company/AuthShell';
import { LoaderBlock } from '../components/UI/FigbloomLoader';
import { exchangeFigbloomCode, readFigbloomReturn, startFigbloomSignIn, type FigbloomPool } from '../lib/figbloomSignIn';
import { checkCanSignIn } from '../lib/signInChecks';
import { clearAutoAttempt, clearReturnPath, keepReturnPath } from '../lib/figbloomAutoSignIn';

// Pages a sign-in may come back to (an invitation, creating a company), never another site
const NEXT_PAGES = /^\/(join|create-company)(\?[^#]*)?$/;
const safeNext = (next: string | null) => (next && NEXT_PAGES.test(next) ? next : null);

interface Props {
  pool: FigbloomPool;
  // the app's usual next step after a sign-in (App: two-step code if the company asks for it, then the dashboard).
  // The console (staff) checks access itself once the session exists (ConsoleApp: platform admin, two-step code), so
  // it gets null and none of the company checks.
  onLoginSuccess: (userData: any) => void;
}

/**
 * Where Figbloom's sign-in page sends the browser back (lib/figbloomSignIn.ts): the API swaps the code for a one-time
 * sign-in token, verifying it gives the person's usual Supabase session, and then everything runs as after a
 * password sign-in: account status and employment (lib/signInChecks.ts), the company's two-step code, the dashboard.
 */
export default function FigbloomCallback({ pool, onLoginSuccess }: Props) {
  const [error, setError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  // the code is single use: never sent twice (React runs effects twice in development)
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const back = readFigbloomReturn(pool, new URLSearchParams(window.location.search));
    // the code must not stay in the address bar or the history
    window.history.replaceState(null, '', window.location.pathname);
    // a try HR started by itself that didn't work (no Figbloom session, cancelled, expired): HR's /login as usual, and
    // this tab doesn't try by itself again for a while (lib/figbloomAutoSignIn.ts)
    if ('error' in back && back.auto && pool === 'customers') {
      window.location.replace('/login');
      return;
    }
    const signIn = async () => {
      if ('error' in back) throw new Error(back.error);
      const { tokenHash } = await exchangeFigbloomCode(back);
      // kept before the session exists: verifying fires SIGNED_IN, and whatever lands the person next must find it
      if (back.auto) keepReturnPath(back.returnTo);
      const { data, error: otpError } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: 'email' });
      if (otpError || !data.user) throw new Error('Sign-in failed. Please try again.');
      if (pool === 'staff') {
        onLoginSuccess(null);
        return;
      }
      // an invitation or a new company to finish: back there, signed in (someone with no company yet has no account
      // and employment to check, and those pages need none)
      const next = safeNext(back.next);
      if (next) {
        window.location.assign(next);
        return;
      }
      const check = await checkCanSignIn(data.user.id, data.user.email ?? '');
      if (!check.ok && check.noCompany) {
        // invited but not joined yet: signed in, to the page with their invitations
        clearReturnPath();
        clearAutoAttempt();
        window.location.assign('/dashboard');
        return;
      }
      if (!check.ok) throw new Error(check.message);
      // signed in: a later arrival may try by itself again; the kept page opens at the next step (landing, or after
      // the two-step code)
      if (back.auto) clearAutoAttempt();
      onLoginSuccess(check.userData);
    };
    signIn().catch((err: unknown) => {
      clearReturnPath();
      setError(err instanceof Error ? err.message : 'Sign-in failed. Please try again.');
    });
  }, [pool, onLoginSuccess]);

  const again = () => {
    setRetrying(true);
    startFigbloomSignIn(pool).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : 'Please try again.');
      setRetrying(false);
    });
  };

  if (error) {
    return (
      <AuthShell title="Sign-in didn't finish" subtitle={error}>
        <button type="button" onClick={again} disabled={retrying} className={authLinkClass}>
          {retrying ? 'Opening Figbloom sign-in…' : 'Try again'}
        </button>
        <a href={pool === 'staff' ? '/' : '/login'} className={`${authLinkClass} ml-4`}>
          Back to sign in
        </a>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Signing you in…">
      <LoaderBlock label="Signing you in" compact />
    </AuthShell>
  );
}
