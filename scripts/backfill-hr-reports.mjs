// One-off backfill of HR's figures for the ERP portal's Reports page (ERP/REPORTS_PLATFORM_CONTRACT.md "When to send"):
// up to 24 past months for every company linked to the Figbloom platform, closed and complete, then the previous and
// the current month as the nightly run sends them. hr_reports.js explains the figures and how they are sent.
//
//   ENV_FILE=.env.production node scripts/backfill-hr-reports.mjs                      dry run: counts what would be sent
//   ENV_FILE=.env.production node scripts/backfill-hr-reports.mjs --apply              sends it
//   ... --months <1-24>                                                                fewer past months (default 24)
//   ... --tenant <HR company id>                                                       one company only
//
// Needs the backend's settings: SUPABASE_URL (or VITE_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY for the database
// (with migration 20261217100000_hr_reports_publisher.sql applied), and PLATFORM_API_URL, PLATFORM_TOKEN_URL,
// PLATFORM_CLIENT_ID, PLATFORM_CLIENT_SECRET (the "hr" service client) for --apply. It does not need
// HR_REPORTS_PUBLISH_ENABLED: it is run by hand.
//
// Safe to run again: a figure already sent and unchanged is not sent again, a changed one goes as its next revision,
// one still pending is sent again as it is. The months before a company's first figures are left out. It prints
// company ids and counts, never the figures. Exit code 1 when anything was refused or not sent (run it again, or read
// hr_report_observations.last_error).
import dotenv from "dotenv";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseArgs(argv) {
  const args = { apply: false, tenant: null, months: 24, help: false, error: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--apply") args.apply = true;
    else if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--tenant") {
      args.tenant = argv[i + 1] ?? null;
      i += 1;
      if (!UUID_RE.test(String(args.tenant))) args.error = "--tenant needs an HR company id (a UUID)";
    } else if (a === "--months") {
      args.months = Number(argv[i + 1]);
      i += 1;
      if (!Number.isInteger(args.months) || args.months < 1 || args.months > 24) args.error = "--months needs a whole number from 1 to 24";
    } else args.error = `unknown option ${a}`;
  }
  return args;
}

/** The backfill. reports is hr_reports.js; store and platform as there. Resolves the totals. */
export async function run({ apply, tenant, months, store, platform, reports, now = new Date(), log = console.log }) {
  const close = reports.closeDay();
  const plan = () => [...reports.backfillMonths(now, months), ...reports.dailyMonths(now, close)];
  log(`${apply ? "Sending" : "Dry run (nothing is sent; add --apply to send)"}: ${months} past month(s) and the current one`);
  const lines = [];
  const totals = await reports.publishAll({
    store, platform, apply, now, tenant, skipLeadingEmpty: true, months: plan,
    log: { error: (...a) => lines.push(a.join(" ")) },
  });
  for (const l of lines) log(`  ${l}`);
  log(
    apply
      ? `Done: ${totals.companies} compan${totals.companies === 1 ? "y" : "ies"}, ${totals.sent} sent, ${totals.unchanged} unchanged, ${totals.refused} refused, ${totals.failed} not sent${totals.notLinked ? ` (${totals.notLinked} compan${totals.notLinked === 1 ? "y" : "ies"} not accepted by the platform)` : ""}`
      : `Would send ${totals.new} new and ${totals.resend} pending observation(s) for ${totals.companies} linked compan${totals.companies === 1 ? "y" : "ies"}; ${totals.unchanged} unchanged`
  );
  return totals;
}

async function main() {
  dotenv.config({ path: process.env.ENV_FILE || ".env", quiet: true });
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.error) {
    if (args.error) console.error(args.error);
    console.log("Usage: node scripts/backfill-hr-reports.mjs [--months <1-24>] [--tenant <HR company id>] [--apply]");
    process.exit(args.error ? 1 : 0);
  }
  const reports = await import("../hr_reports.js");
  const { admin } = await import("../admin_routes.js");
  const { hrClient } = await import("../platform_events_routes.js");
  if (!admin) {
    console.error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
    process.exit(1);
  }
  if (args.apply && !hrClient.configured()) {
    console.error("Set PLATFORM_API_URL, PLATFORM_TOKEN_URL, PLATFORM_CLIENT_ID and PLATFORM_CLIENT_SECRET to send.");
    process.exit(1);
  }
  const totals = await run({ ...args, store: reports.supabaseReportStore(admin), platform: hrClient, reports });
  process.exit(totals.failed || totals.refused ? 1 : 0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((err) => {
    console.error(`Stopped: ${err?.status ?? ""} ${err?.code ?? ""} ${err?.message || err}`.trim());
    process.exit(1);
  });
}
