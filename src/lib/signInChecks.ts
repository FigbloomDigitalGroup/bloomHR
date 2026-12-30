import { supabase } from './supabase';
import { calendarDay, signInVerdict } from '../../sign_in_rules.js';

// What every sign-in checks once the person has a session: password sign-in (Login) and "Sign in with Figbloom"
// (FigbloomCallback) alike. A refused person is signed out again. The rule itself is sign_in_rules.js, shared with the
// server's check before an account switch (figbloom_bar_routes.js POST /can-switch):
//   - the account is ACTIVE
//   - everyone but ADMIN still works there: not Inactive/Terminated, and their termination date hasn't come (an exit
//     approved for a later day keeps them signed in until then; it ends their access the day after their last day,
//     FIG-832)
//
// Someone who belongs to no company yet (invited, not joined) has no profile either, and nothing here to check:
// noCompany says so, and the caller sends them on, still signed in, to the page with their invitations (NoCompany).
// Only when the database answers with no companies at all: with any company, or no answer, they are refused as before.
export type SignInCheck = { ok: true; userData: any } | { ok: false; message: string; noCompany?: true };

/** Whether the signed-in person belongs to no company at all; false when it can't tell. */
async function belongsToNoCompany(): Promise<boolean> {
  const { data, error } = await supabase.rpc('my_companies');
  return !error && Array.isArray(data) && data.length === 0;
}

export async function checkCanSignIn(userId: string, email: string): Promise<SignInCheck> {
  const { data: userData } = await supabase.from('users').select('*').eq('id', userId).single();
  const today = calendarDay(new Date(), null);
  const first = signInVerdict({ profile: userData, today });
  if (!first.ok && first.reason === 'no_profile') {
    const message = 'Your account could not be loaded. Please try again.';
    return (await belongsToNoCompany()) ? { ok: false, message, noCompany: true } : { ok: false, message };
  }
  if (!first.ok && first.reason === 'not_active') {
    await supabase.auth.signOut();
    return { ok: false, message: `Your account is ${String(first.account_status).toLowerCase()}. Please contact support.` };
  }

  if (userData.role !== 'ADMIN') {
    const { data: empData } = await supabase
      .from('employees')
      .select('Status, "Termination Date"')
      .eq('"Work Email"', email)
      .maybeSingle();
    const verdict = signInVerdict({ profile: userData, employees: empData ? [empData] : [], today });
    if (!verdict.ok) {
      await supabase.auth.signOut();
      return { ok: false, message: 'Your employment account has been deactivated. Please contact HR for assistance.' };
    }
  }

  return { ok: true, userData };
}
