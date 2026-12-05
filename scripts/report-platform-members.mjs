// One-off backfill: tells the Figbloom platform who is already in each HR company that is linked to a platform tenant
// (ERP/PORTAL_CONTRACT.md 4.2), so the ERP portal can list those companies for their people. platform_members.js
// explains who counts (a login with a Figbloom account) and what is sent.
//
//   ENV_FILE=.env.staging node scripts/report-platform-members.mjs                  dry run: prints what would be sent
//   ENV_FILE=.env.staging node scripts/report-platform-members.mjs --apply          sends it
//   ... --tenant <HR company id>                                                     one company only
//
// Needs the backend's settings: SUPABASE_URL (or VITE_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY for the database,
// and PLATFORM_API_URL, PLATFORM_TOKEN_URL, PLATFORM_CLIENT_ID, PLATFORM_CLIENT_SECRET (the "hr" service client) for
// --apply. It does not need PLATFORM_MEMBERS_ENABLED: it is run by hand.
//
// It also sends the removals the database kept (platform_member_removals: people deleted from a linked company whose
// "removed" report hasn't reached the platform yet).
//
// Safe to run again at any time: the platform's route is an upsert, so a second run changes nothing; a person whose
// report failed is simply sent again. It prints company and login IDs and counts, never emails, subs or secrets.
// Exit code 1 when any report failed (run it again).
import dotenv from "dotenv";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseArgs(argv) {
  const args = { apply: false, tenant: null, help: false, error: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--apply") args.apply = true;
    else if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--tenant") {
      args.tenant = argv[i + 1] ?? null;
      i += 1;
      if (!UUID_RE.test(String(args.tenant))) args.error = "--tenant needs an HR company id (a UUID)";
    } else args.error = `unknown option ${a}`;
  }
  return args;
}

/**
 * The backfill. store and platform as in platform_members.js; log prints a line. Resolves the totals
 * { companies, sent, skipped, failed, planned }.
 */
export async function run({ apply, tenant, store, platform, members, log = console.log }) {
  const companies = tenant ? [await store.company(tenant)].filter(Boolean) : await store.linkedCompanies();
  if (tenant && !companies.length) throw new Error(`No HR company ${tenant}`);
  const totals = { companies: 0, planned: 0, sent: 0, skipped: 0, failed: 0 };
  log(`${apply ? "Sending" : "Dry run (nothing is sent; add --apply to send)"}: ${companies.length} compan${companies.length === 1 ? "y" : "ies"}`);
  for (const company of companies) {
    if (!company.platform_tenant_id) {
      log(`- company ${company.id}: not linked to a platform tenant, skipped`);
      continue;
    }
    totals.companies += 1;
    const plan = await members.planCompany(store, company);
    const send = plan.filter((p) => !p.skip);
    const active = send.filter((p) => p.body.status === "active");
    totals.planned += send.length;
    log(`- company ${company.id} (platform tenant ${company.platform_tenant_id}): ${active.length} active (${active.filter((p) => p.body.is_admin).length} admin), ${send.length - active.length} removed, ${plan.length - send.length} without a Figbloom account yet`);
    for (const p of plan) log(`    login ${p.user_id}: ${p.skip ? `skip (${p.skip})` : `${p.body.status}${p.body.is_admin ? ", admin" : ""}`}`);
    const removals = await store.pendingRemovals({ tenantId: company.id });
    if (removals.length) log(`    ${removals.length} removal(s) kept from earlier: ${removals.map((r) => `login ${r.user_id}`).join(", ")}`);
    if (!apply) {
      totals.skipped += plan.length - send.length;
      totals.planned += removals.length;
      continue;
    }
    const r = await members.sendPlan(platform, company, plan);
    totals.sent += r.sent;
    totals.skipped += r.skipped;
    totals.failed += r.failed;
    for (const e of r.errors) log(`    login ${e.user_id}: ${e.outcome}`);
    log(`  sent ${r.sent}, skipped ${r.skipped}, failed ${r.failed}`);
    if (removals.length) {
      const k = await members.sendRemovals({ tenantId: company.id, store, platform });
      totals.sent += k.sent;
      totals.skipped += k.skipped + k.dropped + k.waiting;
      totals.failed += k.failed;
      log(`  removals: sent ${k.sent}, skipped ${k.skipped}, dropped ${k.dropped} (back in the company or company gone), kept until the platform links the company ${k.waiting}, failed ${k.failed}`);
    }
  }
  log(apply
    ? `Done: ${totals.sent} sent, ${totals.skipped} skipped, ${totals.failed} failed${totals.failed ? " (run it again to send those)" : ""}`
    : `Would send ${totals.planned} report(s) for ${totals.companies} linked compan${totals.companies === 1 ? "y" : "ies"}; ${totals.skipped} login(s) skipped`);
  return totals;
}

async function main() {
  dotenv.config({ path: process.env.ENV_FILE || ".env", quiet: true });
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.error) {
    if (args.error) console.error(args.error);
    console.log("Usage: node scripts/report-platform-members.mjs [--tenant <HR company id>] [--apply]");
    process.exit(args.error ? 1 : 0);
  }
  const members = await import("../platform_members.js");
  const { hrClient } = await import("../platform_events_routes.js");
  if (args.apply && !hrClient.configured()) {
    console.error("Set PLATFORM_API_URL, PLATFORM_TOKEN_URL, PLATFORM_CLIENT_ID and PLATFORM_CLIENT_SECRET to send.");
    process.exit(1);
  }
  const totals = await run({ ...args, store: members.supabaseMemberStore(), platform: hrClient, members });
  process.exit(totals.failed ? 1 : 0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((err) => {
    console.error(`Stopped: ${err?.status ?? ""} ${err?.code ?? ""} ${err?.message || err}`.trim());
    process.exit(1);
  });
}
