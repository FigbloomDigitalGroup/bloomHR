// platform_product_modules.js: Figbloom POS, Figbloom Projects and Figbloom Operations per organisation, switched on
// and off from the console's Accounting organisations page (POS and Operations always come with Accounting, so an
// Accounting organisation is where they belong). The platform API does the work (figbloomHR-platform
// services/platform/src/app.ts, PUT /tenants/{id}/modules/{module}, migrations 0019 and 0020):
//
//   - Switching POS or Operations on also switches Accounting on (WITH_ACCOUNTING), in the same transaction.
//   - Switching Accounting off while POS or Operations is on is refused (409 accounting_required_by_pos or
//     accounting_required_by_operations). Any refusal from the
//     platform is passed through as it is ({ error: { code, message } }), so the console shows its message.
//   - Switching on is status "active"; switching off is status "suspended" (a suspended product shows as Off; Switch on sets it back to "active"). Recorded on the platform as
//     console:<your email>. No admins are sent: the product sets itself up from the company profile and its people
//     (platform.module.enabled and platform.member.changed).
//
//   GET /modules/:tenantId (view) -> { organization: { platform_tenant_id, modules: { accounting, pos, projects, operations } } },
//     each { on, status } (status: the platform's module status, or null when it was never switched on).
//   PUT /modules/:tenantId/:module (approve_companies), body { on: boolean }, module pos, projects or operations -> the same answer.
//
// Only a tenant linked to the page's product (e.g. accounting) is accepted: anything else is a 404.
import { PlatformError } from "./platform_client.js";
import { callPlatform, callerWith } from "./platform_school_groups_routes.js";
import { tenantParts } from "./platform_school_hr_routes.js";

export const SWITCHABLE_MODULES = ["pos", "projects", "operations"];
const SHOWN_MODULES = ["accounting", ...SWITCHABLE_MODULES];
const ON_STATUSES = ["trial", "active", "past_due"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** { accounting, pos, projects, operations }, each { on, status }, from the platform's modules for a tenant. */
export function moduleStates(modules) {
  const out = {};
  for (const name of SHOWN_MODULES) {
    const m = (modules ?? []).find((x) => x?.module === name);
    const status = typeof m?.status === "string" ? m.status : null;
    out[name] = { on: ON_STATUSES.includes(status), status };
  }
  return out;
}

/**
 * Adds GET /modules/:id and PUT /modules/:id/:module to a product's console router.
 *   module       the page's product on the platform ("accounting"): the tenant must be linked to it
 *   product      its name in messages ("Figbloom Accounting")
 *   noun         one organisation, in messages ("an Accounting organisation")
 *   notFoundCode the 404's code
 *   viewDenied   the 403 message for a role that can't see the page
 */
export function addProductModuleRoutes(router, { module, product, noun, notFoundCode, viewDenied, tag, send, platformTimeoutMs }) {
  const tenantParam = (req) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) throw new PlatformError(400, "invalid_tenant_id", `That is not ${noun}'s platform ID.`);
    return id;
  };
  const readTenant = async (id) => {
    const parts = tenantParts(await callPlatform("GET", `/tenants/${encodeURIComponent(id)}`, null, platformTimeoutMs));
    if (!parts.links.some((l) => l?.module === module && l.local_tenant_id)) {
      throw new PlatformError(404, notFoundCode, `That platform account isn't a ${product} organisation.`);
    }
    return parts;
  };
  const answer = (id, parts) => ({ organization: { platform_tenant_id: id, modules: moduleStates(parts.modules) } });

  router.get("/modules/:id", async (req, res) => {
    try {
      await callerWith(req, "view", viewDenied);
      const id = tenantParam(req);
      res.json(answer(id, await readTenant(id)));
    } catch (err) {
      send(res, err);
    }
  });

  router.put("/modules/:id/:module", async (req, res) => {
    try {
      const caller = await callerWith(req, "approve_companies", "Only an owner or admin can switch products on or off for an organisation.");
      const id = tenantParam(req);
      const name = String(req.params.module || "");
      if (!SWITCHABLE_MODULES.includes(name)) {
        throw new PlatformError(400, "invalid_module", `Only ${SWITCHABLE_MODULES.slice(0, -1).join(", ")} and ${SWITCHABLE_MODULES.at(-1)} can be switched here.`);
      }
      const on = req.body?.on;
      if (typeof on !== "boolean") throw new PlatformError(400, "invalid_on", "Say whether to switch it on or off (on: true or false).");
      if (!caller.email) throw new PlatformError(400, "no_actor_email", "Your login has no email to record this under.");

      await readTenant(id);
      await callPlatform(
        "PUT",
        `/tenants/${encodeURIComponent(id)}/modules/${name}`,
        { status: on ? "active" : "suspended", actor_email: caller.email },
        platformTimeoutMs
      );
      console.log(tag, name, on ? "switched on" : "switched off", "for", id);
      res.json(answer(id, await readTenant(id)));
    } catch (err) {
      send(res, err);
    }
  });
}
