import { useEffect, useState } from 'react';
import { ApiError } from '../../lib/adminApi';
import { supportMe, type StaffRole } from '../../lib/platformSupport';

// The signed-in staff member's Figbloom Support role (Helpdesk decides), asked once per page load.
// undefined while asking; { error } when Support isn't set up or they aren't on it.

export interface SupportAccess {
  /** Helpdesk's role; null from an older Helpdesk (treated as a Support agent) */
  role: StaffRole | null;
  admin: boolean;
  error: string | null;
  /** Helpdesk's or the console's code: support_not_set_up, NOT_AN_AGENT, DESK_NOT_SET_UP, ... */
  code: string | null;
}

let cached: Promise<SupportAccess> | null = null;

export function supportAccess(): Promise<SupportAccess> {
  cached ??= supportMe().then(
    (r) => ({ role: r.role ?? null, admin: r.role === 'ADMIN', error: null, code: null }),
    (err: unknown) => {
      cached = null; // asked again next time
      return { role: null, admin: false, error: errorText(err), code: err instanceof ApiError ? err.code ?? null : null };
    }
  );
  return cached;
}

/** For tests. */
export function resetSupportAccess() {
  cached = null;
}

export function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'support_not_set_up') return "Figbloom Support isn't set up in the console yet.";
    if (err.code === 'NOT_AN_AGENT') return "You aren't on Figbloom Support. Ask the Support admin to add you.";
    if (err.code === 'DESK_NOT_SET_UP') return "Figbloom Support's desk isn't set up in Helpdesk yet.";
  }
  return err instanceof Error && err.message ? err.message : 'Something went wrong. Try again.';
}

export function useSupportAccess(): SupportAccess | undefined {
  const [access, setAccess] = useState<SupportAccess | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void supportAccess().then((a) => live && setAccess(a));
    return () => {
      live = false;
    };
  }, []);
  return access;
}
