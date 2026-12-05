// platform_accounting_routes.js: Figbloom Accounting's organisations in the Figbloom console (ERP/ACCOUNTING_CONTRACT.md
// phase 3, "the CRM_PLATFORM_CONTRACT pattern, product accounting").
//
//   console page --(Supabase session)--> /api/platform/accounting/organizations --+--(shared secret)--> Accounting /api/platform/organizations
//                                                                                 +--(client credentials)--> platform API /organizations
//
// The same as Figbloom CRM's organisations (platform_crm_routes.js): Figbloom staff create Accounting organisations
// here (Accounting's POST /api/platform/organizations, with the staff member's email as `by` for Accounting's audit),
// and there is nothing to approve, so the console creates, lists, suspends and reactivates. One Accounting Organization
// is one platform organisation, registered by product "accounting" with its own ID as the local ID; Accounting's summary
// carries the platform's ID for it (platformOrganizationId), null until Accounting has registered it. Suspending and
// reactivating are decided on the platform (POST /organizations/{id}/status), as for CRM; the platform tells
// Accounting through its decision webhook.
//
// The caller is checked as on every console route (callerWith(): a bearer token, then a row in platform_admins), then
// for their console role's permission: any console role sees the list (view); creating, suspending and reactivating
// need approve_companies (Owner, Admin), as for CRM. Neither Accounting nor the platform checks roles: they trust this
// backend, so the check here is the only one.
//
// Settings: ACCOUNTING_PLATFORM_URL (Accounting's address, e.g. https://accounting.figbloom.org, with or without /api)
// and ACCOUNTING_PLATFORM_SECRET (the same value as Accounting's console secret). Either unset: 503
// accounting_not_connected, which the console shows as "not connected yet". The platform's settings are the console
// client's (platform_school_groups_routes.js); without them the organisations still show, with Accounting's own status
// and no actions. The secret only ever goes into the x-platform-secret header: it is never logged nor sent back.
//
// Accounting sends counts only (active members, pending invitations, expenses this month, open approvals, invoices this
// month) and the names of the connected integrations: never an amount, a balance or a customer's data. toSummary() keeps
// only the fields below, so nothing else Accounting might add (an amount by mistake included) ever reaches the browser.
//
// HR & Payroll per organisation (as for Fleet companies, platform_fleet_routes.js): each organisation's platform tenant
// (one linked to Accounting: the one linked with the organisation's own ID, else its only tenant linked to Accounting)
// carries its HR state, off / enabling / on (hrState()); unknown ones are asked about one by one (fillHrStates()).
// Accounting's summary doesn't carry the tenant's ID, only the organisation's, so it is read from the platform's
// organisation list. POST /hr/:tenantId/enable (approve_companies, an active organisation only) switches the hr module
// on for that tenant on the platform with the organisation's first administrator from Accounting's summary (read by
// the organisation's own ID) as the admin to invite (role accounting_admin: not fleet_* nor property_*, so HR never
// reads it as another product's company; the platform names the source "console"), and says how many admins it sent.
// Figbloom HR then sets up the company (or finds the one already carrying that platform tenant), invites the admin and
// links it back. GET /hr/:tenantId is one tenant's HR state, for the page to follow while it is Enabling.
//
// Errors are { error: { code, message, field_errors? } }; field_errors ([{ path, message }], path one of name, slug,
// adminName, adminEmail) come from Accounting's own validation of a new organisation, or from the checks here.
import express from "express";
import { PLATFORM_TIMEOUT_MS, PlatformError } from "./platform_client.js";
import { MAX_REASON, callPlatform, callerWith } from "./platform_school_groups_routes.js";
import { hrState } from "./platform_school_hr_routes.js";
import { fillHrStates, tenantHr } from "./platform_fleet_routes.js";
import { realEmail } from "./platform_events_routes.js";

export { MAX_REASON } from "./platform_school_groups_routes.js";
export const ACCOUNTING_TIMEOUT_MS = 8 * 1000;
// creating provisions the organisation and sends its admin's invitation: give it longer, and never retry it
export const ACCOUNTING_CREATE_TIMEOUT_MS = 20 * 1000;
export const MODULE = "accounting";
const PAGE = 200; // the platform's largest page
const MAX_PAGES = 10; // 2,000 organisations: more than the console shows at once
const TAG = "[platform/accounting]";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNTING_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MAX_NAME = 200;
export const MAX_SLUG = 63;
export const MAX_EMAIL = 254;
const MAX_INTEGRATIONS = 20;
const MAX_INTEGRATION_NAME = 60;
// the admin role HR is told about: anything but fleet_* / property_* is a standalone company to HR
// (platform_events_routes.js enabledSource() and setupSource())
export const ACCOUNTING_ADMIN_ROLE = "accounting_admin";

/**
 * What the console may do to an Accounting organisation: the platform status it becomes, from which, and the
 * permission. Both are approve_companies, as for CRM. A reason is needed to suspend.
 */
export const ACTIONS = {
  suspend: { to: "suspended", from: ["active"], permission: "approve_companies", reason: true },
  reactivate: { to: "active", from: ["suspended"], permission: "approve_companies", reason: false },
};

const NOT_CONNECTED = "Figbloom Accounting isn't connected to the console yet.";

/** Accounting's address and secret, or 503 accounting_not_connected. */
function accountingSettings() {
  const url = String(process.env.ACCOUNTING_PLATFORM_URL || "").trim().replace(/\/+$/, "");
  const secret = String(process.env.ACCOUNTING_PLATFORM_SECRET || "").trim();
  if (!url || !secret) throw new PlatformError(503, "accounting_not_connected", NOT_CONNECTED);
  return { base: url.endsWith("/api") ? url : `${url}/api`, secret };
}

const accountingUnavailable = (message = "Figbloom Accounting didn't answer. Try again.") =>
  new PlatformError(502, "accounting_unavailable", message);

/** Accounting's field errors ([{ path, message }]), kept to the form's fields. */
function fieldErrorsOf(payload) {
  const list = Array.isArray(payload?.fieldErrors) ? payload.fieldErrors : Array.isArray(payload?.error?.fieldErrors) ? payload.error.fieldErrors : [];
  return list
    .filter((f) => f && typeof f.path === "string" && typeof f.message === "string" && f.message.trim())
    .map((f) => ({ path: f.path, message: f.message.trim().slice(0, 300) }))
    .slice(0, 20);
}

/** A PlatformError that may carry field errors. */
function accountingError(status, code, message, fieldErrors) {
  const err = new PlatformError(status, code, message);
  if (fieldErrors?.length) err.fieldErrors = fieldErrors;
  return err;
}

/**
 * One call to Accounting's console API (path under /api/platform). Resolves its JSON on 2xx. Its 4xx come back with
 * the same status, Accounting's code in lower case and its message (and field errors), except 401/403: the shared
 * secret was refused (a setting to fix here, not the caller's session), so that is a 502. Anything else (unreachable, a
 * timeout, 5xx, not JSON) is a 502 accounting_unavailable.
 */
export async function callAccounting(method, path, body, timeoutMs = ACCOUNTING_TIMEOUT_MS) {
  const { base, secret } = accountingSettings();
  let response;
  let payload;
  try {
    response = await fetch(`${base}/platform${path}`, {
      method,
      headers: {
        accept: "application/json",
        "x-platform-secret": secret,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    // the route and the error's name only: never the request (its headers carry the secret)
    console.error(TAG, method, path, timedOut ? "timed out" : `failed (${err?.name || "error"})`);
    throw accountingUnavailable(timedOut ? "Figbloom Accounting didn't answer in time. Try again." : undefined);
  }

  if (response.ok) {
    if (payload === null || typeof payload !== "object") {
      console.error(TAG, method, path, "answered", response.status, "without JSON");
      throw accountingUnavailable();
    }
    return payload;
  }
  if (response.status === 401 || response.status === 403) {
    console.error(TAG, "Accounting refused the shared secret (check ACCOUNTING_PLATFORM_SECRET)", response.status);
    throw accountingUnavailable("Figbloom Accounting refused the console's connection. Check its settings.");
  }
  if (response.status >= 400 && response.status < 500) {
    // the CRM envelope: { error: "<message>", code: "SLUG_TAKEN" | "VALIDATION_FAILED" | "NOT_FOUND", message, fieldErrors }; { error: { code, message } } too
    const e = payload?.error;
    const rawCode = typeof payload?.code === "string" ? payload.code : typeof e?.code === "string" ? e.code : "";
    const lower = rawCode.toLowerCase();
    const code = CODE_RE.test(lower) ? lower : "accounting_error";
    const raw = typeof payload?.message === "string" ? payload.message : typeof e === "string" ? e : typeof e?.message === "string" ? e.message : "";
    throw accountingError(
      response.status,
      code,
      raw.trim() ? raw.trim().slice(0, 500) : "Figbloom Accounting refused the request.",
      fieldErrorsOf(payload)
    );
  }
  console.error(TAG, method, path, "answered", response.status);
  throw accountingUnavailable();
}

const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
const count = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** The connected integrations' names (e.g. "eTIMS", "Paystack"), as plain short text; null when Accounting sent none. */
function integrationNames(v) {
  if (!Array.isArray(v)) return null;
  const names = [];
  for (const item of v) {
    const name = typeof item === "string" ? item : item && typeof item === "object" ? item.name : null;
    const s = str(name);
    if (s && !names.includes(s)) names.push(s.slice(0, MAX_INTEGRATION_NAME));
    if (names.length >= MAX_INTEGRATIONS) break;
  }
  return names;
}

/** Accounting's counts, as the console shows them: these only. */
function toCounts(c) {
  const counts = c && typeof c === "object" ? c : {};
  return {
    active_members: count(counts.activeMembers),
    pending_invitations: count(counts.pendingInvitations),
    expenses_this_month: count(counts.expensesThisMonth),
    open_approvals: count(counts.openApprovals),
    invoices_this_month: count(counts.invoicesThisMonth),
    connected_integrations: integrationNames(counts.connectedIntegrations ?? counts.integrations),
  };
}

const EMPTY_COUNTS = toCounts(null);

/**
 * One of Accounting's organisation summaries, as the console shows it. Only these fields: whatever else Accounting
 * might send (an amount included) never reaches the browser.
 */
export function toSummary(c) {
  const admin = c?.admin && typeof c.admin === "object" ? c.admin : null;
  return {
    id: String(c?.id ?? ""),
    name: String(c?.name ?? ""),
    slug: str(c?.slug),
    accounting_status: str(c?.status),
    created_at: str(c?.createdAt ?? c?.created_at),
    admin_name: str(admin?.name),
    admin_email: str(admin?.email),
    counts: toCounts(c?.counts),
    last_activity_at: str(c?.lastActivityAt ?? c?.last_activity_at),
    platform_organization_id: str(c?.platformOrganizationId ?? c?.platform_organization_id),
  };
}

const badAnswer = () => accountingUnavailable("Figbloom Accounting sent something the console does not understand.");

/** Accounting's link switched off: its whole console API answers 404, which is "not connected" here, as a missing setting. */
const linkOff = (err) =>
  err instanceof PlatformError && err.status === 404
    ? new PlatformError(503, "accounting_not_connected", "Figbloom Accounting isn't connected to the console yet (its platform link is switched off).")
    : err;

/** Accounting's summaries. */
export async function accountingOrganizations(timeoutMs) {
  let result;
  try {
    result = await callAccounting("GET", "/organizations", undefined, timeoutMs);
  } catch (err) {
    throw linkOff(err);
  }
  if (!Array.isArray(result.organizations)) {
    console.error(TAG, "GET /organizations answered without a list of organisations");
    throw badAnswer();
  }
  return result.organizations.map(toSummary).filter((c) => c.id);
}

/** One Accounting summary (404 not_found when Accounting doesn't know it). */
export async function accountingOrganization(id, timeoutMs) {
  const result = await callAccounting("GET", `/organizations/${encodeURIComponent(id)}`, undefined, timeoutMs);
  const s = result.organization && typeof result.organization === "object" ? toSummary(result.organization) : null;
  if (!s?.id) throw badAnswer();
  return s;
}

/**
 * The organisation's platform tenant: only one Accounting linked (tenant_module_links accounting). Accounting links its
 * tenant with its own organisation ID as the local ID, whether it registered it (PUT /products/accounting/tenants/
 * {organisation ID}) or the platform made it (PUT /tenants/{id}/links/accounting { local_tenant_id: organisation ID }),
 * so the one linked with the organisation's ID; else the organisation's only tenant with an accounting link.
 */
function accountingTenant(o, localId) {
  const tenants = Array.isArray(o?.tenants) ? o.tenants.filter((t) => t && typeof t === "object" && typeof t.id === "string") : [];
  const accountingLink = (t) => (Array.isArray(t.links) ? t.links.find((l) => l?.module === MODULE && l.local_tenant_id != null) ?? null : null);
  const linked = tenants.filter((t) => accountingLink(t));
  return linked.find((t) => localId != null && String(accountingLink(t).local_tenant_id) === localId) ?? (linked.length === 1 ? linked[0] : null);
}

function toPlatformOrganization(o) {
  const link = Array.isArray(o?.links) ? o.links.find((l) => l?.module === MODULE) ?? null : null;
  const localId = link?.local_organization_id != null ? String(link.local_organization_id) : null;
  const tenant = accountingTenant(o, localId);
  const links = Array.isArray(tenant?.links) ? tenant.links.filter((l) => l && typeof l === "object") : [];
  const modules = Array.isArray(tenant?.modules) ? tenant.modules.filter((m) => m && typeof m === "object") : undefined;
  return {
    id: String(o?.id ?? ""),
    name: String(o?.name ?? ""),
    status: String(o?.status ?? ""),
    status_reason: o?.status_reason ?? null,
    owner_email: o?.owner_email ?? null,
    created_at: o?.created_at ?? null,
    local_organization_id: localId,
    platform_tenant_id: tenant ? tenant.id : null,
    hr: tenant ? hrState(modules, links) : null,
  };
}

/** Every Accounting organisation on the platform (all pages). */
export async function platformAccountingOrganizations(timeoutMs) {
  const organizations = [];
  let truncated = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({ module: MODULE, limit: String(PAGE), offset: String(page * PAGE) });
    const result = await callPlatform("GET", `/organizations?${params}`, null, timeoutMs);
    const rows = Array.isArray(result.organizations) ? result.organizations : [];
    organizations.push(...rows.map(toPlatformOrganization));
    if (rows.length < PAGE) break;
    if (page === MAX_PAGES - 1) truncated = true;
  }
  return { organizations, truncated };
}

/** The platform's organisations, or why they couldn't be read ({ ok: false, code, message }); other errors throw. */
async function platformOrNot(timeoutMs) {
  try {
    return { ok: true, ...(await platformAccountingOrganizations(timeoutMs)) };
  } catch (err) {
    if (!(err instanceof PlatformError)) throw err;
    return { ok: false, code: err.code, message: err.message, organizations: [], truncated: false };
  }
}

const EMPTY_SUMMARY = {
  slug: null, accounting_status: null, admin_name: null, admin_email: null, counts: EMPTY_COUNTS, last_activity_at: null,
  platform_organization_id: null,
};



/** One summary with the platform's organisation for it (by the platform's ID Accounting gave, else the local ID). */
function withPlatform(s, o) {
  return {
    ...s,
    in_accounting: true,
    organization_id: o?.id ?? null,
    status: o?.status || null,
    status_reason: o?.status_reason ?? null,
    platform_tenant_id: o?.platform_tenant_id ?? null,
    hr: o?.hr ?? null,
  };
}

/**
 * Accounting's organisations with the platform's status for each. One Accounting hasn't registered yet has no platform
 * status (the console shows Accounting's own); an organisation on the platform that Accounting's list doesn't have
 * (in_accounting: false) still shows.
 */
export function mergeOrganizations(summaries, organizations) {
  const byId = new Map(organizations.map((o) => [o.id, o]));
  const byLocal = new Map(organizations.filter((o) => o.local_organization_id).map((o) => [o.local_organization_id, o]));
  const seen = new Set();
  const merged = summaries.map((s) => {
    const o = (s.platform_organization_id && byId.get(s.platform_organization_id)) || byLocal.get(s.id) || null;
    if (o) seen.add(o.id);
    return withPlatform(s, o);
  });
  for (const o of organizations) {
    if (seen.has(o.id)) continue;
    merged.push({
      ...EMPTY_SUMMARY,
      counts: { ...EMPTY_COUNTS },
      id: o.local_organization_id ?? "",
      name: o.name,
      created_at: o.created_at,
      in_accounting: false,
      organization_id: o.id,
      status: o.status || null,
      status_reason: o.status_reason,
      platform_tenant_id: o.platform_tenant_id,
      hr: o.hr,
    });
  }
  return merged;
}

/** The status the console shows: the platform's decision, else Accounting's own, else unregistered. */
export const shownStatus = (o) => o.status ?? o.accounting_status ?? "unregistered";

/** How many organisations have each status. */
export function countByStatus(list) {
  const counts = { active: 0, suspended: 0, inactive: 0, unregistered: 0 };
  for (const o of list) {
    const key = shownStatus(o);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** The new organisation's fields, trimmed, or a 400 validation_failed with each field's problem. */
export function newOrganizationInput(body) {
  const errors = [];
  const text = (key, { required, max }) => {
    const v = body?.[key];
    if (v !== undefined && v !== null && typeof v !== "string") {
      errors.push({ path: key, message: "Must be text." });
      return null;
    }
    const t = (v ?? "").trim();
    if (!t) {
      if (required) errors.push({ path: key, message: "Required." });
      return null;
    }
    if (t.length > max) errors.push({ path: key, message: `Keep it to ${max} characters.` });
    return t;
  };
  const name = text("name", { required: true, max: MAX_NAME });
  const slug = text("slug", { required: false, max: MAX_SLUG });
  const adminName = text("adminName", { required: true, max: MAX_NAME });
  const adminEmail = text("adminEmail", { required: true, max: MAX_EMAIL });
  if (adminEmail && !errors.some((e) => e.path === "adminEmail") && !EMAIL_RE.test(adminEmail)) {
    errors.push({ path: "adminEmail", message: "Enter a valid email address." });
  }
  if (errors.length) throw accountingError(400, "validation_failed", "Check the highlighted fields.", errors);
  return { name, ...(slug ? { slug } : {}), adminName, adminEmail: adminEmail.toLowerCase() };
}

/**
 * The organisation's administrator for HR to invite, from Accounting's summary (its first administrator): [{ email,
 * name, role: accounting_admin }] when it has a real address, else nobody (HR's admins can then be invited from the
 * console's Invite admin, or from HR). Never throws.
 */
export async function accountingAdmins(organizationId, timeoutMs) {
  if (!organizationId || !ACCOUNTING_ID_RE.test(organizationId)) return [];
  try {
    const s = await accountingOrganization(organizationId, timeoutMs);
    const email = realEmail(s.admin_email);
    return email ? [{ email, name: (s.admin_name ?? email).slice(0, 200), role: ACCOUNTING_ADMIN_ROLE }] : [];
  } catch (err) {
    console.warn(TAG, "the organisation's admin couldn't be read from Accounting:", err?.code || err?.message || err);
    return [];
  }
}

function send(res, err) {
  if (err instanceof PlatformError) {
    const fieldErrors = Array.isArray(err.fieldErrors) ? err.fieldErrors : [];
    return res.status(err.status).json({
      error: { code: err.code, message: err.message, ...(fieldErrors.length ? { field_errors: fieldErrors } : {}) },
    });
  }
  console.error(TAG, err?.message || err);
  return res.status(500).json({ error: { code: "server_error", message: "Something went wrong. Try again." } });
}

const notAccounting = () =>
  new PlatformError(404, "not_an_accounting_organization", "That platform account isn't a Figbloom Accounting organisation.");

/** The :id of an /hr route: a platform tenant's ID, or 400 invalid_tenant_id. */
function tenantParam(req) {
  const id = String(req.params.id || "");
  if (!UUID_RE.test(id)) throw new PlatformError(400, "invalid_tenant_id", "That is not an Accounting organisation's platform ID.");
  return id;
}

const platformNote = (p) => (p.ok ? { ok: true } : { ok: false, code: p.code, message: p.message });

/** The routes, mounted at /api/platform/accounting. The timeouts are for tests. */
export function createAccountingRouter({
  timeoutMs = ACCOUNTING_TIMEOUT_MS,
  createTimeoutMs = ACCOUNTING_CREATE_TIMEOUT_MS,
  platformTimeoutMs = PLATFORM_TIMEOUT_MS,
} = {}) {
  const router = express.Router();

  // GET /api/platform/accounting/organizations -> { organizations, counts, truncated, platform }. Permission: view.
  // Accounting must answer; the platform may not (platform: { ok: false, code, message }): the organisations then show
  // with Accounting's own status, and nothing can be suspended or reactivated until it is back.
  router.get("/organizations", async (req, res) => {
    try {
      await callerWith(req, "view", "Your console role can't see Accounting organisations.");
      const [summaries, platform] = await Promise.all([accountingOrganizations(timeoutMs), platformOrNot(platformTimeoutMs)]);
      const organizations = mergeOrganizations(summaries, platform.organizations);
      if (platform.ok) await fillHrStates(organizations, platformTimeoutMs);
      res.json({ organizations, counts: countByStatus(organizations), truncated: platform.truncated, platform: platformNote(platform) });
    } catch (err) {
      send(res, err);
    }
  });

  // GET /api/platform/accounting/organizations/:id -> { organization, platform }. :id is Accounting's own ID. Permission: view.
  router.get("/organizations/:id", async (req, res) => {
    try {
      await callerWith(req, "view", "Your console role can't see Accounting organisations.");
      const id = String(req.params.id || "");
      if (!ACCOUNTING_ID_RE.test(id)) throw new PlatformError(400, "invalid_organization_id", "That is not an Accounting organisation's ID.");
      const [summary, platform] = await Promise.all([accountingOrganization(id, timeoutMs), platformOrNot(platformTimeoutMs)]);
      const [organization] = mergeOrganizations(
        [summary],
        platform.organizations.filter((o) => o.id === summary.platform_organization_id || o.local_organization_id === summary.id)
      );
      if (platform.ok) await fillHrStates([organization], platformTimeoutMs);
      res.json({ organization, platform: platformNote(platform) });
    } catch (err) {
      send(res, err);
    }
  });

  // POST /api/platform/accounting/organizations { name, slug?, adminName, adminEmail } -> 201 { organization }.
  // Permission: approve_companies. Accounting provisions it and invites its first admin, with the caller's email as
  // `by` for its audit, then registers it with the platform. 409 slug_taken and 400 validation_failed (with
  // field_errors) pass through from Accounting.
  router.post("/organizations", async (req, res) => {
    try {
      const caller = await callerWith(req, "approve_companies", "Only an owner or admin can create an Accounting organisation.");
      const input = newOrganizationInput(req.body);
      if (!caller.email) throw new PlatformError(400, "no_actor_email", "Your login has no email to record this under.");
      let result;
      try {
        result = await callAccounting("POST", "/organizations", { ...input, by: caller.email }, createTimeoutMs);
      } catch (err) {
        throw linkOff(err);
      }
      const summary = result.organization && typeof result.organization === "object" ? toSummary(result.organization) : null;
      if (!summary?.id) {
        console.error(TAG, "POST /organizations answered without the organisation");
        throw badAnswer();
      }
      console.log(TAG, "organisation created", summary.id);
      res.status(201).json({ organization: withPlatform(summary, null) });
    } catch (err) {
      send(res, err);
    }
  });

  // POST /api/platform/accounting/organizations/:organizationId/status { action: suspend | reactivate, reason }
  //   -> { organization: { organization_id, status, status_reason } }. :organizationId is the platform's ID for the
  // organisation (Accounting's platformOrganizationId). Permission: approve_companies. A reason (1-500 characters) is
  // needed to suspend. The platform records the caller's email as who decided, then tells Accounting.
  router.post("/organizations/:id/status", async (req, res) => {
    try {
      const action = req.body?.action;
      const rule = typeof action === "string" && Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null;
      // who may do anything at all, before saying more about the request
      const caller = await callerWith(
        req,
        rule ? rule.permission : "approve_companies",
        "Only an owner or admin can suspend or reactivate an Accounting organisation."
      );
      if (!rule) throw new PlatformError(400, "invalid_action", "Choose an action: suspend or reactivate.");

      const id = String(req.params.id || "");
      if (!UUID_RE.test(id)) throw new PlatformError(400, "invalid_organization_id", "That is not an Accounting organisation's platform ID.");
      const rawReason = req.body?.reason;
      if (rawReason != null && typeof rawReason !== "string") throw new PlatformError(400, "invalid_reason", "The reason must be text.");
      const reason = (rawReason || "").trim();
      if (rule.reason && !reason) throw new PlatformError(400, "reason_required", `Give a reason to ${action} an organisation.`);
      if (reason.length > MAX_REASON) throw new PlatformError(400, "invalid_reason", `Keep the reason to ${MAX_REASON} characters.`);
      if (!caller.email) throw new PlatformError(400, "no_actor_email", "Your login has no email to record this under.");

      // the organisation's status now, and that it is an Accounting one
      const { organizations } = await platformAccountingOrganizations(platformTimeoutMs);
      const org = organizations.find((o) => o.id === id);
      if (!org) throw new PlatformError(404, "organization_not_found", "No such Accounting organisation on the platform.");
      if (!rule.from.includes(org.status)) {
        throw new PlatformError(
          409,
          "invalid_transition",
          `${/^[aeiou]/i.test(org.status) ? "An" : "A"} ${org.status} organisation can't be ${action === "reactivate" ? "reactivated" : "suspended"}.`
        );
      }

      const result = await callPlatform(
        "POST",
        `/organizations/${encodeURIComponent(id)}/status`,
        { status: rule.to, ...(reason ? { reason } : {}), actor_email: caller.email },
        platformTimeoutMs
      );
      const o = result.organization && typeof result.organization === "object" ? result.organization : {};
      res.json({
        organization: {
          organization_id: id,
          status: typeof o.status === "string" ? o.status : rule.to,
          status_reason: o.status_reason ?? (reason || null),
        },
      });
    } catch (err) {
      send(res, err);
    }
  });

  // GET /api/platform/accounting/hr/:tenantId -> { organization: { platform_tenant_id, hr } }. Permission: view. One
  // organisation's HR state, for the page to follow while it is Enabling (rather than reading the whole list again).
  router.get("/hr/:id", async (req, res) => {
    try {
      await callerWith(req, "view", "Your console role can't see Accounting organisations.");
      const id = tenantParam(req);
      const now = await tenantHr(id, platformTimeoutMs);
      if (!now.parts.links.some((l) => l.module === MODULE && l.local_tenant_id)) throw notAccounting();
      res.json({ organization: { platform_tenant_id: id, hr: now.hr } });
    } catch (err) {
      send(res, err);
    }
  });

  // POST /api/platform/accounting/hr/:tenantId/enable -> { organization: { platform_tenant_id, hr, admins_invited } }.
  // Permission: approve_companies (Owner, Admin). :tenantId is the platform's tenant for the organisation: one of an
  // Accounting organisation's tenants on the platform, linked to Accounting. The organisation must be active on the
  // platform (409 organization_not_active otherwise). Switches the hr module on for it on the platform (recorded as
  // console:<your email>), with the organisation's administrator from Accounting (accountingAdmins(), by the
  // organisation's own ID); HR then sets up and links the company and invites them. admins_invited: how many admins
  // were sent (0: Accounting gave none, or didn't answer; staff then use Invite admin). Already on: nothing is changed
  // (admins_invited 0).
  router.post("/hr/:id/enable", async (req, res) => {
    try {
      const caller = await callerWith(req, "approve_companies", "Only an owner or admin can switch HR & Payroll on for an organisation.");
      const id = tenantParam(req);
      if (!caller.email) throw new PlatformError(400, "no_actor_email", "Your login has no email to record this under.");

      // the Accounting organisation this tenant is, and its platform status
      const { organizations } = await platformAccountingOrganizations(platformTimeoutMs);
      const org = organizations.find((o) => o.platform_tenant_id === id);
      if (!org) throw notAccounting();
      if (org.status !== "active") {
        throw new PlatformError(409, "organization_not_active", `HR & Payroll can only be switched on for an active organisation (this one is ${org.status || "not active"}).`);
      }

      const before = await tenantHr(id, platformTimeoutMs);
      const link = before.parts.links.find((l) => l.module === MODULE && l.local_tenant_id);
      if (!link) throw notAccounting();
      if (before.hr.state === "on") return res.json({ organization: { platform_tenant_id: id, hr: before.hr, admins_invited: 0 } });
      // Accounting's organisation ID: the organisation's own link, which Accounting also uses as its tenant link's local ID
      const organizationId = org.local_organization_id ?? String(link.local_tenant_id);
      if (org.local_organization_id && String(link.local_tenant_id) !== org.local_organization_id) {
        console.warn(TAG, "tenant", id, "is linked to Accounting as", link.local_tenant_id, "but its organisation as", org.local_organization_id);
      }

      // HR invites whoever is listed here (passed on in platform.module.enabled)
      const admins = await accountingAdmins(organizationId, timeoutMs);
      await callPlatform("PUT", `/tenants/${encodeURIComponent(id)}/modules/hr`, { status: "active", admins, actor_email: caller.email }, platformTimeoutMs);
      let hr;
      try {
        hr = (await tenantHr(id, platformTimeoutMs)).hr;
      } catch {
        hr = { state: "enabling", module_status: "active", hr_tenant_id: null };
      }
      // switched on; HR links its company shortly
      if (hr.state === "off" || hr.state === "unknown") hr = { ...hr, state: "enabling" };
      console.log(TAG, "HR switched on for", id, "admins invited", admins.length);
      res.json({ organization: { platform_tenant_id: id, hr, admins_invited: admins.length } });
    } catch (err) {
      send(res, err);
    }
  });

  return router;
}

export default createAccountingRouter();
