import { supabase } from './supabase';
import { calendarDay, signInVerdict } from '../../sign_in_rules.js';

// What every sign-in checks once the person has a session: password sign-in (Login) and "Sign in with Figbloom"
// (FigbloomCallback) alike. A refused person is signed out again. The rule itself is sign_in_rules.js, shared with the
// server's check before an account switch (figbloom_bar_routes.js POST /can-switch):
//   - the account is ACTIVE
//   - everyone but ADMIN still works there: not Inactive/Terminated, and their termination date hasn't come (an exit
//     approved for a later day keeps them signed in until then; it ends their access the day after their last day,
//     FIG-832)
export type SignInCheck = { ok: true; userData: any } | { ok: false; message: string };

export async function checkCanSignIn(userId: string, email: string): Promise<SignInCheck> {
  const { data: userData } = await supabase.from('users').select('*').eq('id', userId).single();
  const today = calendarDay(new Date(), null);
  const first = signInVerdict({ profile: userData, today });
  if (!first.ok && first.reason === 'no_profile') return { ok: false, message: 'Your account could not be loaded. Please try again.' };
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
