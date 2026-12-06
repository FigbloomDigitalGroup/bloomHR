// sign_in_rules.js: the rule every sign-in meets, in one place for the web app (src/lib/signInChecks.ts: password
// sign-in and "Sign in with Figbloom") and the server (figbloom_bar_routes.js POST /can-switch: may the portal's
// account sign in to HR before HR ends the current session?). Plain JavaScript with no imports, so both can use it.
//
// The person's profile in the company the session lands in (user_profiles: one row per login, its tenant_id the
// company; the web app reads it through the users view, which shows it only while that company is active):
//   - no profile (none, or its company isn't active)                           no ("could not be loaded")
//   - account_status set and not ACTIVE                                       no
//   - not ADMIN, and their employee record in that company (by work email)
//     says they have left: Status Inactive or Terminated, or a Termination
//     Date before today                                                        no
//   - otherwise                                                               yes
//
// "Today": the web app uses the browser's calendar day, as it always has. The server can't know the browser's, so it
// uses the company's (Africa/Nairobi) and is stricter by one day (a Termination Date of today counts as left): around
// midnight the two can't disagree in the person's favour.

/** YYYY-MM-DD in a time zone (default Africa/Nairobi), or the browser's own day when timeZone is null. */
export function calendarDay(now = new Date(), timeZone = "Africa/Nairobi") {
  if (timeZone === null) {
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  }
  // en-CA writes dates as YYYY-MM-DD
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** Whether an employee record says the person has left by `today` (inclusive: a Termination Date of today too). */
export function employeeHasLeft(employee, today, inclusive = false) {
  if (!employee) return false;
  if (["inactive", "terminated"].includes(String(employee.Status ?? "").toLowerCase())) return true;
  const ended = String(employee["Termination Date"] ?? "").slice(0, 10);
  if (!ended) return false;
  return inclusive ? ended <= today : ended < today;
}

/**
 * The verdict for one sign-in. profile: { account_status, role } or null; employees: the person's employee records in
 * that company (by work email; the web app sees at most one). Resolves { ok: true } or { ok: false, reason }:
 * "no_profile", "not_active" (with account_status) or "left".
 */
export function signInVerdict({ profile, employees = [], today, inclusive = false }) {
  if (!profile) return { ok: false, reason: "no_profile" };
  if (profile.account_status && profile.account_status !== "ACTIVE") return { ok: false, reason: "not_active", account_status: profile.account_status };
  if (profile.role !== "ADMIN" && employees.some((e) => employeeHasLeft(e, today, inclusive))) return { ok: false, reason: "left" };
  return { ok: true };
}
