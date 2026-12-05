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
// Settings (server only): FIGBLOOM_BAR ("on" to answer; otherwise 404 bar_off). The web app has its own switch,
// VITE_FIGBLOOM_BAR (src/lib/figbloomBar.ts).
import express from "express";
import { admin, authenticate, HttpError } from "./admin_routes.js";

export const figbloomBarEnabled = (env = process.env) => String(env.FIGBLOOM_BAR || "").trim().toLowerCase() === "on";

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

/** GET /context (mounted at /api/figbloom-bar). store, auth and env are for tests. */
export function createFigbloomBarRouter({ store = supabaseBarStore(), auth = authenticate, env = process.env } = {}) {
  const router = express.Router();
  router.get("/context", async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    if (!figbloomBarEnabled(env)) return res.status(404).json({ error: { code: "bar_off", message: "The Figbloom bar isn't switched on here." } });
    try {
      const caller = await auth(req);
      const [sub, company] = await Promise.all([store.subOf(caller.id), store.platformTenantOf(caller.tenantId)]);
      return res.json({ sub, company });
    } catch (err) {
      if (err instanceof HttpError) return res.status(err.status).json({ error: { code: "forbidden", message: err.message } });
      console.error("[figbloom-bar]", err?.message || err);
      return res.status(500).json({ error: { code: "server_error", message: "Could not read the bar's details." } });
    }
  });
  return router;
}
