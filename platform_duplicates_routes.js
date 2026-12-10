// platform_duplicates_routes.js: the console's "Duplicate companies" page (/platform/duplicates), mounted at
// /api/platform/duplicates. Some companies have two platform accounts (tenants): the one made in the ERP portal, where
// people ask for products, and one a product registered on its own (Accounting, before it looked for the owner's
// company). Staff merge the duplicate into the one to keep (design 5.7) on the Figbloom platform
// (figbloomHR-platform services/platform/src/merge.ts: GET /tenant-duplicates, POST /tenants/{id}/merge).
//
//   GET  /          (approve_companies)  -> { pairs }: likely duplicates (same name, tax PIN, registration number or
//        owner), each with which one the console suggests keeping (the one more products are linked to)
//   POST /preview   (approve_companies)  { duplicate_id, keep_id } -> what merging would do and what stops it; nothing
//        changes (the platform's dry run)
//   POST /merge     (approve_companies)  { duplicate_id, keep_id, reason, supersede_pending? } -> the merge.
//        supersede_pending: drop the duplicate's event deliveries still waiting (preview with it to see the result). Refused (409 merge_blocked) with
//        the platform's reasons when anything stops it.
//
// Owner and Admin only (approve_companies), for the list too: a merge changes which company people and products belong
// to. THE PLATFORM DOES NOT CHECK ROLES: it trusts this backend and records console:<your email>, so this check is the
// only one. Errors are { error: { code, message } }.
import express from "express";
import { PLATFORM_TIMEOUT_MS, PlatformError } from "./platform_client.js";
import { MAX_REASON, callPlatform, callerWith, send } from "./platform_school_groups_routes.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REFUSAL = "Only an owner or admin can merge companies.";
const NOT_UNDERSTOOD = "The Figbloom platform sent something the console does not understand.";
const str = (v, max = 200) => (typeof v === "string" ? v.slice(0, max) : null);

/** One side of a pair as the page shows it. */
export function toCompany(t) {
  const modules = Array.isArray(t?.modules) ? t.modules : [];
  return {
    id: String(t?.id ?? ""),
    legal_name: str(t?.legal_name),
    display_name: str(t?.display_name),
    status: str(t?.status, 20),
    created_at: str(t?.created_at, 40),
    modules: modules.map((m) => ({ module: String(m?.module ?? ""), status: str(m?.status, 20) })).filter((m) => m.module),
    links: (Array.isArray(t?.links) ? t.links : []).map(String),
    owners: Array.isArray(t?.owners) ? t.owners.length : 0,
  };
}

/**
 * Which of the two the console suggests keeping: the one more products are linked to (a product's link can only move
 * where that product can follow a merge), then more products on, then the older one.
 */
export function suggestKeep(a, b) {
  if (a.links.length !== b.links.length) return a.links.length > b.links.length ? a.id : b.id;
  if (a.modules.length !== b.modules.length) return a.modules.length > b.modules.length ? a.id : b.id;
  return String(a.created_at ?? "") <= String(b.created_at ?? "") ? a.id : b.id;
}

export function toPair(p) {
  const a = toCompany(p?.a);
  const b = toCompany(p?.b);
  return { reasons: (Array.isArray(p?.reasons) ? p.reasons : []).map(String), a, b, suggested_keep: suggestKeep(a, b) };
}

function idsOf(body) {
  const duplicate = String(body?.duplicate_id ?? "");
  const keep = String(body?.keep_id ?? "");
  if (!UUID_RE.test(duplicate) || !UUID_RE.test(keep)) throw new PlatformError(400, "invalid_company_id", "Choose the two companies by their platform IDs.");
  if (duplicate.toLowerCase() === keep.toLowerCase()) throw new PlatformError(400, "same_company", "Choose two different companies.");
  return { duplicate, keep };
}

function reasonOf(body) {
  const raw = body?.reason;
  if (raw != null && typeof raw !== "string") throw new PlatformError(400, "invalid_reason", "The reason must be text.");
  const reason = (raw || "").trim();
  if (!reason) throw new PlatformError(400, "reason_required", "Say why these are the same company (for example, the customer's request).");
  if (reason.length > MAX_REASON) throw new PlatformError(400, "invalid_reason", `Keep the reason to ${MAX_REASON} characters.`);
  return reason;
}

/** The platform's report (dry run or merge), as the page shows it; only these fields reach the browser. */
export function toReport(r) {
  if (!r || typeof r !== "object") throw new PlatformError(502, "platform_unavailable", NOT_UNDERSTOOD);
  const plan = r.plan && typeof r.plan === "object" ? r.plan : null;
  return {
    already_merged: r.already_merged === true,
    can_merge: r.can_merge === true,
    changed: r.changed === true,
    blockers: (Array.isArray(r.blockers) ? r.blockers : []).map((b) => ({ code: String(b?.code ?? ""), message: str(b?.message, 1000) })),
    plan: plan && {
      duplicate: plan.duplicate,
      target: plan.target,
      links: Array.isArray(plan.links) ? plan.links : [],
      modules: Array.isArray(plan.modules) ? plan.modules : [],
      organization: plan.organization ?? { action: "none" },
      members: Array.isArray(plan.members) ? plan.members.map((m) => ({ action: m?.action, before: m?.before ?? null, after: m?.after ?? null })) : [],
      member_products: Array.isArray(plan.member_products) ? plan.member_products.length : 0,
      requests: Array.isArray(plan.requests) ? plan.requests : [],
      details: plan.details ?? { copied: {}, kept_target: [] },
      branches: plan.branches ?? { action: "none", count: 0 },
      pending_deliveries: Array.isArray(plan.pending_deliveries)
        ? plan.pending_deliveries.map((d) => ({ module: String(d?.module ?? ""), type: str(d?.type, 100), attempts: Number(d?.attempts) || 0, blocking: d?.blocking === true }))
        : [],
      notes: Array.isArray(plan.notes) ? plan.notes.map((n) => str(n, 1000)) : [],
    },
  };
}

/** The routes, mounted at /api/platform/duplicates. timeoutMs is for tests. */
export function createDuplicatesRouter({ timeoutMs = PLATFORM_TIMEOUT_MS } = {}) {
  const router = express.Router();

  // GET /api/platform/duplicates -> { pairs }
  router.get("/", async (req, res) => {
    try {
      await callerWith(req, "approve_companies", REFUSAL);
      const result = await callPlatform("GET", "/tenant-duplicates", null, timeoutMs);
      if (!Array.isArray(result?.pairs)) throw new PlatformError(502, "platform_unavailable", NOT_UNDERSTOOD);
      res.json({ pairs: result.pairs.map(toPair).filter((p) => p.a.id && p.b.id) });
    } catch (err) {
      send(res, err);
    }
  });

  const merge = (dryRun) => async (req, res) => {
    try {
      const caller = await callerWith(req, "approve_companies", REFUSAL);
      // the permission first, then the input
      const { duplicate, keep } = idsOf(req.body);
      const supersede = req.body?.supersede_pending === true;
      const reason = dryRun ? (typeof req.body?.reason === "string" && req.body.reason.trim()) || "Preview in the console" : reasonOf(req.body);
      if (!caller.email) throw new PlatformError(400, "no_actor_email", "Your login has no email to record this under.");
      const result = await callPlatform(
        "POST",
        `/tenants/${encodeURIComponent(duplicate)}/merge`,
        { into: keep, reason: reason.slice(0, MAX_REASON), dry_run: dryRun, ...(supersede ? { supersede_pending: true } : {}), actor_email: caller.email },
        timeoutMs
      );
      if (!dryRun) console.info(`[platform/duplicates] merged ${duplicate} into ${keep} (${caller.email})`);
      res.json(toReport(result));
    } catch (err) {
      send(res, err);
    }
  };

  // POST /api/platform/duplicates/preview -> the platform's dry run; nothing changes
  router.post("/preview", merge(true));
  // POST /api/platform/duplicates/merge -> the merge, recorded as console:<your email> with the reason
  router.post("/merge", merge(false));

  return router;
}

export default createDuplicatesRouter();
