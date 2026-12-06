// figbloom_bar_routes.js: what the HR web app needs to draw the Figbloom bar (ERP/PORTAL_CONTRACT.md 5.4), the shared
// bar of the ERP portal (erp.figbloom.org) and every Figbloom product.
//
//   GET /api/figbloom-bar/context -> { sub, company }
//     sub       the signed-in person's Figbloom (Cognito, customers pool) account: the bar's user-sub, so the portal
//               can refuse to show another person's companies. null when the login has no Figbloom account yet.
//     company   the platform tenant id of the company the person is working in (tenants.platform_tenant_id): the
//               bar's company. null when HR hasn't linked the company to a platform tenant.
//   Only the caller's own login and current company; never cached.
//
//   POST /api/figbloom-bar/can-switch { portalSub } -> { ok }
//     Before HR ends its session to take the portal's account (the bar's figbloom-bar-account-mismatch,
//     src/lib/figbloomAutoSignIn.ts): whether that Figbloom account's sign-in would pass. The same rule as the web
//     app's sign-in check (sign_in_rules.js, used by src/lib/signInChecks.ts), on the same company: the login linked
//     to it (identity_links, customers pool), not blocked, its profile in the company its session lands in
//     (user_profiles.tenant_id, active), ACTIVE, and (but for ADMIN) not someone whose employee record there says they
//     have left, by the company's day (Africa/Nairobi) and one day stricter than the browser's (sign_in_rules.js).
//     Only yes or no: never who it is. 5xx when it can't tell (the web app then keeps the session).
//     A signed-in person only; not their own Figbloom account; at most CAN_SWITCH_PER_MINUTE asks a minute per login.
//     A stronger proof that the caller really is signed in to the portal as portalSub (a token the portal signs) is a
//     possible later improvement.
//
// Settings (server only): FIGBLOOM_BAR (on, true, yes or 1 to answer, switches.js; otherwise 404 bar_off). The web app has its own switch,
// VITE_FIGBLOOM_BAR (src/lib/figbloomBar.ts).
import express from "express";
import { admin, authenticate, HttpError } from "./admin_routes.js";
import { switchOn } from "./switches.js";
import { calendarDay, signInVerdict } from "./sign_in_rules.js";

export const figbloomBarEnabled = (env = process.env) => switchOn(env.FIGBLOOM_BAR);

/** The database (service role), behind a small interface for tests. */
export function supabaseBarStore(db = admin) {
  return {
    async subOf(userId) {
      const { data, error } = await db.from("identity_links").select("sub").eq("user_id", userId).eq("pool", "customers").maybeSingle();
      if (error) throw new Error(`identity_links: ${error.message}`);
      return data?.sub ?? null;
    },
    async platformTenantOf(tenantId) {
      const { data, error } = await db.from("tenants").select("platform_tenant_id").eq("id", tenantId).maybeSingle();
      if (error) throw new Error(`tenants: ${error.message}`);
      return data?.platform_tenant_id ?? null;
    },
  };
}

const CODES = { 400: "bad_request", 401: "unauthorized", 403: "forbidden", 404: "not_found", 409: "conflict", 429: "too_many_requests" };
/** The error code for an HttpError's status. */
export const codeFor = (status) => CODES[status] ?? (status >= 500 ? "server_error" : "error");

const SUB_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CAN_SWITCH_PER_MINUTE = 10;

/** Whether the login of a Figbloom account could sign in to HR (see the top of this file). Throws when it can't tell. */
export function supabaseSwitchStore(db = admin, { now = () => new Date() } = {}) {
  const check = (what, { data, error }) => {
    if (error) throw new Error(`${what}: ${error.message || "failed"}`);
    return data;
  };
  return {
    async canSignIn(sub) {
      const link = check("identity_links", await db.from("identity_links").select("user_id").eq("pool", "customers").eq("sub", sub).maybeSingle());
      if (!link?.user_id) return false;
      const { data: auth, error } = await db.auth.admin.getUserById(link.user_id);
      if (error) {
        // only a login that is really gone is a no; anything else means we can't tell
        if (error.status === 404 || /not.?found/i.test(String(error.message || ""))) return false;
        throw new Error(`auth user: ${error.status ?? ""} ${error.message || "failed"}`.trim());
      }
      if (!auth?.user) return false;
      const bannedUntil = auth.user.banned_until ? Date.parse(auth.user.banned_until) : NaN;
      if (Number.isFinite(bannedUntil) && bannedUntil > now().getTime()) return false;
      // the company the session lands in, as the web app's users view sees it: the profile's, while it is active
      const profile = check("user_profiles", await db.from("user_profiles").select("tenant_id, role, account_status").eq("user_id", link.user_id).maybeSingle());
      const tenant = profile?.tenant_id ? check("tenants", await db.from("tenants").select("status").eq("id", profile.tenant_id).maybeSingle()) : null;
      const visible = profile && tenant?.status === "active" ? profile : null;
      const today = calendarDay(now(), "Africa/Nairobi");
      const first = signInVerdict({ profile: visible, today, inclusive: true });
      if (!first.ok) return false;
      if (visible.role === "ADMIN") return true;
      const email = String(auth.user.email || "");
      const employees = email
        ? check("employees", await db.from("employees").select('"Status", "Termination Date"').eq("tenant_id", visible.tenant_id)
          .ilike('"Work Email"', email.replace(/[\\%_]/g, "\\$&"))) ?? []
        : [];
      return signInVerdict({ profile: visible, employees, today, inclusive: true }).ok;
    },
  };
}

/** At most `limit` calls a minute per key (in this server process). */
export function perMinuteLimiter(limit = CAN_SWITCH_PER_MINUTE, now = () => Date.now()) {
  const seen = new Map();
  return (key) => {
    const t = now();
    const recent = (seen.get(key) ?? []).filter((at) => t - at < 60 * 1000);
    if (recent.length >= limit) {
      seen.set(key, recent);
      return false;
    }
    recent.push(t);
    seen.set(key, recent);
    if (seen.size > 10000) seen.clear();
    return true;
  };
}

/** GET /context (mounted at /api/figbloom-bar). store, auth and env are for tests. */
export function createFigbloomBarRouter({
  store = supabaseBarStore(), switchStore = supabaseSwitchStore(), auth = authenticate, env = process.env, allow = perMinuteLimiter(),
} = {}) {
  const router = express.Router();
  router.post("/can-switch", async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    if (!figbloomBarEnabled(env)) return res.status(404).json({ error: { code: "bar_off", message: "The Figbloom bar isn't switched on here." } });
    try {
      const caller = await auth(req);
      if (!allow(caller.id)) return res.status(429).json({ error: { code: "too_many_requests", message: "Too many checks. Try again in a minute." } });
      const portalSub = typeof req.body?.portalSub === "string" ? req.body.portalSub.trim() : "";
      if (!SUB_RE.test(portalSub)) return res.status(400).json({ error: { code: "bad_request", message: "portalSub must be a Figbloom account id." } });
      const own = await store.subOf(caller.id);
      if (own && own.toLowerCase() === portalSub.toLowerCase()) {
        return res.status(400).json({ error: { code: "bad_request", message: "That is your own Figbloom account." } });
      }
      return res.json({ ok: !!(await switchStore.canSignIn(portalSub)) });
    } catch (err) {
      if (err instanceof HttpError) return res.status(err.status).json({ error: { code: codeFor(err.status), message: err.message } });
      console.error("[figbloom-bar] can-switch", err?.message || err);
      return res.status(500).json({ error: { code: "server_error", message: "Could not check the account." } });
    }
  });
  router.get("/context", async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    if (!figbloomBarEnabled(env)) return res.status(404).json({ error: { code: "bar_off", message: "The Figbloom bar isn't switched on here." } });
    try {
      const caller = await auth(req);
      const [sub, company] = await Promise.all([store.subOf(caller.id), store.platformTenantOf(caller.tenantId)]);
      return res.json({ sub, company });
    } catch (err) {
      if (err instanceof HttpError) return res.status(err.status).json({ error: { code: codeFor(err.status), message: err.message } });
      console.error("[figbloom-bar]", err?.message || err);
      return res.status(500).json({ error: { code: "server_error", message: "Could not read the bar's details." } });
    }
  });
  return router;
}
