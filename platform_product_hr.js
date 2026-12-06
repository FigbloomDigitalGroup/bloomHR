// platform_product_hr.js: "HR & Payroll" per organisation for the console pages of products whose organisations are
// created in the console and have nothing to approve: Figbloom Accounting (platform_accounting_routes.js) and Figbloom
// CRM (platform_crm_routes.js). The same as for Fleet companies (platform_fleet_routes.js), shared here:
//
//   - Each organisation's platform tenant is one the product linked (tenant_module_links <product>): the one linked
//     with the product's own organisation ID (the product registers its tenant with that ID as the local ID), else the
//     organisation's only tenant linked to the product. Never a tenant without the product's link.
//   - Its HR state is off / enabling / on (hrState()); the list carries links only, so the rest are asked about one by
//     one (fillHrStates()).
//   - GET /hr/:tenantId (view): one tenant's HR state, for the page to follow while it is Enabling.
//   - POST /hr/:tenantId/enable (approve_companies): for an active organisation only (409 organization_not_active),
//     switches the hr module on for the tenant on the platform (recorded as console:<your email>), with the
//     organisation's administrator from the product's own summary (read by the organisation's own ID) as the admin to
//     invite, with a <product>_admin role (never fleet_* / property_* / school_*, so HR sets it up as a standalone
//     company: platform_events_routes.js enabledSource() and setupSource(); the platform names the source "console").
//     Answers how many admins were sent (admins_invited; 0: the product gave none, or didn't answer).
import { PlatformError } from "./platform_client.js";
import { callPlatform, callerWith } from "./platform_school_groups_routes.js";
import { hrState } from "./platform_school_hr_routes.js";
import { tenantHr } from "./platform_fleet_routes.js";
import { realEmail } from "./platform_events_routes.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The organisation's platform tenant linked to the product (see above), or null. */
export function linkedTenant(o, module, localId) {
  const tenants = Array.isArray(o?.tenants) ? o.tenants.filter((t) => t && typeof t === "object" && typeof t.id === "string") : [];
  const productLink = (t) => (Array.isArray(t.links) ? t.links.find((l) => l?.module === module && l.local_tenant_id != null) ?? null : null);
  const linked = tenants.filter((t) => productLink(t));
  return linked.find((t) => localId != null && String(productLink(t).local_tenant_id) === localId) ?? (linked.length === 1 ? linked[0] : null);
}

/** { platform_tenant_id, hr } for one of the platform's organisations (hr null without a linked tenant). */
export function tenantHrFields(o, module, localId) {
  const tenant = linkedTenant(o, module, localId);
  const links = Array.isArray(tenant?.links) ? tenant.links.filter((l) => l && typeof l === "object") : [];
  const modules = Array.isArray(tenant?.modules) ? tenant.modules.filter((m) => m && typeof m === "object") : undefined;
  return { platform_tenant_id: tenant ? tenant.id : null, hr: tenant ? hrState(modules, links) : null };
}

/**
 * The organisation's administrator for HR to invite, from the product's summary ({ admin_name, admin_email }):
 * [{ email, name, role }] when it has a real address, else nobody (HR's admins can then be invited from the console's
 * Invite admin, or from HR). Never throws.
 */
export async function summaryAdmins({ organizationId, idRe, readSummary, role, tag, product }) {
  if (!organizationId || !idRe.test(organizationId)) return [];
  try {
    const s = await readSummary(organizationId);
    const email = realEmail(s?.admin_email);
    return email ? [{ email, name: (s.admin_name ?? email).slice(0, 200), role }] : [];
  } catch (err) {
    console.warn(tag, `the organisation's admin couldn't be read from ${product}:`, err?.code || err?.message || err);
    return [];
  }
}

/**
 * Adds GET /hr/:id and POST /hr/:id/enable to a product's console router.
 *   module          the product's ID on the platform ("accounting", "crm")
 *   product         its name in messages ("Figbloom Accounting")
 *   noun            one organisation, in messages ("an Accounting organisation")
 *   notFoundCode    the 404's code ("not_an_accounting_organization")
 *   viewDenied      the 403 message for a role that can't see the page
 *   organizations   (timeoutMs) => the platform's organisations of the product ({ organizations }, each with id,
 *                   status, local_organization_id and platform_tenant_id)
 *   admins          (organizationId) => the admins to send (summaryAdmins())
 */
export function addProductHrRoutes(router, { module, product, noun, notFoundCode, viewDenied, tag, organizations, admins, send, platformTimeoutMs }) {
  const notProduct = () => new PlatformError(404, notFoundCode, `That platform account isn't a ${product} organisation.`);
  const tenantParam = (req) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) throw new PlatformError(400, "invalid_tenant_id", `That is not ${noun}'s platform ID.`);
    return id;
  };
  const productLinkOf = (links) => links.find((l) => l.module === module && l.local_tenant_id) ?? null;

  // GET /hr/:tenantId -> { organization: { platform_tenant_id, hr } }. Permission: view.
  router.get("/hr/:id", async (req, res) => {
    try {
      await callerWith(req, "view", viewDenied);
      const id = tenantParam(req);
      const now = await tenantHr(id, platformTimeoutMs);
      if (!productLinkOf(now.parts.links)) throw notProduct();
      res.json({ organization: { platform_tenant_id: id, hr: now.hr } });
    } catch (err) {
      send(res, err);
    }
  });

  // POST /hr/:tenantId/enable -> { organization: { platform_tenant_id, hr, admins_invited } }. Permission:
  // approve_companies (Owner, Admin). Already on: nothing is changed (admins_invited 0).
  router.post("/hr/:id/enable", async (req, res) => {
    try {
      const caller = await callerWith(req, "approve_companies", "Only an owner or admin can switch HR & Payroll on for an organisation.");
      const id = tenantParam(req);
      if (!caller.email) throw new PlatformError(400, "no_actor_email", "Your login has no email to record this under.");

      // the product's organisation this tenant is, and its platform status
      const { organizations: list } = await organizations(platformTimeoutMs);
      const org = list.find((o) => o.platform_tenant_id === id);
      if (!org) throw notProduct();
      if (org.status !== "active") {
        throw new PlatformError(409, "organization_not_active", `HR & Payroll can only be switched on for an active organisation (this one is ${org.status || "not active"}).`);
      }

      const before = await tenantHr(id, platformTimeoutMs);
      const link = productLinkOf(before.parts.links);
      if (!link) throw notProduct();
      if (before.hr.state === "on") return res.json({ organization: { platform_tenant_id: id, hr: before.hr, admins_invited: 0 } });
      // the product's organisation ID: the organisation's own link, which the product also uses as its tenant link's local ID
      const organizationId = org.local_organization_id ?? String(link.local_tenant_id);
      if (org.local_organization_id && String(link.local_tenant_id) !== org.local_organization_id) {
        console.warn(tag, "tenant", id, `is linked to ${product} as`, link.local_tenant_id, "but its organisation as", org.local_organization_id);
      }

      // HR invites whoever is listed here (passed on in platform.module.enabled)
      const sent = await admins(organizationId);
      await callPlatform("PUT", `/tenants/${encodeURIComponent(id)}/modules/hr`, { status: "active", admins: sent, actor_email: caller.email }, platformTimeoutMs);
      let hr;
      try {
        hr = (await tenantHr(id, platformTimeoutMs)).hr;
      } catch {
        hr = { state: "enabling", module_status: "active", hr_tenant_id: null };
      }
      // switched on; HR links its company shortly
      if (hr.state === "off" || hr.state === "unknown") hr = { ...hr, state: "enabling" };
      console.log(tag, "HR switched on for", id, "admins invited", sent.length);
      res.json({ organization: { platform_tenant_id: id, hr, admins_invited: sent.length } });
    } catch (err) {
      send(res, err);
    }
  });
}
