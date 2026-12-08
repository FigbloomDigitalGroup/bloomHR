// platform_helpdesk_routes.js: Figbloom Support in the Figbloom console (console.figbloom.org/support), worked through
// Figbloom Helpdesk's console API (figbloom-helpdesk, README "The console API").
//
//   console page --(Supabase session)--> /api/platform/support/* --(shared secret + staff email)--> Helpdesk /api/console/*
//
// Two checks, both on every call:
//   1. here: the caller is a signed-in platform admin (callerWith(): a bearer token, then a row in platform_admins) whose
//      console role allows the call: any console role reads (view); replying, notes and changing a ticket need
//      suspend_companies (Owner, Admin, Support: a Viewer only reads); SLA settings and who is on support need
//      manage_staff (Owner, Admin).
//   2. Helpdesk: the staff member's own Helpdesk role (Support admin, Support agent, Technical) limits what they see and
//      do; someone not on Figbloom's desk gets 403 NOT_AN_AGENT.
// x-console-staff is always the signed-in caller's own email, from their verified session (never from the browser).
//
// No open proxy: only the routes below, each with its own method; the list's query parameters and every body are
// allow-listed and checked here (anything else is dropped or refused); a ticket number is a positive integer. Helpdesk's
// error codes ({ error: { code, message } }) pass through with their status (400, 403, 404, 409, 503 DESK_NOT_SET_UP);
// a 401 means the shared secret was refused (a setting to fix here, not the caller's session): 502. Nothing a customer
// wrote, no body and never the secret is logged: only the route and a status.
//
// Settings: HELPDESK_API_URL (Helpdesk's console API, e.g. https://erp.figbloom.org/help/api/console) and
// HELPDESK_CONSOLE_SECRET (the same value as Helpdesk's PLATFORM_CONSOLE_SECRET). Either unset: 503
// support_not_set_up, which the console shows as "not set up yet".
//
// The console authenticates with a bearer token in the Authorization header (not a cookie), as every /api/platform route
// does, so a cross-site page can't make these calls with the staff member's session: no CSRF token is needed.
import express from "express";
import { PlatformError } from "./platform_client.js";
import { callerWith } from "./platform_school_groups_routes.js";

export const HELPDESK_TIMEOUT_MS = 10 * 1000;
const TAG = "[platform/support]";

export const STATUSES = ["NEW", "OPEN", "WAITING_ON_CUSTOMER", "RESOLVED", "CLOSED"];
export const PRIORITIES = ["LOW", "NORMAL", "HIGH", "URGENT"];
export const KINDS = ["QUESTION", "PROBLEM", "ACCOUNT_BILLING", "FEEDBACK"];
export const FEEDBACK_STATUSES = ["NEW", "REVIEWED", "PLANNED", "DECLINED"];
export const TEAM_ROLES = ["ADMIN", "AGENT", "TECHNICAL"];
export const SUPPORT_ROLES = ["ADMIN", "AGENT", "TECHNICAL", "VIEWER"];
export const MAX_MESSAGE = 10_000;

// Helpdesk's own limits (console-handlers.ts), so a bad value is refused here before it travels
const TENANT_RE = /^[A-Za-z0-9_:.-]{1,100}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NUMBER_RE = /^[1-9][0-9]{0,9}$/;
const CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const MAX_EMAIL = 200;
const MAX_NAME = 120;
const MAX_Q = 100;

// what each kind of call needs of the console role
const READ = "view";
const WORK = "suspend_companies";
const MANAGE = "manage_staff";

const NOT_SET_UP = "Figbloom Support isn't set up in the console yet.";

/** Helpdesk's console API address and secret, or 503 support_not_set_up. */
function helpdeskSettings() {
  const url = String(process.env.HELPDESK_API_URL || "").trim().replace(/\/+$/, "");
  const secret = String(process.env.HELPDESK_CONSOLE_SECRET || "").trim();
  if (!url || !secret) throw new PlatformError(503, "support_not_set_up", NOT_SET_UP);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  // https only, except a local Helpdesk in development and tests
  const local = parsed && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
  if (!parsed || (parsed.protocol !== "https:" && !(local && parsed.protocol === "http:"))) {
    console.error(TAG, "HELPDESK_API_URL is not an https address");
    throw new PlatformError(503, "support_not_set_up", NOT_SET_UP);
  }
  return { base: url, secret };
}

const unavailable = (message = "Figbloom Support didn't answer. Try again.") => new PlatformError(502, "support_unavailable", message);

/**
 * One call to Helpdesk's console API (path under /api/console, already built from checked parts), as `staffEmail`.
 * Resolves its JSON on 2xx; Helpdesk's 4xx and 503 come back with their status, code and message.
 */
export async function callHelpdesk(method, path, staffEmail, body, timeoutMs = HELPDESK_TIMEOUT_MS) {
  const { base, secret } = helpdeskSettings();
  let response;
  let payload;
  try {
    response = await fetch(`${base}${path}`, {
      method,
      headers: {
        accept: "application/json",
        "x-platform-secret": secret,
        "x-console-staff": staffEmail,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: "error",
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
    // the route without its query (a search can hold a customer's words) and the error's name only
    console.error(TAG, method, path.split("?")[0], timedOut ? "timed out" : `failed (${err?.name || "error"})`);
    throw unavailable(timedOut ? "Figbloom Support didn't answer in time. Try again." : undefined);
  }

  if (response.ok) {
    if (payload === null || typeof payload !== "object") {
      console.error(TAG, method, path.split("?")[0], "answered", response.status, "without JSON");
      throw unavailable();
    }
    return payload;
  }
  if (response.status === 401) {
    console.error(TAG, "Helpdesk refused the shared secret (check HELPDESK_CONSOLE_SECRET)");
    throw unavailable("Figbloom Support refused the console's connection. Check its settings.");
  }
  const e = payload?.error;
  const rawCode = typeof e?.code === "string" ? e.code : "";
  const code = CODE_RE.test(rawCode) ? rawCode : null;
  if ((response.status >= 400 && response.status < 500) || (response.status === 503 && code)) {
    const message = typeof e?.message === "string" && e.message.trim() ? e.message.trim().slice(0, 500) : "Figbloom Support refused the request.";
    throw new PlatformError(response.status, code || "SUPPORT_ERROR", message);
  }
  console.error(TAG, method, path.split("?")[0], "answered", response.status);
  throw unavailable();
}

const invalid = (message) => new PlatformError(400, "VALIDATION_FAILED", message);

/** A ticket number from the path: a positive integer, or 400. */
export function ticketNumber(raw) {
  const s = String(raw ?? "");
  if (!NUMBER_RE.test(s)) throw invalid("That is not a ticket number.");
  return Number(s);
}

const oneOf = (list, value, what) => {
  if (typeof value !== "string" || !list.includes(value)) throw invalid(`Choose a ${what}: ${list.join(", ")}.`);
  return value;
};
const email = (value, what = "email") => {
  if (typeof value !== "string" || value.trim().length > MAX_EMAIL || !EMAIL_RE.test(value.trim())) throw invalid(`Enter a valid ${what}.`);
  return value.trim().toLowerCase();
};
const tenant = (value) => {
  if (typeof value !== "string" || !TENANT_RE.test(value)) throw invalid("That is not a company's platform ID.");
  return value;
};

/** The list's query, allow-listed: anything else is dropped; a bad value is refused. */
export function listQuery(raw) {
  const q = raw && typeof raw === "object" ? raw : {};
  const out = new URLSearchParams();
  const one = (k) => (Array.isArray(q[k]) ? q[k][0] : q[k]);
  const put = (k, check) => {
    const v = one(k);
    if (v === undefined || v === "") return;
    out.set(k, check(v));
  };
  put("status", (v) => oneOf([...STATUSES, "ACTIVE"], v, "status"));
  put("priority", (v) => oneOf(PRIORITIES, v, "priority"));
  put("assignee", (v) => (v === "me" || v === "none" ? v : email(v, "assignee")));
  put("overdue", (v) => oneOf(["1", "0"], v, "overdue filter"));
  put("q", (v) => {
    if (typeof v !== "string" || v.length > MAX_Q) throw invalid(`Keep the search to ${MAX_Q} characters.`);
    return v;
  });
  put("tenantId", tenant);
  put("kind", (v) => oneOf(KINDS, v, "kind"));
  put("feedbackStatus", (v) => oneOf(FEEDBACK_STATUSES, v, "feedback status"));
  const s = out.toString();
  return s ? `?${s}` : "";
}

const bodyOf = (raw) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("Send a JSON object.");
  return raw;
};

/** A ticket change: status, priority, assigneeEmail (null unassigns), feedbackStatus; at least one. */
export function changeBody(raw) {
  const b = bodyOf(raw);
  const out = {};
  if (b.status !== undefined) out.status = oneOf(STATUSES, b.status, "status");
  if (b.priority !== undefined) out.priority = oneOf(PRIORITIES, b.priority, "priority");
  if (b.assigneeEmail !== undefined) out.assigneeEmail = b.assigneeEmail === null ? null : email(b.assigneeEmail, "assignee");
  if (b.feedbackStatus !== undefined) out.feedbackStatus = oneOf(FEEDBACK_STATUSES, b.feedbackStatus, "feedback status");
  if (!Object.keys(out).length) throw invalid("Nothing to change.");
  return out;
}

/** A reply (emailed to the customer) or an internal note. */
export function messageBody(raw) {
  const b = bodyOf(raw);
  const kind = oneOf(["REPLY", "NOTE"], b.kind, "message kind");
  if (typeof b.body !== "string" || !b.body.trim()) throw invalid("Write something first.");
  if (b.body.length > MAX_MESSAGE) throw invalid(`Keep it to ${MAX_MESSAGE.toLocaleString("en-KE")} characters.`);
  return { kind, body: b.body };
}

/** One priority's SLA times (support-hours minutes), or restoring the standard ones. */
export function slaBody(raw) {
  const b = bodyOf(raw);
  if (b.restoreStandard === true) return { restoreStandard: true };
  const minutes = (v, what) => {
    if (!Number.isInteger(v) || v < 5 || v > 60 * 24 * 90) throw invalid(`Give the ${what} in whole minutes (5 or more).`);
    return v;
  };
  const priority = oneOf(PRIORITIES, b.priority, "priority");
  const firstResponseMinutes = minutes(b.firstResponseMinutes, "first reply time");
  const resolutionMinutes = minutes(b.resolutionMinutes, "resolution time");
  if (resolutionMinutes < firstResponseMinutes) throw invalid("The resolution time can't be shorter than the first reply time.");
  return { priority, firstResponseMinutes, resolutionMinutes };
}

/** Someone on support with a role, or taken off (role null). */
export function teamBody(raw) {
  const b = bodyOf(raw);
  const out = { email: email(b.email) };
  if (b.name !== undefined && b.name !== null && b.name !== "") {
    if (typeof b.name !== "string" || !b.name.trim() || b.name.trim().length > MAX_NAME) throw invalid(`Keep the name to ${MAX_NAME} characters.`);
    out.name = b.name.trim();
  }
  out.role = b.role === null ? null : oneOf(TEAM_ROLES, b.role, "role");
  return out;
}

function send(res, err) {
  if (err instanceof PlatformError) return res.status(err.status).json({ error: { code: err.code, message: err.message } });
  console.error(TAG, err?.name || "error");
  return res.status(500).json({ error: { code: "server_error", message: "Something went wrong. Try again." } });
}

/** The caller, allowed `permission`, with the email Helpdesk acts as: their own, from their session. */
async function staff(req, permission, refusal) {
  const caller = await callerWith(req, permission, refusal);
  const own = typeof caller.email === "string" ? caller.email.trim().toLowerCase() : "";
  if (!own || !EMAIL_RE.test(own)) throw new PlatformError(403, "no_staff_email", "Your login has no email for Figbloom Support.");
  return own;
}

const READ_REFUSED = "Your console role can't see Figbloom Support.";
const WORK_REFUSED = "Your console role can only read Figbloom Support.";
const MANAGE_REFUSED = "Only a console owner or admin can change Figbloom Support's settings.";

/** The routes, mounted at /api/platform/support. timeoutMs is for tests. */
export function createHelpdeskRouter({ timeoutMs = HELPDESK_TIMEOUT_MS } = {}) {
  const router = express.Router();
  const route = (handler) => async (req, res) => {
    try {
      res.set("cache-control", "no-store");
      res.json(await handler(req));
    } catch (err) {
      send(res, err);
    }
  };

  // GET /me -> { role }: this staff member's Figbloom Support role, from Helpdesk's badge (ADMIN, AGENT, TECHNICAL,
  // VIEWER; null from an older Helpdesk that doesn't say). It only chooses which views the console shows: Helpdesk
  // still enforces the role on every call. Someone not on support gets Helpdesk's 403 NOT_AN_AGENT.
  router.get("/me", route(async (req) => {
    const badge = await callHelpdesk("GET", "/badge", await staff(req, READ, READ_REFUSED), undefined, timeoutMs);
    return { role: SUPPORT_ROLES.includes(badge.role) ? badge.role : null };
  }));

  router.get("/badge", route(async (req) => callHelpdesk("GET", "/badge", await staff(req, READ, READ_REFUSED), undefined, timeoutMs)));

  router.get("/summary", route(async (req) => {
    const who = await staff(req, READ, READ_REFUSED);
    const raw = Array.isArray(req.query.tenantId) ? req.query.tenantId[0] : req.query.tenantId;
    const qs = raw ? `?tenantId=${encodeURIComponent(tenant(raw))}` : "";
    return callHelpdesk("GET", `/summary${qs}`, who, undefined, timeoutMs);
  }));

  router.get("/tickets", route(async (req) => {
    const who = await staff(req, READ, READ_REFUSED);
    return callHelpdesk("GET", `/tickets${listQuery(req.query)}`, who, undefined, timeoutMs);
  }));

  router.get("/tickets/:number", route(async (req) => {
    const who = await staff(req, READ, READ_REFUSED);
    return callHelpdesk("GET", `/tickets/${ticketNumber(req.params.number)}`, who, undefined, timeoutMs);
  }));

  router.patch("/tickets/:number", route(async (req) => {
    const who = await staff(req, WORK, WORK_REFUSED);
    const number = ticketNumber(req.params.number);
    return callHelpdesk("PATCH", `/tickets/${number}`, who, changeBody(req.body), timeoutMs);
  }));

  router.post("/tickets/:number/messages", route(async (req) => {
    const who = await staff(req, WORK, WORK_REFUSED);
    const number = ticketNumber(req.params.number);
    return callHelpdesk("POST", `/tickets/${number}/messages`, who, messageBody(req.body), timeoutMs);
  }));

  router.get("/sla", route(async (req) => callHelpdesk("GET", "/sla", await staff(req, READ, READ_REFUSED), undefined, timeoutMs)));
  router.put("/sla", route(async (req) => {
    const who = await staff(req, MANAGE, MANAGE_REFUSED);
    return callHelpdesk("PUT", "/sla", who, slaBody(req.body), timeoutMs);
  }));

  router.get("/team", route(async (req) => callHelpdesk("GET", "/team", await staff(req, READ, READ_REFUSED), undefined, timeoutMs)));
  router.put("/team", route(async (req) => {
    const who = await staff(req, MANAGE, MANAGE_REFUSED);
    return callHelpdesk("PUT", "/team", who, teamBody(req.body), timeoutMs);
  }));

  // anything else under /support: not a Helpdesk call this console makes
  router.use((_req, res) => res.status(404).json({ error: { code: "not_found", message: "Not found" } }));

  return router;
}

export default createHelpdeskRouter();
