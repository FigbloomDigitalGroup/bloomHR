// bloom_loan_routes.js: Bloom Loan, the lending system that decides and pays out the staff loans of companies whose
// loan settings say "Loan decisions: Bloom Loan" (docs/BLOOM_LOAN_API.md; migration 20261218200000_bloom_loan.sql).
//
//   Bloom Loan --(Bearer API key)--> /api/loans/v1/...          read a loan or a person's loans, decide, record payout
//   pg_cron    --(x-cron-secret)--> /api/loans/bloom/outbox/flush   HR's events (bloom_loan_outbox) --> Bloom Loan's webhook
//
// Inbound (createBloomLoanApiRouter): "Authorization: Bearer blk_<prefix>_<secret>", a key an administrator made in the
// company's loan settings; only its SHA-256 is stored, compared here in constant time. The key's company is the only
// company it reaches; its scopes (loans:read, loans:decide) say what it may do. Writes need an idempotency key (the
// Idempotency-Key header or the body's idempotency_key): once a write is applied, the same key with the same request
// answers what it answered then; with a different request, 409. A refused write is not kept against its key (nothing
// changed), so it may be sent again with it. Every call is logged (bloom_loan_api_calls).
//   GET  /staff/:employee/loans   loans:read    the person's loans, balances and whether a repeat or top-up is open
//   GET  /:loan                   loans:read    the loan as HR has it (with a signed form link valid for an hour)
//   POST /:loan/decision          loans:decide  approved (Bloom Loan's amount, rate, months, or its own schedule) or
//                                               rejected (with a reason); may carry the payout too
//   POST /:loan/disbursement      loans:decide  paid out: payroll deducts from the first repayment month
//
// Outbound (flushOutbox): each event is POSTed to the webhook as JSON {id, type, occurred_at, company_id, data}, signed
// "X-Bloom-Signature: sha256=<hex HMAC-SHA256 of '<X-Bloom-Timestamp>.<raw body>'>", with X-Bloom-Event-Id and
// Idempotency-Key (both the event id). Any 2xx (or a 409: already have it) is delivered; 408, 425, 429, 5xx and network
// errors are retried with backoff (finish_bloom_loan_event()); any other 4xx fails the event for good (HR sees it in
// loan settings and may send it again).
//
// Settings (server only; never in the repository):
//   BLOOM_LOAN_ENABLED            "true" to take Bloom Loan's calls and send HR's events; otherwise both answer 503
//   BLOOM_LOAN_WEBHOOK_URL        where HR's events go (https)
//   BLOOM_LOAN_WEBHOOK_SECRET     the secret they are signed with
//   BLOOM_LOAN_COMPANY_WEBHOOKS   optional JSON {"<company id>": {"url": "...", "secret": "..."}}: a company's own
//                                 webhook and secret, instead of the two above
//   PLATFORM_OUTBOX_CRON_SECRET   what pg_cron sends in x-cron-secret (Vault platform_outbox_cron_secret, as the
//                                 platform outbox's)
import express from "express";
import crypto from "node:crypto";
import { admin } from "./admin_routes.js";

const TAG = "[bloom-loan]";
const OUTBOX_BATCH = 20;
const SEND_TIMEOUT_MS = 10 * 1000;
const FORM_LINK_SECONDS = 60 * 60;
const FORMS_BUCKET = "loan-forms";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_RE = /^blk_([0-9a-f]{12})_([0-9a-f]{64})$/;
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const IDEMPOTENCY_RE = /^[\x21-\x7e]{8,200}$/;
export const SCOPES = ["loans:read", "loans:decide"];
export const EVENT_TYPES = [
  "loan.requested", "loan.form_accepted", "loan.cancelled", "loan.repayment_recorded", "loan.repayment_reversed", "loan.settled",
];

const on = (value) => /^(1|true|yes|on)$/i.test(String(value || "").trim());
export const bloomLoanEnabled = (env = process.env) => on(env.BLOOM_LOAN_ENABLED);

// ---- signatures and secrets

/** "sha256=<hex>" over "<timestamp>.<raw body>" (as the platform's webhooks; docs/BLOOM_LOAN_API.md has the check). */
export function signBody(secret, timestamp, rawBody) {
  return `sha256=${crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex")}`;
}

/** The same secret, in constant time (hashed first, so the lengths always match). */
function sameSecret(given, expected) {
  if (!expected || typeof given !== "string" || !given) return false;
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

const sha256Hex = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");

/** JSON with object keys sorted, so the same request always hashes the same. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Where a company's events go: its own webhook (BLOOM_LOAN_COMPANY_WEBHOOKS), else the global one; null: nowhere yet. */
export function webhookFor(companyId, env = process.env) {
  let own = null;
  if (env.BLOOM_LOAN_COMPANY_WEBHOOKS) {
    try {
      own = JSON.parse(env.BLOOM_LOAN_COMPANY_WEBHOOKS)?.[companyId] ?? null;
    } catch {
      console.error(TAG, "BLOOM_LOAN_COMPANY_WEBHOOKS is not valid JSON");
    }
  }
  const url = String(own?.url || env.BLOOM_LOAN_WEBHOOK_URL || "").trim();
  const secret = String(own?.secret || env.BLOOM_LOAN_WEBHOOK_SECRET || "").trim();
  const local = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(url);
  if (!url || !secret || (!/^https:\/\//i.test(url) && !local)) return null;
  return { url, secret };
}

// ---- errors

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
const invalid = (message, field) => new ApiError(422, "invalid_request", message, field ? { field } : undefined);

/** A database refusal as the API's answer (the database's messages are written for people, so they are passed on). */
export function apiErrorFromDb(error) {
  const message = String(error?.message || "The request could not be applied");
  switch (error?.code) {
    case "P0002": return new ApiError(404, "not_found", message);
    case "22023": case "22P02": case "22007": case "22008": case "22003": return new ApiError(422, "invalid_request", message);
    case "23514": return new ApiError(422, "hr_rule", message);
    case "55000": return new ApiError(409, "conflict", message);
    case "42501": return new ApiError(403, "forbidden", message);
    default: return null;
  }
}

// ---- what Bloom Loan sends

const DECISION_FIELDS = new Set([
  "decision", "reason", "approved_amount", "rate", "months", "interest_method", "start_period", "schedule",
  "disbursed_at", "disbursement_ref", "bloom_loan_id", "idempotency_key",
]);
const DISBURSEMENT_FIELDS = new Set(["disbursed_at", "disbursement_ref", "bloom_loan_id", "idempotency_key"]);

const isNumber = (v) => typeof v === "number" && Number.isFinite(v);
const text = (v, field, max, required = false) => {
  if (v == null || v === "") {
    if (required) throw invalid(`${field} is required`, field);
    return undefined;
  }
  if (typeof v !== "string" || !v.trim()) throw invalid(`${field} must be text`, field);
  if (v.length > max) throw invalid(`${field} is at most ${max} characters`, field);
  return v.trim();
};
const time = (v, field) => {
  if (v == null || v === "") return undefined;
  if (typeof v !== "string" || !ISO_TIME_RE.test(v) || Number.isNaN(Date.parse(v))) {
    throw invalid(`${field} must be an ISO 8601 time with a zone, e.g. 2026-12-18T09:30:00Z`, field);
  }
  return v;
};
function onlyFields(body, allowed) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("The body must be a JSON object");
  const unknown = Object.keys(body).filter((k) => !allowed.has(k));
  if (unknown.length) throw invalid(`Unknown field: ${unknown[0]}`, unknown[0]);
}

/** The decision, checked field by field (the database checks again). */
export function checkDecision(body) {
  onlyFields(body, DECISION_FIELDS);
  const out = { decision: body.decision };
  if (body.decision !== "approved" && body.decision !== "rejected") throw invalid("decision must be approved or rejected", "decision");
  const reason = text(body.reason, "reason", 1000, body.decision === "rejected");
  if (reason) out.reason = reason;
  const ref = text(body.bloom_loan_id, "bloom_loan_id", 200);
  if (ref) out.bloom_loan_id = ref;
  if (body.decision === "rejected") {
    for (const f of ["approved_amount", "rate", "months", "schedule", "disbursed_at", "disbursement_ref", "interest_method", "start_period"]) {
      if (body[f] != null) throw invalid(`${f} is only for an approval`, f);
    }
    return out;
  }
  if (!isNumber(body.approved_amount) || body.approved_amount <= 0 || body.approved_amount > 100_000_000) {
    throw invalid("approved_amount must be a number above 0", "approved_amount");
  }
  if (Math.round(body.approved_amount * 100) !== body.approved_amount * 100) throw invalid("approved_amount has at most 2 decimals", "approved_amount");
  if (!isNumber(body.rate) || body.rate < 0 || body.rate > 100) throw invalid("rate must be the annual rate in percent, 0 to 100", "rate");
  if (!Number.isInteger(body.months) || body.months < 1 || body.months > 120) throw invalid("months must be a whole number, 1 to 120", "months");
  Object.assign(out, { approved_amount: body.approved_amount, rate: body.rate, months: body.months });
  if (body.interest_method != null) {
    if (!["reducing_balance", "flat", "upfront"].includes(body.interest_method)) {
      throw invalid("interest_method must be reducing_balance, flat or upfront", "interest_method");
    }
    out.interest_method = body.interest_method;
  }
  if (body.start_period != null) {
    if (typeof body.start_period !== "string" || !PERIOD_RE.test(body.start_period)) throw invalid("start_period must be YYYY-MM", "start_period");
    out.start_period = body.start_period;
  }
  if (body.schedule != null) {
    if (!Array.isArray(body.schedule) || body.schedule.length !== body.months) {
      throw invalid("schedule must have one instalment for each month", "schedule");
    }
    out.schedule = body.schedule.map((i, n) => {
      const field = `schedule[${n}]`;
      if (!i || typeof i !== "object" || Array.isArray(i)) throw invalid(`${field} must be an object`, field);
      const extra = Object.keys(i).find((k) => !["period", "payment", "principal", "interest"].includes(k));
      if (extra) throw invalid(`Unknown field: ${field}.${extra}`, `${field}.${extra}`);
      if (typeof i.period !== "string" || !PERIOD_RE.test(i.period)) throw invalid(`${field}.period must be YYYY-MM`, `${field}.period`);
      for (const k of ["payment", "principal", "interest"]) {
        if (!isNumber(i[k]) || i[k] < 0) throw invalid(`${field}.${k} must be a number, 0 or more`, `${field}.${k}`);
      }
      return { period: i.period, payment: i.payment, principal: i.principal, interest: i.interest };
    });
  }
  const at = time(body.disbursed_at, "disbursed_at");
  if (at) out.disbursed_at = at;
  const paid = text(body.disbursement_ref, "disbursement_ref", 200);
  if (paid) out.disbursement_ref = paid;
  if (at && !paid) throw invalid("disbursement_ref is required with disbursed_at", "disbursement_ref");
  return out;
}

/** The payout, checked. */
export function checkDisbursement(body) {
  onlyFields(body, DISBURSEMENT_FIELDS);
  const out = { disbursement_ref: text(body.disbursement_ref, "disbursement_ref", 200, true) };
  const at = time(body.disbursed_at, "disbursed_at");
  if (at) out.disbursed_at = at;
  const ref = text(body.bloom_loan_id, "bloom_loan_id", 200);
  if (ref) out.bloom_loan_id = ref;
  return out;
}

// ---- the database

export function supabaseStore(db = admin) {
  const client = () => {
    if (!db) throw new Error("Admin API is not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)");
    return db;
  };
  const rpc = async (fn, args) => {
    const { data, error } = await client().rpc(fn, args);
    if (error) {
      const mapped = apiErrorFromDb(error);
      if (mapped) throw mapped;
      throw new Error(`${fn}: ${error.message}`);
    }
    return data;
  };
  const first = (data) => (Array.isArray(data) ? data[0] ?? null : data ?? null);
  return {
    findKey: async (prefix) => first(await rpc("bloom_loan_api_key_find", { p_prefix: prefix })),
    findCall: async (tenantId, key) => first(await rpc("bloom_loan_call_find", { p_tenant: tenantId, p_idempotency_key: key })),
    logCall: async (c) =>
      rpc("bloom_loan_call_log", {
        p_tenant: c.tenantId, p_key: c.keyId, p_method: c.method, p_route: c.route, p_loan: c.loanId ?? null,
        p_idempotency_key: c.idempotencyKey ?? null, p_request_hash: c.requestHash ?? null, p_status: c.status,
        p_error: c.errorCode ?? null, p_response: c.response ?? null,
      }),
    getLoan: async (tenantId, loanId) => rpc("bloom_loan_get", { p_tenant: tenantId, p_loan: loanId }),
    staffLoans: async (tenantId, employee) => rpc("bloom_loan_staff_loans", { p_tenant: tenantId, p_employee: employee }),
    decide: async (tenantId, loanId, body) => rpc("bloom_loan_decide", { p_tenant: tenantId, p_loan: loanId, p: body }),
    disbursed: async (tenantId, loanId, body) => rpc("bloom_loan_disbursed", { p_tenant: tenantId, p_loan: loanId, p: body }),
    formPath: async (loanId) => {
      const { data, error } = await client().from("employee_loan_forms").select("file_path").eq("loan_id", loanId).maybeSingle();
      if (error) throw new Error(`employee_loan_forms: ${error.message}`);
      return data?.file_path ?? null;
    },
    signedFormUrl: async (path, seconds = FORM_LINK_SECONDS) => {
      const { data, error } = await client().storage.from(FORMS_BUCKET).createSignedUrl(path, seconds);
      if (error) throw new Error(`loan-forms: ${error.message}`);
      return data?.signedUrl ?? null;
    },
    claimEvents: async (limit) => (await rpc("claim_bloom_loan_events", { p_limit: limit })) ?? [],
    finishEvent: async (id, ok, error = null, retry = true, statusCode = null) =>
      rpc("finish_bloom_loan_event", { p_id: id, p_ok: ok, p_error: error, p_retry: retry, p_status_code: statusCode }),
  };
}

/** A link to the signed form (an uploaded copy) valid for an hour, or null: none uploaded, or it can't be made now. */
async function formLink(store, path, loanId) {
  if (!path) return null;
  try {
    return await store.signedFormUrl(path, FORM_LINK_SECONDS);
  } catch (err) {
    console.error(TAG, "form link", loanId, err?.message || err);
    return null;
  }
}

// ---- inbound

const reply = (res, status, body) => res.status(status).json(body);
const refuse = (res, err) =>
  reply(res, err.status, { error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });

/** Finds the API key in Authorization and checks it: { keyId, tenantId, scopes } or an ApiError. */
export async function authenticateKey(header, store) {
  const m = /^Bearer\s+(\S+)$/i.exec(String(header || "").trim());
  const parts = m ? KEY_RE.exec(m[1]) : null;
  if (!parts) throw new ApiError(401, "unauthorized", "Send the company's Bloom Loan API key as Authorization: Bearer blk_...");
  const key = await store.findKey(parts[1]);
  const given = Buffer.from(sha256Hex(m[1]));
  // compared even when there is no such key, so a wrong prefix takes as long as a wrong secret
  const stored = Buffer.from(key?.key_hash && /^[0-9a-f]{64}$/.test(key.key_hash) ? key.key_hash : "0".repeat(64));
  const match = crypto.timingSafeEqual(given, stored);
  if (!key || !match || key.revoked) throw new ApiError(401, "unauthorized", "The API key is not valid, or it was revoked");
  return { keyId: key.id, tenantId: key.tenant_id, scopes: Array.isArray(key.scopes) ? key.scopes : [] };
}

/**
 * The router for /api/loans/v1 (mounted before the app's CORS and JSON parser: servers call it, not browsers).
 * store is for tests.
 */
export function createBloomLoanApiRouter({ store = supabaseStore() } = {}) {
  const router = express.Router();
  router.use(express.json({ limit: "256kb", strict: true, type: () => true }));
  // a body that is not JSON
  router.use((err, _req, res, next) => {
    if (err?.type === "entity.parse.failed" || err instanceof SyntaxError) return refuse(res, invalid("The body is not valid JSON"));
    if (err?.type === "entity.too.large") return refuse(res, new ApiError(413, "too_large", "The body is too large"));
    return next(err);
  });

  router.use(async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!bloomLoanEnabled()) return refuse(res, new ApiError(503, "not_enabled", "Bloom Loan isn't switched on in Figbloom HR yet"));
    try {
      req.bloom = await authenticateKey(req.get("authorization"), store);
      return next();
    } catch (err) {
      if (err instanceof ApiError) return refuse(res, err);
      console.error(TAG, "auth", err?.message || err);
      return refuse(res, new ApiError(500, "server_error", "The key could not be checked. Try again."));
    }
  });

  /**
   * Runs one call: the scope, the loan id, the idempotency key for a write (replaying the answer it got before), then
   * the work; logs it. work() resolves the body of a 200.
   */
  const handle = (scope, route, { write = false } = {}, work) => async (req, res) => {
    const { keyId, tenantId, scopes } = req.bloom;
    const loanId = req.params.loan ?? null;
    let idempotencyKey = null;
    let requestHash = null;
    // only a write that was applied keeps its answer against its key: a refused one changed nothing, and may be sent
    // again with the same key once what refused it has changed (the form accepted, say)
    const log = (status, errorCode, response) => {
      const keep = status === 200 && errorCode !== "replayed";
      return store.logCall({ tenantId, keyId, method: req.method, route, loanId: loanId && UUID_RE.test(loanId) ? loanId : null,
                             idempotencyKey: keep ? idempotencyKey : null, requestHash, status, errorCode,
                             response: keep ? response : null })
        .catch((err) => console.error(TAG, "log", route, err?.message || err));
    };
    try {
      if (!scopes.includes(scope)) throw new ApiError(403, "insufficient_scope", `This key may not do that: it needs ${scope}`);
      if (loanId !== null && !UUID_RE.test(loanId)) throw new ApiError(404, "not_found", "No such loan in this company");
      if (write) {
        const header = req.get("idempotency-key");
        const inBody = req.body && typeof req.body === "object" ? req.body.idempotency_key : undefined;
        if (header && inBody && header !== inBody) throw invalid("Idempotency-Key and idempotency_key differ", "idempotency_key");
        idempotencyKey = header || inBody;
        if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_RE.test(idempotencyKey)) {
          idempotencyKey = null;
          throw invalid("An idempotency key (Idempotency-Key header or idempotency_key, 8 to 200 characters) is required", "idempotency_key");
        }
        const { idempotency_key: _ignored, ...rest } = req.body ?? {};
        requestHash = sha256Hex(`${req.method} ${route} ${loanId} ${canonicalJson(rest)}`);
        const before = await store.findCall(tenantId, idempotencyKey);
        if (before) {
          if (before.request_hash !== requestHash) {
            throw new ApiError(409, "idempotency_conflict", "This idempotency key was used for a different request");
          }
          res.set("Idempotent-Replayed", "true");
          await log(before.status_code, "replayed", null);
          return reply(res, before.status_code, before.response ?? {});
        }
      }
      const body = await work(req, tenantId);
      await log(200, null, write ? body : null);
      return reply(res, 200, body);
    } catch (err) {
      const e = err instanceof ApiError ? err : apiErrorFromDb(err);
      if (e) {
        console.warn(TAG, req.method, route, loanId ?? "-", e.status, e.code);
        const body = { error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } };
        await log(e.status, e.code, null);
        return reply(res, e.status, body);
      }
      console.error(TAG, req.method, route, loanId ?? "-", err?.message || err);
      await log(500, "server_error", null);
      return refuse(res, new ApiError(500, "server_error", "Something went wrong in Figbloom HR. Try again with the same idempotency key."));
    }
  };

  // with the signed form as a link instead of its storage path
  const withFormLink = async (loan, loanId) => {
    const { signed_form_path: path, ...rest } = loan ?? {};
    return { ...rest, signed_form_url: await formLink(store, path, loanId), signed_form_url_expires_in: path ? FORM_LINK_SECONDS : null };
  };

  router.get("/staff/:employee/loans", handle("loans:read", "GET /staff/:employee/loans", {}, async (req, tenantId) => {
    const employee = String(req.params.employee || "");
    if (!employee || employee.length > 100) throw new ApiError(404, "not_found", "No such employee in this company");
    return store.staffLoans(tenantId, employee);
  }));

  router.get("/:loan", handle("loans:read", "GET /:loan", {}, async (req, tenantId) =>
    withFormLink(await store.getLoan(tenantId, req.params.loan), req.params.loan)));

  router.post("/:loan/decision", handle("loans:decide", "POST /:loan/decision", { write: true }, async (req, tenantId) => {
    const decision = checkDecision(req.body);
    return withFormLink(await store.decide(tenantId, req.params.loan, decision), req.params.loan);
  }));

  router.post("/:loan/disbursement", handle("loans:decide", "POST /:loan/disbursement", { write: true }, async (req, tenantId) => {
    const paid = checkDisbursement(req.body);
    return withFormLink(await store.disbursed(tenantId, req.params.loan, paid), req.params.loan);
  }));

  router.use((_req, res) => refuse(res, new ApiError(404, "not_found", "No such endpoint")));
  return router;
}

// ---- outbound

/** Whether a webhook answer is worth trying again: "not yet" kinds, server errors and no answer at all. */
export const retryableStatus = (status) => !status || status >= 500 || [408, 425, 429].includes(status);

/** The body sent for one outbox event (the signed form's storage path becomes a link valid for an hour). */
export async function eventBody(e, store) {
  const data = { ...(e.data ?? {}) };
  if (e.event_type === "loan.requested" || e.event_type === "loan.form_accepted") {
    const path = data.file_path ?? (e.loan_id ? await store.formPath(e.loan_id) : null);
    delete data.file_path;
    data.signed_form_url = await formLink(store, path, e.loan_id);
    data.signed_form_url_expires_in = data.signed_form_url ? FORM_LINK_SECONDS : null;
  }
  return {
    id: e.id,
    type: e.event_type,
    occurred_at: new Date(e.occurred_at).toISOString(),
    company_id: e.tenant_id,
    attempt: e.attempts,
    data,
  };
}

/** Sends what waits in the outbox. Resolves { sent, retrying, failed }. */
export async function flushOutbox({ store, fetchFn = fetch, env = process.env, now = () => Date.now(), limit = OUTBOX_BATCH, timeoutMs = SEND_TIMEOUT_MS }) {
  const counts = { sent: 0, retrying: 0, failed: 0 };
  const events = await store.claimEvents(limit);
  for (const e of events) {
    let status = null;
    let message;
    try {
      const hook = webhookFor(e.tenant_id, env);
      if (!hook) throw new Error("No Bloom Loan webhook is set for this company (BLOOM_LOAN_WEBHOOK_URL / _SECRET)");
      const raw = JSON.stringify(await eventBody(e, store));
      const timestamp = String(Math.floor(now() / 1000));
      const res = await fetchFn(hook.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "Figbloom-HR-BloomLoan/1",
          "X-Bloom-Event-Id": e.id,
          "X-Bloom-Event-Type": e.event_type,
          "X-Bloom-Timestamp": timestamp,
          "X-Bloom-Signature": signBody(hook.secret, timestamp, raw),
          "Idempotency-Key": e.id,
        },
        body: raw,
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = res.status;
      if ((status >= 200 && status < 300) || status === 409) {
        await store.finishEvent(e.id, true, null, true, status);
        counts.sent += 1;
        continue;
      }
      message = `HTTP ${status}: ${(await res.text().catch(() => "")).slice(0, 300)}`;
    } catch (err) {
      message = String(err?.message || err);
    }
    const again = retryableStatus(status);
    console.error(TAG, "send", e.event_type, e.id, again ? "will retry" : "refused", message);
    const outcome = await store.finishEvent(e.id, false, message.slice(0, 500), again, status);
    if (outcome === "failed") counts.failed += 1;
    else counts.retrying += 1;
  }
  return counts;
}

/** POST /flush (mounted at /api/loans/bloom/outbox): called by pg_cron with x-cron-secret. */
export function createBloomLoanOutboxRouter({ store = supabaseStore(), fetchFn = fetch } = {}) {
  const router = express.Router();
  router.post("/flush", async (req, res) => {
    const secret = String(process.env.PLATFORM_OUTBOX_CRON_SECRET || "").trim();
    if (!sameSecret(req.get("x-cron-secret") || "", secret)) return refuse(res, new ApiError(403, "forbidden", "Forbidden"));
    if (!bloomLoanEnabled()) return refuse(res, new ApiError(503, "not_enabled", "Bloom Loan isn't switched on in Figbloom HR yet"));
    try {
      return reply(res, 200, { ok: true, ...(await flushOutbox({ store, fetchFn })) });
    } catch (err) {
      console.error(TAG, "outbox", err?.message || err);
      return refuse(res, new ApiError(500, "server_error", "The outbox could not be sent. It is tried again."));
    }
  });
  return router;
}
