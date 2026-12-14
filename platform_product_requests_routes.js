// platform_product_requests_routes.js: the console's Requests page (/platform/requests), mounted at
// /api/platform/product-requests. Customers ask for a product in the ERP portal's "Add features" (erp.figbloom.org);
// the platform keeps the requests (figbloomHR-platform services/platform/src/app.ts: POST /me/tenants/{id}/product-requests,
// GET /product-requests, GET /product-requests/{id}, POST /product-requests/{id}/decline and /approve). Before this page staff only saw HR's.
//
//   GET  /                 (view)               -> { requests, can_decide }: every open request, any product and company
//   POST /:id/approve      (approve_companies)  POS, Projects or Operations only: switches the product on for the
//        request's company with request_id and the organisation's admins, as the Products card on the Accounting
//        organisations page does (platform_product_modules.js: the company must be an Accounting organisation, and one
//        with no admin is refused, 409 no_admin, without calling the platform)
//   POST /:id/decline      (approve_companies)  { reason? }: the portal shows the reason, or "No reason was given."
//   POST /:id/mark-done    (approve_companies)  { reason? }: marks the request approved without switching anything on,
//        for a company that already got the product another way (e.g. switched on for its Accounting organisation, a
//        different platform account from the one it asked on)
//
// Fleet (SELF_SETUP_MODULES) is approved here too, on a separate path: the product is switched on for the request's own
// platform account (PUT /tenants/{id}/modules/fleet { status: "active", request_id, actor_email }, no Accounting
// organisation needed). The platform marks the request approved, invites the account's owners plus the requester and
// sends platform.module.enabled (source "portal"); Fleet then creates the company and adds them (Fleet
// lib/platform/moduleEnabled.js). Decline and Mark as done work for Fleet as for the others. The Fleet companies page
// (FleetCompaniesPage.tsx) shows Fleet's open requests and uses these same routes.
//
// HR, Schools and Property decide their companies themselves (decision webhooks and the console's auto-approve,
// src/lib/platformAutoApprove.ts): their requests are listed read-only (decided_elsewhere), and the three actions refuse
// them (409 decided_elsewhere). Property doesn't act on platform.module.enabled yet, so switching it on here would
// approve the request without making a workspace; HR's requests have HR's own flow. Every action is recorded on the platform as console:<your email>.
import express from "express";
import { PLATFORM_TIMEOUT_MS, PlatformError } from "./platform_client.js";
import { MAX_REASON, callPlatform, callerWith, send } from "./platform_school_groups_routes.js";
import { platformRoleAllows } from "./platform_routes.js";
import { ACCOUNTING_TIMEOUT_MS, MODULE as ACCOUNTING, accountingAdmins, platformAccountingOrganizations } from "./platform_accounting_routes.js";
import { SWITCHABLE_MODULES, productModuleSwitcher } from "./platform_product_modules.js";

export { MAX_REASON } from "./platform_school_groups_routes.js";
/** Products that decide their own companies (decision webhooks, auto-approve): shown here, decided there. */
export const DECIDED_ELSEWHERE = ["hr", "schools", "property"];
/** Products that set themselves up from platform.module.enabled: Approve switches them on for the request's own account. */
export const SELF_SETUP_MODULES = ["fleet"];
const PAGE = 200; // the platform's largest page
const TAG = "[platform/product-requests]";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const str = (v, max = 1000) => (typeof v === "string" ? v.slice(0, max) : null);

/** One request as the page shows it; only the fields below reach the browser. */
export function toRequest(r) {
  const module = String(r?.module ?? "");
  const tenant = r?.tenant && typeof r.tenant === "object" ? r.tenant : {};
  const by = r?.requested_by && typeof r.requested_by === "object" ? r.requested_by : {};
  return {
    id: String(r?.id ?? ""),
    module,
    status: str(r?.status, 20),
    company: {
      platform_tenant_id: str(tenant.id ?? r?.tenant_id, 64),
      name: str(tenant.display_name, 200) || str(tenant.legal_name, 200) || null,
      status: str(tenant.status, 20),
    },
    requested_by: { name: str(by.name, 200), email: str(by.email, 254) },
    note: str(r?.note),
    created_at: str(r?.created_at, 40),
    /** the product's status on the company's account (null: never switched on) */
    module_status: str(r?.module_status, 20),
    decided_elsewhere: DECIDED_ELSEWHERE.includes(module),
    can_switch_on: SWITCHABLE_MODULES.includes(module) || SELF_SETUP_MODULES.includes(module),
  };
}

/** The open requests, newest first (up to the platform's largest page). */
async function openRequests(timeoutMs) {
  const result = await callPlatform("GET", `/product-requests?status=requested&limit=${PAGE}`, null, timeoutMs);
  if (!Array.isArray(result?.requests)) throw new PlatformError(502, "platform_unavailable", "The Figbloom platform sent something the console does not understand.");
  return { requests: result.requests.map(toRequest).filter((r) => r.id), truncated: Number(result.counts?.requested ?? 0) > PAGE };
}

/** An open request by ID (GET /product-requests/{id}): 404 when there is none, 409 when it was decided already. */
async function openRequest(id, timeoutMs) {
  let result;
  try {
    result = await callPlatform("GET", `/product-requests/${encodeURIComponent(id)}`, null, timeoutMs);
  } catch (err) {
    if (err instanceof PlatformError && err.status === 404) throw new PlatformError(404, "request_not_found", "That request couldn't be found.");
    throw err;
  }
  const found = result?.request && typeof result.request === "object" ? toRequest(result.request) : null;
  if (!found?.id) throw new PlatformError(502, "platform_unavailable", "The Figbloom platform sent something the console does not understand.");
  if (found.status !== "requested") {
    throw new PlatformError(409, "request_not_open", `That request isn't waiting any more: it was ${found.status}. Refresh the page.`);
  }
  return found;
}

function reasonOf(body) {
  const raw = body?.reason;
  if (raw != null && typeof raw !== "string") throw new PlatformError(400, "invalid_reason", "The reason must be text.");
  const reason = (raw || "").trim();
  if (reason.length > MAX_REASON) throw new PlatformError(400, "invalid_reason", `Keep the reason to ${MAX_REASON} characters.`);
  return reason;
}

const elsewhere = (r) =>
  new PlatformError(409, "decided_elsewhere", `Requests for ${r.module} are decided by that product (its own approval or auto-approve), not here.`);

/** The routes, mounted at /api/platform/product-requests. The timeouts are for tests. */
export function createProductRequestsRouter({ platformTimeoutMs = PLATFORM_TIMEOUT_MS, accountingTimeoutMs = ACCOUNTING_TIMEOUT_MS } = {}) {
  const router = express.Router();
  const switcher = productModuleSwitcher({
    module: ACCOUNTING, product: "Figbloom Accounting", notFoundCode: "not_an_accounting_organization", platformTimeoutMs,
    organizations: platformAccountingOrganizations, admins: (id) => accountingAdmins(id, accountingTimeoutMs),
  });

  /** The caller allowed to decide, the request (open, not another product's to decide) and the caller's email. */
  const deciding = async (req, refusal, { withReason = false } = {}) => {
    const caller = await callerWith(req, "approve_companies", refusal);
    // the permission first, then the input
    const reason = withReason ? reasonOf(req.body) : "";
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) throw new PlatformError(400, "invalid_request_id", "That is not a product request's ID.");
    if (!caller.email) throw new PlatformError(400, "no_actor_email", "Your login has no email to record this under.");
    const request = await openRequest(id, platformTimeoutMs);
    if (request.decided_elsewhere) throw elsewhere(request);
    return { caller, request, reason };
  };

  // GET /api/platform/product-requests -> { requests, truncated, can_decide }. Permission: view.
  router.get("/", async (req, res) => {
    try {
      const caller = await callerWith(req, "view", "Your console role can't see product requests.");
      const { requests, truncated } = await openRequests(platformTimeoutMs);
      res.json({ requests, truncated, can_decide: platformRoleAllows(caller.role, "approve_companies") });
    } catch (err) {
      send(res, err);
    }
  });

  // POST /api/platform/product-requests/:id/approve -> { request }. POS, Projects or Operations: switched on for the
  // request's company (an Accounting organisation) with its admins, and the request approved in the same call.
  router.post("/:id/approve", async (req, res) => {
    try {
      const { caller, request } = await deciding(req, "Only an owner or admin can approve product requests.");
      if (!request.can_switch_on) {
        throw new PlatformError(
          409,
          "cannot_switch_on_here",
          `${request.module} can't be switched on from this page. Switch it on where the product's companies are managed, or use Mark as done if the company already has it.`
        );
      }
      const tenantId = request.company.platform_tenant_id;
      if (SELF_SETUP_MODULES.includes(request.module)) {
        if (!tenantId) throw new PlatformError(502, "platform_unavailable", "The Figbloom platform sent a request with no company.");
        // admins left out: the platform invites the account's owners, plus the requester (request_id)
        const answer = await callPlatform(
          "PUT",
          `/tenants/${encodeURIComponent(tenantId)}/modules/${encodeURIComponent(request.module)}`,
          { status: "active", request_id: request.id, actor_email: caller.email },
          platformTimeoutMs
        );
        console.log(TAG, request.module, "approved and switched on for", tenantId);
        return res.json({ request: { ...request, status: answer?.request?.status ?? "approved" } });
      }
      let parts;
      try {
        parts = await switcher.readTenant(tenantId);
      } catch (err) {
        if (err instanceof PlatformError && err.code === "not_an_accounting_organization") {
          throw new PlatformError(
            409,
            "not_an_accounting_organization",
            `${request.company.name || "This company"} asked on a platform account that isn't an Accounting organisation, so it can't be switched on from here. ` +
              "If the company already has it on its Accounting organisation, use Mark as done."
          );
        }
        throw err;
      }
      const { sent, answer } = await switcher.switchOn({ id: tenantId, name: request.module, actorEmail: caller.email, requestId: request.id, parts });
      console.log(TAG, request.module, "approved and switched on for", tenantId, "admins sent", sent.length);
      res.json({ request: { ...request, status: answer?.request?.status ?? "approved" } });
    } catch (err) {
      send(res, err);
    }
  });

  // POST /api/platform/product-requests/:id/decline { reason? } -> { request }
  router.post("/:id/decline", async (req, res) => {
    try {
      const { caller, request, reason } = await deciding(req, "Only an owner or admin can decline product requests.", { withReason: true });
      await callPlatform("POST", `/product-requests/${request.id}/decline`, { ...(reason ? { reason } : {}), actor_email: caller.email }, platformTimeoutMs);
      res.json({ request: { ...request, status: "declined" } });
    } catch (err) {
      send(res, err);
    }
  });

  // POST /api/platform/product-requests/:id/mark-done { reason? } -> { request }: approved, nothing switched on
  router.post("/:id/mark-done", async (req, res) => {
    try {
      const { caller, request, reason } = await deciding(req, "Only an owner or admin can decide product requests.", { withReason: true });
      await callPlatform("POST", `/product-requests/${request.id}/approve`, { ...(reason ? { reason } : {}), actor_email: caller.email }, platformTimeoutMs);
      res.json({ request: { ...request, status: "approved" } });
    } catch (err) {
      send(res, err);
    }
  });

  return router;
}

export default createProductRequestsRouter();
