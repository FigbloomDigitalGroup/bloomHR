// Registers HR's own companies on the Figbloom platform (ERP/PORTAL_CONTRACT.md 4.3, "the product's company backfill"),
// so the ERP portal can list them for their people. A company made in HR itself (not switched on from another
// product) has no platform tenant yet (tenants.platform_tenant_id is empty).
//
//   ENV_FILE=.env.staging node scripts/register-hr-companies-on-platform.mjs              dry run: lists, sends nothing
//   ... --apply                                                                            registers the clean ones
//   ... --link <HR company id>=<platform tenant id> --apply                               links one to an existing
//                                                                                          platform company instead
//   ... --only <HR company id> [--only <id>]... --apply                                   registers only the clean
//                                                                                          ones named (others are left)
//
// For each HR company with no platform tenant:
//   NEEDS DECISION   it looks like a company the platform already has: the same KRA PIN, or the same name (ignoring
//                    case and spacing), as a company already on the platform, or as another HR company in this list.
//                    Never registered by this script. Mike decides: --link it to the platform company, or leave it.
//   clean            nothing like it: with --apply it is registered the way products register their companies (5.8):
//                    PUT /products/hr/organizations/{id} (one organisation per HR company, its status copied from HR
//                    once: backfill), then PUT /products/hr/tenants/{id} (the platform company, linked to HR, HR on).
//                    HR then keeps the platform tenant (tenants.platform_tenant_id) and reports the company's people
//                    (platform_members.js).
//   skipped          rejected in HR: not registered.
// HR's own internal companies (plan "internal", such as the default company 00000000-0000-0000-0000-000000000001 that
// holds the template roles) are never listed: they are no customer.
//
// What the platform can be asked: a product can't list or search the platform's companies (GET /organizations and
// GET /tenants/{id} are the console's only), and it can read a company's profile only once it is linked to it. So the
// "already on the platform" check compares with the companies HR is already linked to (their platform profile: legal
// name, display name, tax PIN; HR's own name and PIN when the profile can't be read), and with the other HR companies
// in the list. A company another product registered that HR isn't linked to can't be seen: the report says so.
//
// --link <hr>=<platform>: PUT /tenants/{platform}/links/hr, then HR keeps the platform tenant and reports the people.
// When the platform company doesn't have HR switched on yet (403 "This account does not have hr", and only that
// refusal: hrNotSwitchedOn()), HR keeps the platform tenant anyway and the report
// says to switch HR on for it in the console: the platform.module.enabled that follows finds this HR company (by its
// platform tenant) and finishes the link, instead of making a new one.
//
// Needs SUPABASE_URL (or VITE_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY, and for --apply the "hr" service client's
// PLATFORM_API_URL, PLATFORM_TOKEN_URL, PLATFORM_CLIENT_ID and PLATFORM_CLIENT_SECRET. Safe to run again: the platform's
// routes are upserts by HR's own company id, and a company already linked is not in the list any more. Prints company
// IDs, names and counts only (no people, emails or PINs). Exit code 1 when anything failed.
import dotenv from "dotenv";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ORG_STATUSES = ["pending", "active", "suspended"];
const TIMEOUT_MS = 10 * 1000;
export const INTERNAL_TENANT = "00000000-0000-0000-0000-000000000001";
/** HR's own internal companies: never a customer, never registered. */
export const isInternal = (c) => c.id === INTERNAL_TENANT || String(c.plan ?? "").toLowerCase() === "internal";

export function parseArgs(argv) {
  const args = { apply: false, links: [], only: [], help: false, error: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--apply") args.apply = true;
    else if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--link") {
      const [hr, platform, extra] = String(argv[i + 1] ?? "").split("=");
      i += 1;
      if (extra !== undefined || !UUID_RE.test(hr ?? "") || !UUID_RE.test(platform ?? "")) args.error = "--link needs <HR company id>=<platform tenant id> (two UUIDs)";
      else args.links.push({ hr: hr.toLowerCase(), platform: platform.toLowerCase() });
    } else if (a === "--only") {
      const id = String(argv[i + 1] ?? "");
      i += 1;
      if (!UUID_RE.test(id)) args.error = "--only needs an HR company id (a UUID)";
      else args.only.push(id.toLowerCase());
    } else args.error = `unknown option ${a}`;
  }
  return args;
}

/** A name as compared: lower case, without spaces. */
export const nameKey = (name) => String(name ?? "").toLowerCase().replace(/\s+/g, "");
/** A KRA PIN as compared: upper case, trimmed; null when empty. */
export const pinKey = (pin) => (String(pin ?? "").trim() ? String(pin).trim().toUpperCase() : null);

/**
 * The platform companies HR can compare with: those HR is linked to, with their platform profile when it can be read.
 * Resolves [{ platform_tenant_id, hr_company_id, names: [...], pin }].
 */
export async function knownPlatformCompanies(companies, platform, log) {
  const known = [];
  let unread = 0;
  for (const c of companies.filter((x) => x.platform_tenant_id)) {
    const entry = { platform_tenant_id: c.platform_tenant_id, hr_company_id: c.id, names: [c.name], pin: c.kra_pin ?? null };
    try {
      const r = await platform.call("GET", `/tenants/${encodeURIComponent(c.platform_tenant_id)}/profile`, undefined, TIMEOUT_MS);
      const p = r?.profile ?? {};
      entry.names.push(p.legal_name, p.display_name);
      entry.pin = p.tax_pin ?? entry.pin;
    } catch {
      unread += 1;
    }
    entry.names = [...new Set(entry.names.filter(Boolean))];
    known.push(entry);
  }
  if (unread) log(`(${unread} linked compan${unread === 1 ? "y's" : "ies'"} platform profile could not be read: compared with HR's own name and PIN for those)`);
  return known;
}

/**
 * Sorts the HR companies with no platform tenant: [{ company, state: "clean" | "needs_decision" | "skipped", why }].
 * why lists the likely matches (platform tenant or HR company ids, and what matched).
 */
export function classify(companies, known) {
  const open = companies.filter((c) => !c.platform_tenant_id && !isInternal(c));
  return open.map((c) => {
    if (c.status === "rejected") return { company: c, state: "skipped", why: ["rejected in HR"] };
    const name = nameKey(c.name);
    const pin = pinKey(c.kra_pin);
    const why = [];
    for (const k of known) {
      const by = [];
      if (pin && pinKey(k.pin) === pin) by.push("KRA PIN");
      if (name && k.names.some((n) => nameKey(n) === name)) by.push("name");
      if (by.length) why.push(`platform tenant ${k.platform_tenant_id} (HR company ${k.hr_company_id}): same ${by.join(" and ")}`);
    }
    for (const o of open) {
      if (o.id === c.id || o.status === "rejected") continue;
      const by = [];
      if (pin && pinKey(o.kra_pin) === pin) by.push("KRA PIN");
      if (name && nameKey(o.name) === name) by.push("name");
      if (by.length) why.push(`HR company ${o.id} "${o.name}" (also not on the platform): same ${by.join(" and ")}`);
    }
    return why.length ? { company: c, state: "needs_decision", why } : { company: c, state: "clean", why: [] };
  });
}

/** Registers one clean company. Resolves the platform tenant id. */
async function register(c, { store, platform }) {
  const created = c.created_at ? new Date(c.created_at).toISOString() : undefined;
  await platform.call("PUT", `/products/hr/organizations/${encodeURIComponent(c.id)}`,
    { name: c.name, ...(created ? { created_at: created } : {}), status: c.status, backfill: true }, TIMEOUT_MS);
  const slug = typeof c.slug === "string" && SLUG_RE.test(c.slug) ? c.slug : undefined;
  const t = await platform.call("PUT", `/products/hr/tenants/${encodeURIComponent(c.id)}`,
    { name: c.name, organization_local_id: c.id, ...(slug ? { slug } : {}), ...(created ? { created_at: created } : {}) }, TIMEOUT_MS);
  if (!t?.tenant_id || !UUID_RE.test(t.tenant_id)) throw new Error("the platform answered no tenant_id");
  await store.setPlatformTenant(c.id, t.tenant_id);
  return t.tenant_id;
}

async function reportPeople(companyId, { members, memberStore, platform }) {
  const company = await memberStore.company(companyId);
  return members.sendPlan(platform, company, await members.planCompany(memberStore, company));
}

/**
 * Whether the platform refused the link only because that platform company doesn't have HR switched on. The platform
 * has no code of its own for it (every 403 it sends is code "forbidden"), so its exact message is matched:
 *   figbloom-platform services/platform/src/app.ts, 'PUT /tenants/{id}/links/{module}' (line 901 at dev-staging
 *   0a26d58): if (!(await store.getModule(tx, id, module))) throw forbidden(`This account does not have ${module}`);
 * If the platform changes that message, this stops matching and the link fails (HR keeps nothing): the safe side.
 */
export const HR_NOT_SWITCHED_ON = "This account does not have hr";
export const hrNotSwitchedOn = (err) => err?.status === 403 && err?.code === "forbidden" && err?.message === HR_NOT_SWITCHED_ON;

const describe = (err) => `${err?.status ?? ""} ${err?.code ?? ""} ${err?.message || err}`.trim();

/**
 * The whole run. store: { companies(), setPlatformTenant(id, platformTenantId) }; members: platform_members.js;
 * memberStore: its store. Resolves the totals.
 */
export async function run({ apply, links = [], only = [], store, platform, members, memberStore, log = console.log }) {
  const totals = { unlinked: 0, clean: 0, needs_decision: 0, skipped: 0, left: 0, registered: 0, linked: 0, waiting_for_console: 0, failed: 0 };
  const companies = (await store.companies()).filter((c) => !isInternal(c));
  const byId = new Map(companies.map((c) => [c.id, c]));
  const known = await knownPlatformCompanies(companies, platform, log);
  const sorted = classify(companies, known);
  totals.unlinked = sorted.length;
  log(`${apply ? "Registering" : "Dry run (nothing is sent; add --apply to register)"}: ${companies.length} HR companies, ${known.length} already on the platform, ${sorted.length} not yet`);
  log("Compared with the companies HR is linked to and with each other: a product can't search the platform's other companies, so one another product registered without HR can't be seen here.");

  const linking = new Set(links.map((l) => l.hr));
  // --only: register just the clean companies named; every other clean one is left as it is (listed, not sent)
  const chosen = new Set(only);
  for (const id of chosen) if (!sorted.some((s) => s.company.id === id)) log(`--only ${id}: not an HR company waiting to be registered; nothing to do`);
  for (const s of sorted) {
    totals[s.state] += 1;
    const c = s.company;
    if (s.state === "needs_decision") {
      log(`NEEDS DECISION  ${c.id} "${c.name}" (${c.status})${linking.has(c.id) ? " (--link given)" : ""}`);
      for (const w of s.why) log(`    likely the same as ${w}`);
      continue;
    }
    if (s.state === "skipped") {
      log(`skipped         ${c.id} "${c.name}": ${s.why.join(", ")}`);
      continue;
    }
    if (linking.has(c.id)) {
      log(`clean           ${c.id} "${c.name}" (${c.status}): --link given, linked instead of registered`);
      continue;
    }
    if (chosen.size && !chosen.has(c.id)) {
      totals.left += 1;
      log(`clean           ${c.id} "${c.name}" (${c.status}): not in --only, left`);
      continue;
    }
    if (!ORG_STATUSES.includes(c.status)) {
      totals.failed += 1;
      log(`failed          ${c.id} "${c.name}": unknown HR status ${c.status}`);
      continue;
    }
    if (!apply) {
      log(`clean           ${c.id} "${c.name}" (${c.status}): would be registered`);
      continue;
    }
    try {
      const pt = await register(c, { store, platform });
      totals.registered += 1;
      const r = await reportPeople(c.id, { members, memberStore, platform });
      totals.failed += r.failed;
      log(`registered      ${c.id} "${c.name}" (${c.status}): platform tenant ${pt}; people sent ${r.sent}, skipped ${r.skipped}, failed ${r.failed}`);
    } catch (err) {
      totals.failed += 1;
      log(`failed          ${c.id} "${c.name}": ${describe(err)} (run it again)`);
    }
  }

  for (const l of links) {
    const c = byId.get(l.hr);
    if (!c) {
      totals.failed += 1;
      log(`--link ${l.hr}: no such HR company`);
      continue;
    }
    if (c.platform_tenant_id && c.platform_tenant_id !== l.platform) {
      totals.failed += 1;
      log(`--link ${l.hr}: "${c.name}" is already on platform tenant ${c.platform_tenant_id}; not changed`);
      continue;
    }
    if (!apply) {
      log(`--link ${l.hr} "${c.name}" -> platform tenant ${l.platform}: would be linked`);
      continue;
    }
    try {
      try {
        await platform.call("PUT", `/tenants/${encodeURIComponent(l.platform)}/links/hr`,
          { local_tenant_id: c.id, ...(typeof c.slug === "string" && SLUG_RE.test(c.slug) ? { local_slug: c.slug } : {}) }, TIMEOUT_MS);
      } catch (err) {
        // only "that platform company doesn't have HR": any other refusal (403 included) fails, and HR keeps nothing
        if (!hrNotSwitchedOn(err)) throw err;
        await store.setPlatformTenant(c.id, l.platform);
        totals.waiting_for_console += 1;
        log(`--link ${l.hr} "${c.name}" -> ${l.platform}: kept in HR, but that platform company doesn't have HR yet. Switch HR on for it in the console: the event that follows finishes the link with this company.`);
        continue;
      }
      await store.setPlatformTenant(c.id, l.platform);
      totals.linked += 1;
      const r = await reportPeople(c.id, { members, memberStore, platform });
      totals.failed += r.failed;
      log(`--link ${l.hr} "${c.name}" -> ${l.platform}: linked; people sent ${r.sent}, skipped ${r.skipped}, failed ${r.failed}`);
    } catch (err) {
      totals.failed += 1;
      log(`--link ${l.hr} "${c.name}": failed: ${describe(err)}`);
    }
  }

  log(`Done: ${totals.clean} clean, ${totals.needs_decision} need a decision, ${totals.skipped} skipped, ${totals.left} left (--only); registered ${totals.registered}, linked ${totals.linked}, waiting for the console ${totals.waiting_for_console}, failed ${totals.failed}`);
  return totals;
}

/** HR's companies (service role). */
export function supabaseCompanyStore(db, readAll) {
  const check = (what, { data, error }) => {
    if (error) throw new Error(`${what}: ${error.message || "failed"}`);
    return data;
  };
  return {
    async companies() {
      const tenants = await readAll(() => db.from("tenants").select("id, name, slug, plan, status, created_at, platform_tenant_id").order("created_at").order("id"), "tenants");
      const pins = await readAll(() => db.from("company_payroll_settings").select("tenant_id, employer_kra_pin").order("tenant_id"), "company_payroll_settings");
      const pinOf = new Map(pins.map((p) => [p.tenant_id, p.employer_kra_pin]));
      return tenants.map((t) => ({ ...t, kra_pin: pinOf.get(t.id) ?? null }));
    },
    /** Keeps the platform tenant, only where HR has none (or the same one). */
    async setPlatformTenant(id, platformTenantId) {
      const rows = check("tenants", await db.from("tenants").update({ platform_tenant_id: platformTenantId }).eq("id", id).is("platform_tenant_id", null).select("id"));
      if (rows?.length) return;
      const now = check("tenants", await db.from("tenants").select("platform_tenant_id").eq("id", id).maybeSingle());
      if (now?.platform_tenant_id !== platformTenantId) throw new Error(`HR company ${id} is already on another platform tenant`);
    },
  };
}

async function main() {
  dotenv.config({ path: process.env.ENV_FILE || ".env", quiet: true });
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.error) {
    if (args.error) console.error(args.error);
    console.log("Usage: node scripts/register-hr-companies-on-platform.mjs [--link <HR company id>=<platform tenant id>]... [--only <HR company id>]... [--apply]");
    process.exit(args.error ? 1 : 0);
  }
  const { admin } = await import("../admin_routes.js");
  if (!admin) throw new Error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");
  const members = await import("../platform_members.js");
  const { hrClient } = await import("../platform_events_routes.js");
  if (!hrClient.configured()) {
    console.error("Set PLATFORM_API_URL, PLATFORM_TOKEN_URL, PLATFORM_CLIENT_ID and PLATFORM_CLIENT_SECRET (also needed for the dry run, to read the linked companies' profiles).");
    process.exit(1);
  }
  const { readAll } = await import("../db_pages.js");
  const totals = await run({ ...args, store: supabaseCompanyStore(admin, readAll), platform: hrClient, members, memberStore: members.supabaseMemberStore() });
  process.exit(totals.failed ? 1 : 0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((err) => {
    console.error(`Stopped: ${describe(err)}`);
    process.exit(1);
  });
}
