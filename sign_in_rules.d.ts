// Types for sign_in_rules.js (used by the web app; the server is plain JavaScript).
export interface SignInProfile {
  account_status?: string | null;
  role?: string | null;
}
export type SignInVerdict =
  | { ok: true }
  | { ok: false; reason: 'no_profile' | 'left' }
  | { ok: false; reason: 'not_active'; account_status: string };
export function calendarDay(now?: Date, timeZone?: string | null): string;
export function employeeHasLeft(employee: Record<string, unknown> | null | undefined, today: string, inclusive?: boolean): boolean;
export function signInVerdict(input: {
  profile: SignInProfile | null | undefined;
  employees?: Record<string, unknown>[];
  today: string;
  inclusive?: boolean;
}): SignInVerdict;
