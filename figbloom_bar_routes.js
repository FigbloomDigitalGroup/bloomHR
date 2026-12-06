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
//     src/lib/figbloomAutoSignIn.ts): whether that Figbloom account could sign in to HR at all, with the checks a
//     Figbloom sign-in meets (FigbloomCallback, src/lib/signInChecks.ts): a bloomHR login linked to it (identity_links,
//     customers pool), not blocked, ACTIVE in at least one active company, and (but for ADMIN) not someone whose
//     employee record there says they have left. Only yes or no: never who it is. For a signed-in person only.
//
// Settings (server only): FIGBLOOM_BAR (on, true, yes or 1 to answer, switches.js; otherwise 404 bar_off). The web app has its own switch,
// VITE_FIGBLOOM_BAR (src/lib/figbloomBar.ts).
import express from "express";
import { admin, authenticate, HttpError } from "./admin_routes.js";
import { switchOn } from "./switches.js";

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
const today = () => new Date().toISOString().slice(0, 10);
const hasLeft = (e) => {
  const ended = String(e?.["Termination Date"] || "").slice(0, 10);
  return ["terminated", "inactive"].includes(String(e?.Status || "").toLowerCase()) || (!!ended && ended < today());
};

/** Whether the login of a Figbloom account could sign in to HR (see the top of this file). */
export function supabaseSwitchStore(db = admin) {
  const check = (what, { data, error }) => {
    if (error) throw new Error(`${what}: ${error.message || "failed"}`);
    return data;
  };
  return {
    async canSignIn(sub) {
      const link = check("identity_links", await db.from("identity_links").select("user_id").eq("pool", "customers").eq("sub", sub).maybeSingle());
      if (!link?.user_id) return false;
      const { data: auth, error } = await db.auth.admin.getUserById(link.user_id);
      if (error || !auth?.user) return false;
      const bannedUntil = auth.user.banned_until ? Date.parse(auth.user.banned_until) : NaN;
      if (Number.isFinite(bannedUntil) && bannedUntil > Date.now()) return false;
      const email = String(auth.user.email || "");
      const memberships = check("memberships", await db.from("memberships").select("tenant_id, role, account_status").eq("user_id", link.user_id)) ?? [];
      for (const m of memberships) {
        if (String(m.account_status || "").toUpperCase() !== "ACTIVE") continue;
        const tenant = check("tenants", await db.from("tenants").select("status").eq("id", m.tenant_id).maybeSingle());
        if (tenant?.status !== "active") continue;
        if (String(m.role || "").toUpperCase() === "ADMIN" || !email) return true;
        const employees = check("employees", await db.from("employees").select('"Status", "Termination Date"').eq("tenant_id", m.tenant_id)
          .ilike('"Work Email"', email.replace(/[\\%_]/g, "\\$&"))) ?? [];
        if (!employees.some(hasLeft)) return true;
      }
      return false;
    },
  };
}

/** GET /context (mounted at /api/figbloom-bar). store, auth and env are for tests. */
export function createFigbloomBarRouter({ store = supabaseBarStore(), switchStore = supabaseSwitchStore(), auth = authenticate, env = process.env } = {}) {
  const router = express.Router();
  router.post("/can-switch", async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    if (!figbloomBarEnabled(env)) return res.status(404).json({ error: { code: "bar_off", message: "The Figbloom bar isn't switched on here." } });
    try {
      await auth(req);
      const portalSub = typeof req.body?.portalSub === "string" ? req.body.portalSub.trim() : "";
      if (!SUB_RE.test(portalSub)) return res.status(400).json({ error: { code: "bad_request", message: "portalSub must be a Figbloom account id." } });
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
