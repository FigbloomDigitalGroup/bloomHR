// platform_product_modules.js: Figbloom POS, Figbloom Projects and Figbloom Operations per organisation, switched on
// and off from the console's Accounting organisations page (POS and Operations always come with Accounting, so an
// Accounting organisation is where they belong). The platform API does the work (figbloomHR-platform
// services/platform/src/app.ts, PUT /tenants/{id}/modules/{module}, migrations 0019 and 0020):
//
//   - Switching POS or Operations on also switches Accounting on (WITH_ACCOUNTING), in the same transaction.
//   - Switching Accounting off while POS or Operations is on is refused (409 accounting_required_by_pos or
//     accounting_required_by_operations). Any refusal from the
//     platform is passed through as it is ({ error: { code, message } }), so the console shows its message.
//   - Switching on is status "active"; switching off is status "suspended" (a suspended product shows as Off; Switch on
//     sets it back to "active"). Recorded on the platform as console:<your email>.
//   - Switching on sends the organisation's admin as the admin to invite (admins), found as for "Enable HR & Payroll"
//     (platform_product_hr.js: the organisation's administrator from the product's own summary, read by the
//     organisation's own ID). POS, Projects and Operations refuse to set up a new company without one ("No administrator to add"),
//     so with no admin to send, the switch-on is refused here (409 no_admin) and the platform isn't called.
//   - Switching on again while the product is on but hasn't set the company up (no link from it: set_up false) is
//     allowed: the platform sends platform.module.enabled again while the product hasn't linked the account
//     (app.ts moduleEnabled()), so a failed set-up can be redone ("Set up again" on the page).
//
//   GET /modules/:tenantId (view) -> { organization: { platform_tenant_id, modules: { accounting, pos, projects, operations } } },
//     each { on, status, set_up } (status: the platform's module status, or null when it was never switched on;
//     set_up: the product has linked the account, i.e. it has a company for it).
//   PUT /modules/:tenantId/:module (approve_companies), body { on: boolean }, module pos, projects or operations -> the same answer.
//
// Only a tenant linked to the page's product (e.g. accounting) is accepted: anything else is a 404.
import { PlatformError } from "./platform_client.js";
import { callPlatform, callerWith } from "./platform_school_groups_routes.js";
import { tenantParts } from "./platform_school_hr_routes.js";

export const SWITCHABLE_MODULES = ["pos", "projects", "operations"];
const SHOWN_MODULES = ["accounting", ...SWITCHABLE_MODULES];
const PRODUCT_NAMES = { pos: "POS", projects: "Projects", operations: "Operations" };
const ON_STATUSES = ["trial", "active", "past_due"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const linkOf = (links, name) => (links ?? []).find((l) => l?.module === name && l.local_tenant_id) ?? null;

/** { accounting, pos, projects, operations }, each { on, status, set_up }, from the platform's modules and links for a tenant. */
export function moduleStates(modules, links) {
  const out = {};
  for (const name of SHOWN_MODULES) {
    const m = (modules ?? []).find((x) => x?.module === name);
    const status = typeof m?.status === "string" ? m.status : null;
    out[name] = { on: ON_STATUSES.includes(status), status, set_up: !!linkOf(links, name) };
  }
  return out;
}

/**
 * Switching POS, Projects or Operations on for a tenant linked to the page's product, shared by the Products card
 * (addProductModuleRoutes) and the console's Requests page (platform_product_requests_routes.js):
 *   readTenant(id)  the platform's tenant, or 404 notFoundCode when it isn't linked to `module`
 *   switchOn({ id, name, actorEmail, requestId?, parts? })  sends the organisation's admins (409 no_admin with none:
 *     the platform isn't called) and, with requestId, approves that portal request in the same call
 * Options as for addProductModuleRoutes.
 */
export function productModuleSwitcher({ module, product, notFoundCode, platformTimeoutMs, organizations, admins }) {
  const notProduct = () => new PlatformError(404, notFoundCode, `That platform account isn't a ${product} organisation.`);
  const readTenant = async (id) => {
    const parts = tenantParts(await callPlatform("GET", `/tenants/${encodeURIComponent(id)}`, null, platformTimeoutMs));
    if (!linkOf(parts.links, module)) throw notProduct();
    return parts;
  };

  /** The admins to send for this tenant's organisation (as for Enable HR & Payroll); refused when there are none. */
  const adminsFor = async (id, parts, name) => {
    const { organizations: list } = await organizations(platformTimeoutMs);
    const org = list.find((o) => o.platform_tenant_id === id);
    if (!org) throw notProduct();
    const sent = await admins(org.local_organization_id ?? String(linkOf(parts.links, module).local_tenant_id));
    if (!sent.length) {
      throw new PlatformError(
        409,
        "no_admin",
        `${org.name || "This organisation"} has no admin with an email address in ${product}, and Figbloom ${PRODUCT_NAMES[name]} ` +
          "needs one to set it up. Add an admin to the organisation first, then switch it on."
      );
    }
    return sent;
  };

  const switchOn = async ({ id, name, actorEmail, requestId, parts }) => {
    const sent = await adminsFor(id, parts ?? (await readTenant(id)), name);
    const answer = await callPlatform(
      "PUT",
      `/tenants/${encodeURIComponent(id)}/modules/${name}`,
      { status: "active", admins: sent, actor_email: actorEmail, ...(requestId ? { request_id: requestId } : {}) },
      platformTimeoutMs
    );
    return { sent, answer };
  };

  return { readTenant, switchOn };
}

/**
 * Adds GET /modules/:id and PUT /modules/:id/:module to a product's console router.
 *   module        the page's product on the platform ("accounting"): the tenant must be linked to it
 *   product       its name in messages ("Figbloom Accounting")
 *   noun          one organisation, in messages ("an Accounting organisation")
 *   notFoundCode  the 404's code
 *   viewDenied    the 403 message for a role that can't see the page
 *   organizations (timeoutMs) => the platform's organisations of the product, as for addProductHrRoutes
 *   admins        (organizationId) => the admins to send (summaryAdmins()), as for addProductHrRoutes
 */
export function addProductModuleRoutes(router, { module, product, noun, notFoundCode, viewDenied, tag, send, platformTimeoutMs, organizations, admins }) {
  const { readTenant, switchOn } = productModuleSwitcher({ module, product, notFoundCode, platformTimeoutMs, organizations, admins });
  const tenantParam = (req) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) throw new PlatformError(400, "invalid_tenant_id", `That is not ${noun}'s platform ID.`);
    return id;
  };
  const answer = (id, parts) => ({ organization: { platform_tenant_id: id, modules: moduleStates(parts.modules, parts.links) } });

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

      const parts = await readTenant(id);
      // switching on answers the company's open portal request for it too (the platform finds it)
      let sent = null;
      if (on) ({ sent } = await switchOn({ id, name, actorEmail: caller.email, parts }));
      else await callPlatform("PUT", `/tenants/${encodeURIComponent(id)}/modules/${name}`, { status: "suspended", actor_email: caller.email }, platformTimeoutMs);
      console.log(tag, name, on ? "switched on" : "switched off", "for", id, ...(on ? ["admins sent", sent.length] : []));
      res.json(answer(id, await readTenant(id)));
    } catch (err) {
      send(res, err);
    }
  });
}
