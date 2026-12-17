// hr_reports.js: HR's figures for the ERP portal's Reports page (ERP/REPORTS_PLATFORM_CONTRACT.md, phase 1b). Each
// company linked to the Figbloom platform gets two monthly figures, sent to the platform as metric observations
// (contract v2, Figbloom-Operations api/contracts/analytics):
//
//   hr.people.headcount   people  count  operational  employees on the month's last day (today for the current month)
//   hr.payroll.cost       payroll money  personal     gross pay plus employer costs of the month's approved payroll
//
// The database works the figures out (hr_report_month(), migration 20261217100000_hr_reports_publisher.sql, which says
// who counts). Only totals leave HR: no names, numbers or free text.
//
//   pg_cron (02:00 Nairobi) --(x-cron-secret)--> POST /api/platform/reports/publish --> POST /reports/observations
//   node scripts/backfill-hr-reports.mjs [--apply]                                    the past months, once
//
// Every night: the current month (closed false, provisional) and the previous month (closed once the day of the month
// reaches HR_REPORTS_CLOSE_DAY, default 10; corrections still go out until that month ends). A figure that hasn't
// changed is not sent again; a changed one is the next revision of its series (supersedes the previous observation_id),
// kept in hr_report_observations. An observation stays 'pending' until the platform stores it and is sent again as it
// is (same observation_id, same content: a duplicate the platform accepts) until then.
//
// Payroll cost is personal: with fewer than 5 people paid it is sent as insufficient_data, without a value; with no
// approved payroll for the month at all it is "missing" (there is nothing to hide, and it is not zero). It is published
// to the company only (visibility tenant), headcount to the company's products too (cross_product).
//
// Answers of the platform: 200 stored (or duplicate): sent. 400/409: the observations it names are marked refused (kept,
// not retried as they are) and the rest of the batch is sent once more. 403 (HR not linked to that company, or merged):
// logged, left pending, the next company goes on. Anything else: left pending for the next night. Nothing loops.
//
// Settings (server only):
//   HR_REPORTS_PUBLISH_ENABLED     "on" to publish when pg_cron asks; otherwise 503 and nothing is sent (default off)
//   HR_REPORTS_CLOSE_DAY           the day of the month from which the previous month is sent closed (1-28, default 10)
//   PLATFORM_OUTBOX_CRON_SECRET    what pg_cron sends in x-cron-secret (the same as the events outbox's)
//   PLATFORM_API_URL, PLATFORM_TOKEN_URL, PLATFORM_CLIENT_ID, PLATFORM_CLIENT_SECRET
//                                  the "hr" service client (scope platform/tenants.write), as platform_events_routes.js
import crypto from "node:crypto";
import express from "express";
import { PlatformError } from "./platform_client.js";
import { switchOn } from "./switches.js";

export const SCHEMA = "figbloom.metric-observation.v2";
export const PRODUCT = "hr";
export const TIMEZONE = "Africa/Nairobi";
export const RETENTION_DAYS = 730;
export const CALCULATION_VERSION = "1.0.0";
export const PRODUCER_VERSION = "figbloom-hr reports 1.0.0";
export const MAX_BATCH = 100;
export const MIN_PERSONAL = 5;
export const MAX_BACKFILL_MONTHS = 24;
const SEND_TIMEOUT_MS = 30 * 1000;
const TAG = "[platform/reports]";

export const METRICS = {
  headcount: {
    key: "hr.people.headcount",
    module: "people",
    unit: "count",
    sensitivity: "operational",
    group: "people",
    visibility: "cross_product",
    relations: ["employees"],
  },
  payrollCost: {
    key: "hr.payroll.cost",
    module: "payroll",
    unit: "money",
    sensitivity: "personal",
    group: "payroll",
    visibility: "tenant",
    relations: ["payroll_runs", "payroll_run_countries", "salary_history", "statutory_rates"],
  },
};

export const publishEnabled = (env = process.env) => switchOn(env.HR_REPORTS_PUBLISH_ENABLED);
export function closeDay(env = process.env) {
  const n = Number(String(env.HR_REPORTS_CLOSE_DAY ?? "").trim());
  return Number.isInteger(n) && n >= 1 && n <= 28 ? n : 10;
}

// ---- series_key (contract v2 section 2)

const escapeKey = (s) => String(s ?? "").replace(/[\\|,=]/g, (c) => `\\${c}`);

/** tenant|product|module|metric.key|metric.version|scope.level:scope.id|from/to/granularity|k=v,... */
export function canonicalString(o) {
  const dims = Object.keys(o.dimensions ?? {})
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((k) => `${escapeKey(k)}=${escapeKey(o.dimensions[k])}`);
  return [
    String(o.tenant_id).toLowerCase(),
    o.product,
    o.module,
    o.metric.key,
    String(o.metric.version),
    `${o.scope.level}:${escapeKey(o.scope.id ?? "")}`,
    `${o.period.from}/${o.period.to}/${o.period.granularity}`,
    dims.join(","),
  ].join("|");
}

export const seriesKey = (o) => crypto.createHash("sha256").update(canonicalString(o), "utf8").digest("hex");

// ---- months, in Nairobi

/** The calendar date in Nairobi of an instant, as YYYY-MM-DD. */
export const nairobiDate = (now) => new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);

const pad = (n) => String(n).padStart(2, "0");
/** The month `offset` months from the month of `date` (YYYY-MM-DD): { from, to } as dates. */
export function monthOf(date, offset = 0) {
  const [y, m] = date.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1 + offset, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0));
  return { from: `${first.getUTCFullYear()}-${pad(first.getUTCMonth() + 1)}-01`, to: `${last.getUTCFullYear()}-${pad(last.getUTCMonth() + 1)}-${pad(last.getUTCDate())}` };
}

/** Every night: the previous month (closed from the close day on) and the current one (as at today, provisional). */
export function dailyMonths(now, close = 10) {
  const today = nairobiDate(now);
  const prev = monthOf(today, -1);
  const cur = monthOf(today, 0);
  return [
    { ...prev, asAt: prev.to, closed: Number(today.slice(8, 10)) >= close },
    { ...cur, asAt: today, closed: false },
  ];
}

/** The backfill: the `count` months before the previous one, oldest first, closed (the nightly months follow). */
export function backfillMonths(now, count = MAX_BACKFILL_MONTHS) {
  const today = nairobiDate(now);
  const n = Math.max(0, Math.min(MAX_BACKFILL_MONTHS, count) - 1);
  const months = [];
  for (let i = n + 1; i >= 2; i -= 1) {
    const m = monthOf(today, -i);
    months.push({ ...m, asAt: m.to, closed: true });
  }
  return months;
}

// ---- the observations

const isoSeconds = (now) => now.toISOString().replace(/\.\d{3}Z$/, "Z");
const toInt = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

/** A month's figures from hr_report_month(), tidied. */
export function tidyFigures(row) {
  const currency = typeof row?.currency === "string" && /^[A-Z]{3}$/.test(row.currency) ? row.currency : "KES";
  const cost = Number(row?.payroll_cost);
  return {
    headcount: toInt(row?.headcount),
    currency,
    paidPeople: toInt(row?.paid_people),
    payrollCost: Number.isFinite(cost) && cost >= 0 ? cost : 0,
    otherCurrencyPeople: toInt(row?.other_currency_people),
  };
}

/** Whether a month has anything at all (the backfill skips the empty months before a company's first). */
export const hasData = (f) => f.headcount > 0 || f.paidPeople > 0 || f.otherCurrencyPeople > 0;

/**
 * What a figure says, without identity, revision or times: { value_state, value?, currency?, observations, quality }.
 * Payroll cost: measured from 5 people paid; 1 to 4 insufficient_data (no value); none paid in the company's currency:
 * missing (no approved payroll) or unknown (only pay in other currencies).
 */
export function figureOf(metric, figures, closed) {
  const quality = { status: closed ? "complete" : "provisional", issues: [] };
  if (metric === METRICS.headcount) {
    return { value_state: "measured", value: String(figures.headcount), observations: figures.headcount, quality };
  }
  if (figures.otherCurrencyPeople > 0) {
    quality.status = "partial";
    quality.issues.push({ code: "CURRENCY_MIXED", severity: "warning", message: `Pay in currencies other than ${figures.currency} is not included.` });
  }
  const base = { currency: figures.currency, observations: figures.paidPeople, quality };
  if (figures.paidPeople >= MIN_PERSONAL) return { ...base, value_state: "measured", value: figures.payrollCost.toFixed(2) };
  if (figures.paidPeople > 0) return { ...base, value_state: "insufficient_data" };
  return { ...base, value_state: figures.otherCurrencyPeople > 0 ? "unknown" : "missing" };
}

/** What decides whether a figure changed (a new revision) or not (nothing sent). */
export const fingerprintOf = (figure, closed) =>
  JSON.stringify([figure.value_state, figure.value ?? null, figure.currency ?? null, closed, figure.quality.status, figure.quality.issues.map((i) => i.code)]);

/** The series a figure belongs to (the observation without its revision): enough for series_key. */
export function seriesOf(metric, platformTenantId, month) {
  return {
    tenant_id: String(platformTenantId).toLowerCase(),
    scope: { level: "tenant" },
    product: PRODUCT,
    module: metric.module,
    metric: { key: metric.key, version: 1 },
    period: { from: month.from, to: month.to, granularity: "month", timezone: TIMEZONE, closed: !!month.closed },
  };
}

/** A whole contract v2 observation (plus report_group, the platform's one extra field). */
export function buildObservation({ metric, platformTenantId, month, figure, revision = 1, supersedes = null, now = new Date(), id = crypto.randomUUID() }) {
  const series = seriesOf(metric, platformTenantId, month);
  const at = isoSeconds(now);
  const o = {
    schema: SCHEMA,
    observation_id: id,
    series_key: seriesKey(series),
    revision,
    ...(revision > 1 ? { supersedes } : {}),
    status: "active",
    tenant_id: series.tenant_id,
    scope: series.scope,
    product: PRODUCT,
    module: metric.module,
    metric: series.metric,
    calculation_version: CALCULATION_VERSION,
    period: series.period,
    observed_at: at,
    computed_at: at,
    value_state: figure.value_state,
    ...(figure.value_state === "measured" ? { value: figure.value } : {}),
    unit: metric.unit,
    ...(metric.unit === "money" ? { currency: figure.currency } : {}),
    observations: figure.observations,
    sensitivity: metric.sensitivity,
    source: { system: "figbloom-hr", relations: metric.relations },
    provenance: { producer_version: PRODUCER_VERSION },
    data_quality: { status: figure.quality.status, issues: figure.quality.issues },
    publication: { visibility: metric.visibility, retention_days: RETENTION_DAYS },
    report_group: metric.group,
  };
  return o;
}

// ---- planning: what to send for one company

/**
 * For each month and figure: "unchanged" (nothing to send), "resend" (the pending observation, as it is) or "new" (the
 * next revision). Pure: writes nothing. skipLeadingEmpty leaves out the months before the company's first figures.
 */
export async function planCompany({ company, months, store, now = new Date(), skipLeadingEmpty = false }) {
  const items = [];
  let started = !skipLeadingEmpty;
  for (const month of months) {
    const figures = tidyFigures(await store.figures(company.id, month.from, month.asAt));
    if (!started && !hasData(figures)) continue;
    started = true;
    for (const metric of Object.values(METRICS)) {
      const figure = figureOf(metric, figures, month.closed);
      const fingerprint = fingerprintOf(figure, month.closed);
      const key = seriesKey(seriesOf(metric, company.platform_tenant_id, month));
      const head = await store.head(key);
      if (head?.status === "pending") {
        items.push({ kind: "resend", row: head, document: head.document });
      } else if (head && head.fingerprint === fingerprint) {
        items.push({ kind: "unchanged", row: head });
      } else {
        const document = buildObservation({
          metric, platformTenantId: company.platform_tenant_id, month, figure,
          revision: head ? head.revision + 1 : 1, supersedes: head ? head.observation_id : null, now,
        });
        items.push({
          kind: "new",
          document,
          row: {
            observation_id: document.observation_id, tenant_id: company.id, platform_tenant_id: document.tenant_id,
            series_key: document.series_key, metric_key: metric.key, period_from: month.from, revision: document.revision,
            supersedes: document.supersedes ?? null, fingerprint, document, status: "pending", attempts: 0,
          },
        });
      }
    }
  }
  return items;
}

// ---- sending

const describe = (err) =>
  err instanceof PlatformError ? `${err.status} ${err.code}: ${err.message}` : String(err?.message || err);

/** The indexes (in the batch sent) the platform named in a 400 or 409, with their reasons. */
export function blamed(err) {
  const d = err?.details ?? {};
  const list = Array.isArray(d.rejected) ? d.rejected : Array.isArray(d.conflicts) ? d.conflicts : [];
  const out = new Map();
  for (const x of list) {
    if (!Number.isInteger(x?.index)) continue;
    const why = Array.isArray(x.errors) ? x.errors.map((e) => `${e?.path ?? ""}: ${e?.message ?? ""}`).join("; ") : String(x.reason ?? "");
    out.set(x.index, why.slice(0, 600));
  }
  return out;
}

/**
 * Sends one company's pending observations in batches of MAX_BATCH. Resolves { sent, refused, failed, notLinked }.
 * A 400/409 marks the observations it names refused and sends the rest of that batch once more; a 403 stops this
 * company (left pending); a 503 platform_not_connected is thrown (no company can be sent).
 */
export async function sendCompany({ company, rows, store, platform, timeoutMs = SEND_TIMEOUT_MS, log = console }) {
  const counts = { sent: 0, refused: 0, failed: 0, notLinked: false };
  for (let i = 0; i < rows.length; i += MAX_BATCH) {
    let batch = rows.slice(i, i + MAX_BATCH);
    for (let attempt = 0; attempt < 2 && batch.length; attempt += 1) {
      try {
        await platform.call("POST", "/reports/observations", { observations: batch.map((r) => r.document) }, timeoutMs);
        await store.markSent(batch.map((r) => r.observation_id));
        counts.sent += batch.length;
        batch = [];
      } catch (err) {
        if (err instanceof PlatformError && err.status === 503) throw err;
        const named = err instanceof PlatformError && (err.status === 400 || err.status === 409) ? blamed(err) : new Map();
        if (named.size && attempt === 0) {
          for (const [index, why] of named) {
            const r = batch[index];
            if (!r) continue;
            await store.markRefused(r.observation_id, `${err.status} ${err.code}: ${why}`.slice(0, 1000));
            counts.refused += 1;
            log.error(TAG, "company", company.id, "refused", r.metric_key ?? r.document?.metric?.key, r.document?.period?.from, `revision ${r.revision}`, err.status, err.code);
          }
          batch = batch.filter((_, index) => !named.has(index));
          continue; // the rest once more
        }
        await store.markFailed(batch, describe(err).slice(0, 1000));
        counts.failed += batch.length;
        if (err instanceof PlatformError && err.status === 403) {
          counts.notLinked = true;
          log.error(TAG, "company", company.id, `platform tenant ${company.platform_tenant_id}: not accepted (403 ${err.code}); HR may not be linked to it. Left pending.`);
          return counts;
        }
        log.error(TAG, "company", company.id, "not sent, left pending:", describe(err));
        return counts;
      }
    }
  }
  return counts;
}

/**
 * Plans and (with apply) sends one company. Resolves the plan's counts and the send's.
 */
export async function publishCompany({ company, months, store, platform, apply = true, now = new Date(), skipLeadingEmpty = false, log = console }) {
  const items = await planCompany({ company, months, store, now, skipLeadingEmpty });
  const result = {
    new: items.filter((x) => x.kind === "new").length,
    resend: items.filter((x) => x.kind === "resend").length,
    unchanged: items.filter((x) => x.kind === "unchanged").length,
    sent: 0, refused: 0, failed: 0, notLinked: false,
  };
  if (!apply) return result;
  const rows = [];
  for (const item of items) {
    if (item.kind === "new") {
      await store.insertPending(item.row);
      rows.push(item.row);
    } else if (item.kind === "resend") rows.push(item.row);
  }
  if (!rows.length) return result;
  return { ...result, ...(await sendCompany({ company, rows, store, platform, log })) };
}

const linked = (c) => !!c && typeof c.platform_tenant_id === "string" && /^[0-9a-f-]{36}$/i.test(c.platform_tenant_id);

/** Every linked company, one after another. Resolves the totals. */
export async function publishAll({ store, platform, months, apply = true, now = new Date(), skipLeadingEmpty = false, tenant = null, log = console }) {
  const companies = tenant ? [await store.company(tenant)].filter(Boolean) : await store.linkedCompanies();
  const totals = { companies: 0, skipped: 0, new: 0, resend: 0, unchanged: 0, sent: 0, refused: 0, failed: 0, notLinked: 0 };
  for (const company of companies) {
    if (!linked(company)) {
      totals.skipped += 1;
      continue;
    }
    totals.companies += 1;
    let r;
    try {
      r = await publishCompany({ company, months: months(company), store, platform, apply, now, skipLeadingEmpty, log });
    } catch (err) {
      if (err instanceof PlatformError && err.status === 503) throw err;
      totals.failed += 1;
      log.error(TAG, "company", company.id, "stopped:", describe(err));
      continue;
    }
    for (const k of ["new", "resend", "unchanged", "sent", "refused", "failed"]) totals[k] += r[k];
    if (r.notLinked) totals.notLinked += 1;
  }
  return totals;
}

// ---- the database

/** hr_report_month() and hr_report_observations, through the service-role client. */
export function supabaseReportStore(db) {
  const must = (r, what) => {
    if (r.error) throw new Error(`could not ${what}: ${r.error.message}`);
    return r.data;
  };
  return {
    async linkedCompanies() {
      const rows = must(
        await db.from("tenants").select("id, platform_tenant_id, status").not("platform_tenant_id", "is", null).in("status", ["active", "suspended"]).order("created_at"),
        "list the linked companies"
      );
      return rows ?? [];
    },
    async company(id) {
      return must(await db.from("tenants").select("id, platform_tenant_id, status").eq("id", id).maybeSingle(), "read the company");
    },
    async figures(tenantId, month, asAt) {
      const rows = must(await db.rpc("hr_report_month", { p_tenant: tenantId, p_month: month, p_as_at: asAt }), "work out the figures");
      return Array.isArray(rows) ? rows[0] : rows;
    },
    async head(key) {
      return must(
        await db.from("hr_report_observations").select("observation_id, revision, fingerprint, document, status, attempts, metric_key")
          .eq("series_key", key).neq("status", "refused").order("revision", { ascending: false }).limit(1).maybeSingle(),
        "read the last observation"
      );
    },
    async insertPending(row) {
      must(await db.from("hr_report_observations").insert(row), "keep the observation");
    },
    async markSent(ids) {
      must(await db.from("hr_report_observations").update({ status: "sent", sent_at: new Date().toISOString(), last_error: null }).in("observation_id", ids), "mark sent");
    },
    async markRefused(id, error) {
      must(await db.from("hr_report_observations").update({ status: "refused", last_error: error }).eq("observation_id", id), "mark refused");
    },
    async markFailed(rows, error) {
      for (const r of rows) {
        must(await db.from("hr_report_observations").update({ attempts: (r.attempts ?? 0) + 1, last_error: error }).eq("observation_id", r.observation_id), "mark failed");
      }
    },
  };
}

// ---- POST /publish (mounted at /api/platform/reports): called by pg_cron with x-cron-secret

function sameSecret(given, expected) {
  if (!expected || typeof given !== "string" || !given) return false;
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

const refuse = (res, status, code, message) => res.status(status).json({ error: { code, message } });

export function createReportsRouter({ store = null, platform = null, now = () => new Date() } = {}) {
  const router = express.Router();
  let running = false;
  router.post("/publish", async (req, res) => {
    const secret = String(process.env.PLATFORM_OUTBOX_CRON_SECRET || "").trim();
    if (!sameSecret(req.get("x-cron-secret") || "", secret)) return refuse(res, 403, "forbidden", "Forbidden");
    if (!publishEnabled()) return refuse(res, 503, "reports_off", "Figbloom HR isn't sending reports yet.");
    const client = platform ?? (await import("./platform_events_routes.js")).hrClient;
    if (!client.configured()) return refuse(res, 503, "platform_not_connected", "Figbloom HR isn't connected to the Figbloom platform yet.");
    if (running) return refuse(res, 409, "already_running", "Reports are being sent already.");
    running = true;
    try {
      const db = store ?? supabaseReportStore((await import("./admin_routes.js")).admin);
      const at = now();
      const close = closeDay();
      const totals = await publishAll({ store: db, platform: client, months: () => dailyMonths(at, close), now: at });
      console.log(TAG, "published", JSON.stringify(totals));
      return res.status(200).json({ ok: true, ...totals });
    } catch (err) {
      console.error(TAG, "publish", describe(err));
      if (err instanceof PlatformError && err.status === 503) return refuse(res, 503, err.code, err.message);
      return refuse(res, 500, "server_error", "Reports could not be sent. They are tried again tomorrow.");
    } finally {
      running = false;
    }
  });
  return router;
}
