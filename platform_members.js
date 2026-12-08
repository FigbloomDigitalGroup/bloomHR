// platform_members.js: HR tells the Figbloom platform who is in each of its companies (ERP/PORTAL_CONTRACT.md 4.2), so
// the ERP portal (erp.figbloom.org, GET /me/tenants) can list a person's HR companies.
//
//   PUT /products/hr/tenants/{HR company id}/members { sub, status: "active" | "removed", is_admin }
//
// Who counts as a member: a person with an HR login in the company (a memberships row), not every employee record. An
// employee without a login can't sign in to HR, so the portal has nothing to open for them. For each login:
//   sub        their Figbloom (Cognito, customers pool) account, from identity_links. A login with no Figbloom account
//              yet is not reported: HR never reports by email (that is only for products not on Figbloom sign-in). It
//              is reported at the person's first Figbloom sign-in (cognito_routes.js), or by the backfill.
//   status     "active" while their login in the company is ACTIVE and the company itself is active; "removed" when
//              the login is suspended, deactivated or deleted, or the company is not active (pending, rejected,
//              suspended)
//   is_admin   their role in the company is ADMIN (HR's top role), given in HR: an ADMIN the platform gave a company
//              Admin (memberships.admin_from_platform) is not reported as HR's own product admin
// Only companies HR has linked to a platform tenant (tenants.platform_tenant_id) are reported. The platform answers
// 404 for a company it has no link for, and for a sub that is not a Figbloom account: those are logged and skipped.
//
// When HR reports (each is a no-op unless PLATFORM_MEMBERS_ENABLED is on):
//   adding someone, changing their role or status, removing them    admin_routes.js
//   someone accepting an invitation as a new login                   invite_routes.js
//   every Figbloom sign-in (all of that person's linked companies)   cognito_routes.js
//   HR switched on for a company (platform.module.enabled)           platform_events_routes.js
// None of them waits for the platform or fails the HR action: a failure is logged with the company and login IDs and
// the command that sends it again. The backfill (scripts/report-platform-members.mjs) reports everyone, and is safe to
// run again at any time: the platform's route is an upsert.
//
// Removals: once a login is deleted its Figbloom account (identity_links) is gone too, so it can't be planned again.
// The database keeps each one instead: deleting a membership of a linked company records the company and the Figbloom
// account in platform_member_removals (a trigger, migration 20261205100000), whatever deleted it. sendRemovals() sends
// them and deletes each row once the platform has it; a failed one stays, with the error, and the backfill sends it
// again. A removal is dropped without sending when the same Figbloom account is back in the company by then.
//
// Settings (server only): PLATFORM_MEMBERS_ENABLED ("on" to report), and the "hr" service client's settings
// (PLATFORM_API_URL, PLATFORM_TOKEN_URL, PLATFORM_CLIENT_ID, PLATFORM_CLIENT_SECRET), as platform_events_routes.js.
import { admin } from "./admin_routes.js";
import { PlatformError } from "./platform_client.js";
import { hrClient } from "./platform_events_routes.js";
import { switchOn } from "./switches.js";
import { readAll } from "./db_pages.js";

const TAG = "[platform/members]";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const REPORT_TIMEOUT_MS = 5 * 1000;
export const RERUN = "node scripts/report-platform-members.mjs";

export const membersEnabled = (env = process.env) => switchOn(env.PLATFORM_MEMBERS_ENABLED);

// ---- the database (service role), behind a small interface so this can be tested without one

export function supabaseMemberStore(db = admin) {
  const client = () => {
    if (!db) throw new Error("Admin API is not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)");
    return db;
  };
  const check = (what, { data, error }) => {
    if (error) throw new Error(`${what}: ${error.message || "failed"}`);
    return data;
  };
  return {
    /** The HR company: { id, name, status, platform_tenant_id } or null. */
    async company(tenantId) {
      return check("tenants", await client().from("tenants").select("id, name, status, platform_tenant_id").eq("id", tenantId).maybeSingle()) ?? null;
    },
    /** Every HR company linked to a platform tenant (every page). */
    async linkedCompanies() {
      return readAll(() => client().from("tenants").select("id, name, status, platform_tenant_id").not("platform_tenant_id", "is", null).order("created_at").order("id"), "tenants");
    },
    /** One login's membership in one company: { user_id, tenant_id, role, account_status } or null. */
    async membership(tenantId, userId) {
      return check("memberships", await client().from("memberships").select("user_id, tenant_id, role, account_status, admin_from_platform").eq("tenant_id", tenantId).eq("user_id", userId).maybeSingle()) ?? null;
    },
    /** Every membership of one login. */
    async membershipsOf(userId) {
      return readAll(() => client().from("memberships").select("user_id, tenant_id, role, account_status, admin_from_platform").eq("user_id", userId).order("tenant_id"), "memberships");
    },
    /** Every login in one company. */
    async membersOf(tenantId) {
      return readAll(() => client().from("memberships").select("user_id, tenant_id, role, account_status, admin_from_platform").eq("tenant_id", tenantId).order("created_at").order("user_id"), "memberships");
    },
    /** Removals not sent yet (platform_member_removals), oldest first: of one company, or of one login in it. */
    async pendingRemovals({ tenantId = null, userId = null } = {}) {
      return readAll(() => {
        let q = client().from("platform_member_removals").select("id, tenant_id, user_id, sub, attempts").order("id");
        if (tenantId) q = q.eq("tenant_id", tenantId);
        if (userId) q = q.eq("user_id", userId);
        return q;
      }, "platform_member_removals");
    },
    async dropRemoval(id) {
      check("platform_member_removals", await client().from("platform_member_removals").delete().eq("id", id));
    },
    async removalFailed(removal, error) {
      check("platform_member_removals", await client().from("platform_member_removals")
        .update({ attempts: (removal.attempts ?? 0) + 1, last_error: String(error).slice(0, 500), last_tried_at: new Date().toISOString() })
        .eq("id", removal.id));
    },
    /** Whether a login with this Figbloom account is in the company again. */
    async subIsMember(tenantId, sub) {
      const links = check("identity_links", await client().from("identity_links").select("user_id").eq("pool", "customers").eq("sub", sub)) ?? [];
      if (!links.length) return false;
      const rows = check("memberships", await client().from("memberships").select("user_id").eq("tenant_id", tenantId).in("user_id", links.map((l) => l.user_id)).limit(1));
      return (rows ?? []).length > 0;
    },
    /** userId -> Figbloom sub (customers pool), for the logins that have one. */
    async subsOf(userIds) {
      const subs = new Map();
      for (let i = 0; i < userIds.length; i += 200) {
        const rows = check("identity_links", await client().from("identity_links").select("user_id, sub").eq("pool", "customers").in("user_id", userIds.slice(i, i + 200)));
        for (const r of rows ?? []) subs.set(r.user_id, r.sub);
      }
      return subs;
    },
  };
}

// ---- what is reported

/**
 * The body of the platform's members PUT for one membership (null: deleted, so "removed"). company: the HR company; a
 * company that isn't active (pending, rejected, suspended) has nobody active in it.
 */
export function memberBody(sub, membership, company = null) {
  const companyActive = !company || String(company.status ?? "active").toLowerCase() === "active";
  const active = companyActive && !!membership && String(membership.account_status || "").toUpperCase() === "ACTIVE";
  return { sub, status: active ? "active" : "removed", is_admin: active && String(membership.role || "").toUpperCase() === "ADMIN" && !membership.admin_from_platform };
}

/** Whether the company is linked to a platform tenant (only those are reported). */
const linked = (company) => !!company && typeof company.platform_tenant_id === "string" && UUID_RE.test(company.platform_tenant_id);

const membersPath = (tenantId) => `/products/hr/tenants/${encodeURIComponent(tenantId)}/members`;

/**
 * Sends one person's state in one company. Resolves "sent", or one of the platform's documented answers that mean
 * "nothing to send" (ERP/PORTAL_CONTRACT.md 4.2, the members route):
 *   "skipped: no Figbloom account"   200 { matched: false }
 *   "skipped: user_not_found"         404 user_not_found: the sub is no Figbloom account (permanent)
 *   "skipped: tenant_not_found"       404 tenant_not_found: the platform has no link for this company YET (it may get
 *                                     one: a kept removal waits for it, see sendRemovals())
 * Rejects with the error for anything else, any other 4xx included, so it is counted as failed and sent again.
 */
export async function sendMember(platform, tenantId, body, timeoutMs = REPORT_TIMEOUT_MS) {
  try {
    const r = await platform.call("PUT", membersPath(tenantId), body, timeoutMs);
    return r?.matched === false ? "skipped: no Figbloom account" : "sent";
  } catch (err) {
    if (err instanceof PlatformError && err.status === 404 && PERMANENT_404.has(err.code)) return `skipped: ${err.code}`;
    throw err;
  }
}
const PERMANENT_404 = new Set(["user_not_found", "tenant_not_found"]);
export const WAITING_FOR_LINK = "skipped: tenant_not_found";

const describeError = (err) => (err instanceof PlatformError ? `${err.status} ${err.code}: ${err.message}` : String(err?.message || err));

function logFailure(tenantId, userId, status, err) {
  console.error(TAG, `not reported: company ${tenantId}, login ${userId} (${status}): ${describeError(err)}. Send again: ${RERUN} --tenant ${tenantId} --apply`);
}

/**
 * Reports one login in one company, as it is now in the database (or as removed when gone). sub: when the caller
 * already knows it (read before the login was deleted). Never rejects: resolves what happened.
 */
export async function reportMember({ tenantId, userId, sub, store = supabaseMemberStore(), platform = hrClient, env = process.env } = {}) {
  if (!membersEnabled(env)) return "off";
  try {
    const company = await store.company(tenantId);
    if (!linked(company)) return "skipped: company not linked";
    const figbloomSub = sub ?? (await store.subsOf([userId])).get(userId);
    if (!figbloomSub) return "skipped: no Figbloom account";
    const body = memberBody(figbloomSub, await store.membership(tenantId, userId), company);
    try {
      const outcome = await sendMember(platform, tenantId, body);
      if (outcome !== "sent") console.warn(TAG, `company ${tenantId}, login ${userId}: ${outcome}`);
      return outcome;
    } catch (err) {
      logFailure(tenantId, userId, body.status, err);
      return "failed";
    }
  } catch (err) {
    logFailure(tenantId, userId, "unknown", err);
    return "failed";
  }
}

/**
 * Reports every linked company one login is in (after a Figbloom sign-in). sub: from the verified ID token. Never
 * rejects: resolves the outcome per company.
 */
export async function reportPerson({ userId, sub, store = supabaseMemberStore(), platform = hrClient, env = process.env } = {}) {
  if (!membersEnabled(env)) return [];
  let memberships;
  try {
    memberships = await store.membershipsOf(userId);
  } catch (err) {
    console.error(TAG, `could not read the companies of login ${userId}: ${describeError(err)}`);
    return [];
  }
  const outcomes = [];
  for (const m of memberships) outcomes.push(await reportMember({ tenantId: m.tenant_id, userId, sub, store, platform, env }));
  return outcomes;
}

// ---- removals (platform_member_removals: kept by the database, see the top of this file)

/**
 * Sends the removals the database kept: of one company (tenantId), of one login in it (and userId), or all. Each one
 * the platform has (or refuses for good: no such Figbloom account) is deleted. A failed one (any other error, any
 * other 4xx too) stays for the next run, with its error; so does one the platform has no link for yet (404
 * tenant_not_found: waiting). Resolves { sent, skipped, failed, dropped, waiting }; never rejects for one removal.
 */
export async function sendRemovals({ tenantId = null, userId = null, store = supabaseMemberStore(), platform = hrClient, timeoutMs = REPORT_TIMEOUT_MS } = {}) {
  const result = { sent: 0, skipped: 0, failed: 0, dropped: 0, waiting: 0 };
  for (const r of await store.pendingRemovals({ tenantId, userId })) {
    try {
      const company = await store.company(r.tenant_id);
      if (!linked(company)) {
        result.dropped += 1;
        await store.dropRemoval(r.id);
        continue;
      }
      // back in the company by now: what is current is reported by the normal path, not this old removal
      if (await store.subIsMember(r.tenant_id, r.sub)) {
        result.dropped += 1;
        await store.dropRemoval(r.id);
        continue;
      }
      const outcome = await sendMember(platform, r.tenant_id, { sub: r.sub, status: "removed", is_admin: false }, timeoutMs);
      if (outcome === WAITING_FOR_LINK) {
        // HR has the platform tenant but the platform has no link yet (register script --link waiting for the
        // console): kept until the link exists
        result.waiting += 1;
        await store.removalFailed(r, "404 tenant_not_found: kept until the platform links this company to HR");
        continue;
      }
      if (outcome === "sent") result.sent += 1;
      else {
        result.skipped += 1;
        console.warn(TAG, `removal ${r.id}, company ${r.tenant_id}, login ${r.user_id}: ${outcome}`);
      }
      await store.dropRemoval(r.id);
    } catch (err) {
      result.failed += 1;
      console.error(TAG, `removal not reported: company ${r.tenant_id}, login ${r.user_id} (removal ${r.id}, kept): ${describeError(err)}. Send again: ${RERUN} --tenant ${r.tenant_id} --apply`);
      try {
        await store.removalFailed(r, describeError(err));
      } catch (e) {
        console.error(TAG, `removal ${r.id}: could not note the failure: ${describeError(e)}`);
      }
    }
  }
  return result;
}

/** After a login leaves a company (admin_routes.js DELETE): sends what the database kept for it. Never rejects. */
export async function reportRemoval({ tenantId, userId, store = supabaseMemberStore(), platform = hrClient, env = process.env } = {}) {
  if (!membersEnabled(env)) return null;
  try {
    return await sendRemovals({ tenantId, userId, store, platform });
  } catch (err) {
    console.error(TAG, `removal of login ${userId} from company ${tenantId} not reported (kept): ${describeError(err)}. Send again: ${RERUN} --tenant ${tenantId} --apply`);
    return null;
  }
}

// ---- a whole company (the backfill, and HR switched on for a company)

/**
 * What would be sent for every login in one company: [{ user_id, body } | { user_id, skip }]. A company not linked to a
 * platform tenant gives [].
 */
export async function planCompany(store, company) {
  if (!linked(company)) return [];
  const members = await store.membersOf(company.id);
  const subs = members.length ? await store.subsOf(members.map((m) => m.user_id)) : new Map();
  return members.map((m) => {
    const sub = subs.get(m.user_id);
    return sub ? { user_id: m.user_id, body: memberBody(sub, m, company) } : { user_id: m.user_id, skip: "no Figbloom account yet" };
  });
}

/**
 * Sends a company's plan. Resolves { sent, skipped, failed, errors }; never rejects for one person: a failure is
 * logged with the command that sends it again.
 */
export async function sendPlan(platform, company, plan, { timeoutMs = REPORT_TIMEOUT_MS } = {}) {
  const result = { sent: 0, skipped: 0, failed: 0, errors: [] };
  for (const item of plan) {
    if (item.skip) {
      result.skipped += 1;
      continue;
    }
    try {
      const outcome = await sendMember(platform, company.id, item.body, timeoutMs);
      if (outcome === "sent") result.sent += 1;
      else {
        result.skipped += 1;
        result.errors.push({ user_id: item.user_id, outcome });
      }
    } catch (err) {
      result.failed += 1;
      result.errors.push({ user_id: item.user_id, outcome: describeError(err) });
      logFailure(company.id, item.user_id, item.body.status, err);
    }
  }
  return result;
}
