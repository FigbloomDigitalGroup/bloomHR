// The scan worker: checks every file uploaded to storage before anyone but its uploader can open it
// (supabase/migrations/20261216100000_upload_safety.sql queues them and holds them back meanwhile).
//
// For each queued file it checks that the name, size and bytes are what the bucket accepts (upload_rules.js), then asks
// ClamAV (clamd.js) about malware. A file that fails is moved to the private quarantine bucket. A file stored before
// scanning began that only breaks the new type rules is flagged, not moved. If ClamAV can't be reached the file waits
// and is tried again later; it is never passed unscanned.
//
// It runs in the always-on AWS backend (api_server.js) when CLAMD_HOST is set, never in Vercel's short-lived function.
// Lines starting "[file-scan] blocked" and "[file-scan] error" raise CloudWatch alarms (figbloomHR-platform).
import { ClamdUnavailable, scanBytes } from "./clamd.js";
import { storedFileProblem } from "./upload_rules.js";

const QUARANTINE = "quarantine";
const BATCH = 5;
const IDLE_MS = 5_000;
// finish_file_scan gives up after this many tries
const MAX_ATTEMPTS = 5;

/**
 * Scans one claimed file and records the result. `row` is a file_scans row from claim_file_scans. Returns the status
 * recorded: clean, blocked, flagged, retry or gone.
 */
export async function scanOne(admin, row, { scan, log = console }) {
  const where = `bucket=${row.bucket_id} path=${row.object_name}`;
  const finish = async (status, reason) => {
    const { error } = await admin.rpc("finish_file_scan", {
      p_bucket: row.bucket_id,
      p_name: row.object_name,
      p_generation: row.generation,
      p_status: status,
      p_reason: reason ?? null,
    });
    if (error) throw error;
  };
  // try again later; after the last try the file stays held back as an error, which raises an alarm
  const retry = async (why) => {
    log.warn(`[file-scan] ${why} ${where}`);
    await finish("retry", why);
    if (row.attempts >= MAX_ATTEMPTS) log.error(`[file-scan] error ${where}: gave up after ${row.attempts} tries: ${why}`);
    return "retry";
  };

  const { data, error } = await admin.storage.from(row.bucket_id).download(row.object_name);
  if (error || !data) {
    if (await stillStored(admin, row)) return retry(`could not read the file (${error?.message ?? "no data"})`);
    // removed before its scan: the delete trigger has already dropped its row, or will
    return "gone";
  }
  const bytes = Buffer.from(await data.arrayBuffer());

  const problem = storedFileProblem(row.bucket_id, row.object_name, bytes);
  // a new file that breaks the rules is blocked without asking ClamAV; everything else is scanned
  let reason = row.gate ? problem : null;
  if (!reason) {
    try {
      const result = await scan(bytes);
      if (!result.clean) reason = `malware found: ${result.signature}`;
    } catch (err) {
      if (!(err instanceof ClamdUnavailable)) throw err;
      return retry(`could not scan: ${err.message}`);
    }
  }

  if (!reason && problem) {
    // stored before these rules and free of malware: keep it, so nothing people rely on disappears, but say so
    log.warn(`[file-scan] flagged ${where}: ${problem}`);
    await finish("flagged", problem);
    return "flagged";
  }
  if (!reason) {
    await finish("clean");
    return "clean";
  }

  // Keep a copy where only the service can reach it, record why, then remove the original. Recorded first: the
  // original is held back from then on even if removing it fails.
  const copy = await admin.storage.from(QUARANTINE).upload(`${row.bucket_id}/${row.object_name}`, bytes, {
    contentType: "application/octet-stream",
    upsert: true,
  });
  if (copy.error) return retry(`could not move the file to quarantine (${copy.error.message})`);
  await finish("blocked", reason);
  const removed = await admin.storage.from(row.bucket_id).remove([row.object_name]);
  if (removed.error) log.warn(`[file-scan] could not remove ${where} (it is held back): ${removed.error.message}`);
  log.error(`[file-scan] blocked ${where} owner=${row.owner ?? "-"}: ${reason}`);
  return "blocked";
}

// whether the object is still there (a failed download can be a passing error or a file already removed)
async function stillStored(admin, row) {
  const slash = row.object_name.lastIndexOf("/");
  const folder = slash < 0 ? "" : row.object_name.slice(0, slash);
  const name = row.object_name.slice(slash + 1);
  const { data, error } = await admin.storage.from(row.bucket_id).list(folder, { search: name, limit: 100 });
  if (error) return true; // can't tell: try again later rather than forget it
  return (data ?? []).some((o) => o.name === name);
}

/** Claims and scans one batch. Returns how many files it handled. */
export async function scanBatch(admin, options) {
  const { data, error } = await admin.rpc("claim_file_scans", { p_limit: BATCH });
  if (error) throw error;
  const rows = data ?? [];
  for (const row of rows) {
    try {
      await scanOne(admin, row, options);
    } catch (err) {
      // the claim runs out after 10 minutes and the file is tried again
      (options.log ?? console).error(`[file-scan] failed bucket=${row.bucket_id} path=${row.object_name}: ${err?.message ?? err}`);
    }
  }
  return rows.length;
}

/**
 * Starts the worker: works through the queue, then checks again every few seconds. Returns a function that stops it.
 */
export function startFileScanner(admin, { host, port = 3310, log = console } = {}) {
  if (!admin || !host) throw new Error("The file scanner needs the service client and CLAMD_HOST");
  let stopped = false;
  let timer = null;
  const options = { scan: (bytes) => scanBytes(bytes, { host, port }), log };

  const tick = async () => {
    if (stopped) return;
    let handled = 0;
    try {
      handled = await scanBatch(admin, options);
    } catch (err) {
      log.error(`[file-scan] failed to read the queue: ${err?.message ?? err}`);
    }
    if (!stopped) timer = setTimeout(tick, handled > 0 ? 0 : IDLE_MS);
  };

  log.log(`[file-scan] started, ClamAV at ${host}:${port}`);
  timer = setTimeout(tick, 0);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
