// platform_ministry_routes.js: Figbloom Ministry's organisations in the Figbloom console.
//
//   console page --(Supabase session)--> /api/platform/ministry/organizations --+--(shared secret)--> Ministry /api/platform/organizations
//                                                                               +--(client credentials)--> platform API /organizations
//
// The CRM page (platform_crm_routes.js) and the Fleet page (platform_fleet_routes.js) together: Figbloom staff create
// Ministry organisations here (Ministry's POST /api/platform/organizations, with the staff member's email as requestedBy),
// and, as for Fleet, an organisation waits for a decision on the platform: approve or reject a pending one, suspend an
// active one, reactivate a suspended one. Ministry registers each organisation as product "ministry" with its own ID
// (the Ministry tenant ID) as the local ID, and as the local ID of its platform tenant. Decisions are made on the
// platform (POST /organizations/{id}/status); the platform tells Ministry through its decision webhook. Organisations
// people create for themselves in Ministry (self-service) show here the same way, as pending.
//
// The caller is checked as on every console route (callerWith(): a bearer token, then a row in platform_admins), then
// for their console role's permission: any console role sees the list (view); creating and every decision need
// approve_companies (Owner, Admin). Neither Ministry nor the platform checks roles: they trust this backend.
//
// Settings: MINISTRY_PLATFORM_URL (Ministry's address, e.g. https://ministry.figbloom.org, with or without /api) and
// MINISTRY_PLATFORM_SECRET (the same value as Ministry's MIN_PLATFORM_CONSOLE_SECRET). Either unset, or Ministry's
// platform link switched off (its console API answers 404): 503 ministry_not_connected, shown as "not connected yet".
// The secret only ever goes into the x-platform-secret header: it is never logged nor sent back.
//
// Ministry sends counts only (churches, leaders, disciples, baptisms, missionaries, active field phones, records
// awaiting approval): no people's names or records, and toSummary() keeps only the fields below.
//
// HR & Payroll per organisation is not offered here yet: Ministry's summary names no administrator for HR to invite.
//
// Errors are { error: { code, message, field_errors? } }; field_errors ([{ path, message }], path one of name,
// directorName, directorEmail, country) come from Ministry's own validation of a new organisation, or from the checks here.
import express from "express";
import { PLATFORM_TIMEOUT_MS, PlatformError } from "./platform_client.js";
import { MAX_REASON, callPlatform, callerWith } from "./platform_school_groups_routes.js";

export { MAX_REASON } from "./platform_school_groups_routes.js";
export const MINISTRY_TIMEOUT_MS = 8 * 1000;
// creating provisions the organisation: give it longer, and never retry it
export const MINISTRY_CREATE_TIMEOUT_MS = 20 * 1000;
export const MODULE = "ministry";
const PAGE = 200; // the platform's largest page
const MAX_PAGES = 10; // 2,000 organisations: more than the console shows at once
const TAG = "[platform/ministry]";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const COUNTRY_RE = /^[A-Za-z]{2}$/;
export const MAX_NAME = 200;
export const MAX_EMAIL = 254;
const FORM_PATHS = new Set(["name", "directorName", "directorEmail", "country"]);

/**
 * What the console may do to a Ministry organisation: the platform status it becomes, from which, and whether a reason
 * is needed. All are approve_companies (Owner, Admin).
 */
export const ACTIONS = {
  approve: { to: "active", from: ["pending"], permission: "approve_companies", reason: false },
  reject: { to: "rejected", from: ["pending"], permission: "approve_companies", reason: true },
  suspend: { to: "suspended", from: ["active"], permission: "approve_companies", reason: true },
  reactivate: { to: "active", from: ["suspended"], permission: "approve_companies", reason: false },
};
const PAST = { approve: "approved", reject: "rejected", suspend: "suspended", reactivate: "reactivated" };

/** Ministry's address and secret, or 503 ministry_not_connected. */
function ministrySettings() {
  const url = String(process.env.MINISTRY_PLATFORM_URL || "").trim().replace(/\/+$/, "");
  const secret = String(process.env.MINISTRY_PLATFORM_SECRET || "").trim();
  if (!url || !secret) throw new PlatformError(503, "ministry_not_connected", "Figbloom Ministry isn't connected to the console yet.");
  return { base: url.endsWith("/api") ? url : `${url}/api`, secret };
}

const ministryUnavailable = (message = "Figbloom Ministry didn't answer. Try again.") => new PlatformError(502, "ministry_unavailable", message);
const badAnswer = () => ministryUnavailable("Figbloom Ministry sent something the console does not understand.");

/** Ministry's field errors, kept to the form's fields ([{ path | field, message }], under the error or beside it). */
function fieldErrorsOf(payload) {
  const e = payload?.error && typeof payload.error === "object" ? payload.error : {};
  const lists = [payload?.fieldErrors, payload?.field_errors, e.fieldErrors, e.field_errors, e.details];
  const list = lists.find((l) => Array.isArray(l)) ?? [];
  return list
    .map((f) => ({ path: typeof f?.path === "string" ? f.path : typeof f?.field === "string" ? f.field : "", message: typeof f?.message === "string" ? f.message.trim() : "" }))
    .filter((f) => FORM_PATHS.has(f.path) && f.message)
    .map((f) => ({ path: f.path, message: f.message.slice(0, 300) }))
    .slice(0, 20);
}

function ministryError(status, code, message, fieldErrors) {
  const err = new PlatformError(status, code, message);
  if (fieldErrors?.length) err.fieldErrors = fieldErrors;
  return err;
}

/**
 * One call to Ministry's console API (path under /api/platform). Resolves its JSON on 2xx. Its 4xx come back with the
 * same status, Ministry's code in lower case and its message (and field errors), except 401/403: the shared secret was
 * refused (a setting to fix here), so that is a 502. Anything else (unreachable, a timeout, 5xx, not JSON) is a 502.
 */
export async function callMinistry(method, path, body, timeoutMs = MINISTRY_TIMEOUT_MS) {
  const { base, secret } = ministrySettings();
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
    throw ministryUnavailable(timedOut ? "Figbloom Ministry didn't answer in time. Try again." : undefined);
  }

  if (response.ok) {
    if (payload === null || typeof payload !== "object") {
      console.error(TAG, method, path, "answered", response.status, "without JSON");
      throw ministryUnavailable();
    }
    return payload;
  }
  if (response.status === 401 || response.status === 403) {
    console.error(TAG, "Ministry refused the shared secret (check MINISTRY_PLATFORM_SECRET)", response.status);
    throw ministryUnavailable("Figbloom Ministry refused the console's connection. Check its settings.");
  }
  if (response.status >= 400 && response.status < 500) {
    // Ministry's envelope: { error: { code: "VALIDATION_FAILED" | "DUPLICATE_NAME" | "NOT_FOUND", message, details } }
    const e = payload?.error;
    const rawCode = typeof e?.code === "string" ? e.code : typeof payload?.code === "string" ? payload.code : "";
    const lower = rawCode.toLowerCase();
    const code = CODE_RE.test(lower) ? lower : "ministry_error";
    const raw = typeof e?.message === "string" ? e.message : typeof e === "string" ? e : typeof payload?.message === "string" ? payload.message : "";
    throw ministryError(response.status, code, raw.trim() ? raw.trim().slice(0, 500) : "Figbloom Ministry refused the request.", fieldErrorsOf(payload));
  }
  console.error(TAG, method, path, "answered", response.status);
  throw ministryUnavailable();
}

const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
const count = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const pick = (o, ...keys) => {
  for (const k of keys) if (o?.[k] !== undefined && o?.[k] !== null) return o[k];
  return null;
};

/**
 * One of Ministry's organisation summaries, as the console shows it (snake_case or camelCase). Only these fields:
 * whatever else Ministry might send never reaches the browser.
 */
export function toSummary(c) {
  const counts = c?.counts && typeof c.counts === "object" ? c.counts : {};
  return {
    id: String(c?.id ?? ""),
    name: String(c?.name ?? ""),
    ministry_status: str(c?.status),
    created_at: str(pick(c, "created_at", "createdAt")),
    platform_organization_id: str(pick(c, "platform_organization_id", "platformOrganizationId")),
    registration_pending: pick(c, "registration_pending", "registrationPending") === true,
    director_pending: pick(c, "director_pending", "directorPending") === true,
    churches: count(counts.churches),
    leaders: count(counts.leaders),
    disciples: count(counts.disciples),
    baptisms: count(counts.baptisms),
    missionaries: count(counts.missionaries),
    active_field_phones: count(pick(counts, "active_field_phones", "activeFieldPhones")),
    records_awaiting_approval: count(pick(counts, "records_awaiting_approval", "recordsAwaitingApproval")),
    last_sync_at: str(pick(c, "last_sync_at", "lastSyncAt")),
  };
}

/** Ministry's link switched off: its whole console API answers 404, which is "not connected" here. */
const linkOff = (err) =>
  err instanceof PlatformError && err.status === 404
    ? new PlatformError(503, "ministry_not_connected", "Figbloom Ministry isn't connected to the console yet (its platform link is switched off).")
    : err;

/** Ministry's summaries. */
export async function ministryOrganizations(timeoutMs) {
  let result;
  try {
    result = await callMinistry("GET", "/organizations", undefined, timeoutMs);
  } catch (err) {
    throw linkOff(err);
  }
  const rows = Array.isArray(result) ? result : Array.isArray(result.organizations) ? result.organizations : null;
  if (!rows) {
    console.error(TAG, "GET /organizations answered without a list of organisations");
    throw badAnswer();
  }
  return rows.map(toSummary).filter((c) => c.id);
}

function toPlatformOrganization(o) {
  const link = Array.isArray(o?.links) ? o.links.find((l) => l?.module === MODULE) ?? null : null;
  return {
    id: String(o?.id ?? ""),
    name: String(o?.name ?? ""),
    status: String(o?.status ?? ""),
    status_reason: o?.status_reason ?? null,
    owner_email: o?.owner_email ?? null,
    created_at: o?.created_at ?? null,
    local_organization_id: link?.local_organization_id != null ? String(link.local_organization_id) : null,
  };
}

/** Every Ministry organisation on the platform (all pages). */
export async function platformMinistryOrganizations(timeoutMs) {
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

async function platformOrNot(timeoutMs) {
  try {
    return { ok: true, ...(await platformMinistryOrganizations(timeoutMs)) };
  } catch (err) {
    if (!(err instanceof PlatformError)) throw err;
    return { ok: false, code: err.code, message: err.message, organizations: [], truncated: false };
  }
}

const EMPTY_SUMMARY = {
  ministry_status: null, platform_organization_id: null, registration_pending: false, director_pending: false, churches: null,
  leaders: null, disciples: null, baptisms: null, missionaries: null, active_field_phones: null, records_awaiting_approval: null,
  last_sync_at: null,
};

function withPlatform(s, o) {
  return {
    ...s,
    in_ministry: true,
    organization_id: o?.id ?? null,
    status: o?.status || null,
    status_reason: o?.status_reason ?? null,
    owner_email: o?.owner_email ?? null,
  };
}

/**
 * Ministry's organisations with the platform's decision for each (by the platform's ID Ministry gave, else the
 * ministry local ID). One not registered yet has no platform status; one on the platform that Ministry's list doesn't
 * have (in_ministry: false) still shows, so nothing waiting for a decision is hidden.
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
      id: o.local_organization_id ?? "",
      name: o.name,
      created_at: o.created_at,
      in_ministry: false,
      organization_id: o.id,
      status: o.status || null,
      status_reason: o.status_reason,
      owner_email: o.owner_email,
    });
  }
  return merged;
}

/** The status the console shows: the platform's decision, else unregistered (Ministry's own status is shown apart). */
export const shownStatus = (o) => o.status ?? "unregistered";

export function countByStatus(list) {
  const counts = { pending: 0, active: 0, suspended: 0, rejected: 0, unregistered: 0 };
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
  const directorName = text("directorName", { required: true, max: MAX_NAME });
  const directorEmail = text("directorEmail", { required: true, max: MAX_EMAIL });
  const country = text("country", { required: false, max: 2 });
  if (directorEmail && !errors.some((e) => e.path === "directorEmail") && !EMAIL_RE.test(directorEmail)) {
    errors.push({ path: "directorEmail", message: "Enter a valid email address." });
  }
  if (country && !errors.some((e) => e.path === "country") && !COUNTRY_RE.test(country)) {
    errors.push({ path: "country", message: "Use the two-letter country code, e.g. KE." });
  }
  if (errors.length) throw ministryError(400, "validation_failed", "Check the highlighted fields.", errors);
  return { name, directorName, directorEmail: directorEmail.toLowerCase(), ...(country ? { country: country.toUpperCase() } : {}) };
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

const platformNote = (p) => (p.ok ? { ok: true } : { ok: false, code: p.code, message: p.message });

/** The routes, mounted at /api/platform/ministry. The timeouts are for tests. */
export function createMinistryRouter({
  timeoutMs = MINISTRY_TIMEOUT_MS,
  createTimeoutMs = MINISTRY_CREATE_TIMEOUT_MS,
  platformTimeoutMs = PLATFORM_TIMEOUT_MS,
} = {}) {
  const router = express.Router();

  // GET /api/platform/ministry/organizations -> { organizations, counts, truncated, platform }. Permission: view.
  // Ministry must answer; the platform may not (platform: { ok: false, code, message }): the organisations then show
  // without a decision, and nothing can be decided until it is back.
  router.get("/organizations", async (req, res) => {
    try {
      await callerWith(req, "view", "Your console role can't see Ministry organisations.");
      const [summaries, platform] = await Promise.all([ministryOrganizations(timeoutMs), platformOrNot(platformTimeoutMs)]);
      const organizations = mergeOrganizations(summaries, platform.organizations);
      res.json({ organizations, counts: countByStatus(organizations), truncated: platform.truncated, platform: platformNote(platform) });
    } catch (err) {
      send(res, err);
    }
  });

  // POST /api/platform/ministry/organizations { name, directorName, directorEmail, country? } -> 201 { organization }.
  // Permission: approve_companies. Ministry creates it with the caller's email as requestedBy, and its director gets in
  // on first sign-in with that email; Ministry then registers it with the platform, where it waits for approval.
  // 409 duplicate_name and 400/422 validation errors (with field_errors) pass through from Ministry.
  router.post("/organizations", async (req, res) => {
    try {
      const caller = await callerWith(req, "approve_companies", "Only an owner or admin can create a Ministry organisation.");
      const input = newOrganizationInput(req.body);
      if (!caller.email) throw new PlatformError(400, "no_actor_email", "Your login has no email to record this under.");
      let result;
      try {
        result = await callMinistry("POST", "/organizations", { ...input, requestedBy: caller.email }, createTimeoutMs);
      } catch (err) {
        throw linkOff(err);
      }
      const raw = result.organization && typeof result.organization === "object" ? result.organization : result;
      const summary = toSummary(raw);
      if (!summary.id) {
        console.error(TAG, "POST /organizations answered without the organisation");
        throw badAnswer();
      }
      if (result.directorPending === true || result.director_pending === true) summary.director_pending = true;
      console.log(TAG, "organisation created", summary.id);
      res.status(201).json({ organization: withPlatform(summary, null) });
    } catch (err) {
      send(res, err);
    }
  });

  // POST /api/platform/ministry/organizations/:organizationId/status { action: approve | reject | suspend | reactivate, reason }
  //   -> { organization: { organization_id, status, status_reason } }. :organizationId is the platform's ID for the
  // organisation. Permission: approve_companies. A reason (1-500 characters) is needed to reject or suspend. The
  // platform records the caller's email as who decided, then tells Ministry.
  router.post("/organizations/:id/status", async (req, res) => {
    try {
      const action = req.body?.action;
      const rule = typeof action === "string" && Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null;
      const caller = await callerWith(req, "approve_companies", "Only an owner or admin can decide on a Ministry organisation.");
      if (!rule) throw new PlatformError(400, "invalid_action", "Choose an action: approve, reject, suspend or reactivate.");

      const id = String(req.params.id || "");
      if (!UUID_RE.test(id)) throw new PlatformError(400, "invalid_organization_id", "That is not a Ministry organisation's platform ID.");
      const rawReason = req.body?.reason;
      if (rawReason != null && typeof rawReason !== "string") throw new PlatformError(400, "invalid_reason", "The reason must be text.");
      const reason = (rawReason || "").trim();
      if (rule.reason && !reason) throw new PlatformError(400, "reason_required", `Give a reason to ${action} an organisation.`);
      if (reason.length > MAX_REASON) throw new PlatformError(400, "invalid_reason", `Keep the reason to ${MAX_REASON} characters.`);
      if (!caller.email) throw new PlatformError(400, "no_actor_email", "Your login has no email to record this under.");

      const { organizations } = await platformMinistryOrganizations(platformTimeoutMs);
      const org = organizations.find((o) => o.id === id);
      if (!org) throw new PlatformError(404, "organization_not_found", "No such Ministry organisation on the platform.");
      if (!rule.from.includes(org.status)) {
        throw new PlatformError(409, "invalid_transition", `${/^[aeiou]/i.test(org.status) ? "An" : "A"} ${org.status} organisation can't be ${PAST[action]}.`);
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

  return router;
}

export default createMinistryRouter();
