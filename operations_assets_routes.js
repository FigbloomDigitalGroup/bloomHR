// operations_assets_routes.js: "Assets this person still holds" on an exit (ERP/HR_OPERATIONS_ASSETS_CONTRACT.md
// section 5), the first caller of Operations' gRPC AssetService.
//
//   exit page --(Supabase session)--> GET /api/operations-assets/exits/:exitId
//             --(client credentials, scope operations/assets.read)--> Cognito /oauth2/token
//             --(gRPC ListAssets, x-figbloom-tenant)--> operations-grpc.<env>.figbloom.org
//
// Operations holds the company's assets from every product (HR's own, Fleet's vehicles, Operations' own), so one
// lookup answers for all of them. The person is looked up twice, by HR employee id and by work e-mail (a Fleet driver
// has no HR id), and the two answers merged by asset id.
//
// The caller must manage exits (the employees or hr-lifecycle module, as public.manages_exits()), and only ever sees
// their own company's exits: the exit, the employee and the platform tenant are all read for caller.tenantId.
//
// Answers 200 { connected: false, reason } when the company can't be asked (no platform tenant, Operations not switched
// on for it, or the lookup not configured here), so the exit page shows a quiet note instead of an error. Operations
// being down is a 502 operations_unavailable.
//
// Settings: OPERATIONS_GRPC_ADDRESS (host:port, e.g. operations-grpc.figbloom.org:443; TLS unless
// OPERATIONS_GRPC_INSECURE=1, for local tests), and the HR service client's PLATFORM_TOKEN_URL, PLATFORM_CLIENT_ID and
// PLATFORM_CLIENT_SECRET (platform_client.js). The secret and the token are never logged nor sent back.
import express from "express";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import grpc from "@grpc/grpc-js";
import protoLoader from "@grpc/proto-loader";
import { admin, authenticate, callerHasModule, HttpError } from "./admin_routes.js";

export const SCOPE = "operations/assets.read";
export const EXIT_MODULES = ["employees", "hr-lifecycle"];
export const DEADLINE_MS = 8 * 1000;
const PAGE_SIZE = 100;
const MAX_PAGES = 5; // 500 assets for one person: more than anyone holds
const TOKEN_MARGIN_MS = 60 * 1000;
const TAG = "[operations/assets]";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROTO = join(dirname(fileURLToPath(import.meta.url)), "proto", "figbloom", "operations", "v1", "assets.proto");

const read = (name) => String(process.env[name] || "").trim();

class OpsError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const unavailable = (message = "Figbloom Operations didn't answer. Try again.") => new OpsError(502, "operations_unavailable", message);

function settings() {
  const address = read("OPERATIONS_GRPC_ADDRESS");
  const tokenUrl = read("PLATFORM_TOKEN_URL");
  const clientId = read("PLATFORM_CLIENT_ID");
  const clientSecret = read("PLATFORM_CLIENT_SECRET");
  if (!address || !tokenUrl || !clientId || !clientSecret) return null;
  return { address, tokenUrl, clientId, clientSecret, insecure: read("OPERATIONS_GRPC_INSECURE") === "1" };
}

// ---- the service token (one at a time, kept until a minute before it expires) ----
let cached = null; // { key, token, expiresAt }
let pending = null; // { key, promise }

export function resetForTests() {
  cached = null;
  pending = null;
  clients.clear();
}

async function requestToken(s) {
  let response;
  let payload;
  try {
    response = await fetch(s.tokenUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${s.clientId}:${s.clientSecret}`).toString("base64")}`,
      },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: SCOPE }).toString(),
      signal: AbortSignal.timeout(DEADLINE_MS),
    });
    payload = await response.json().catch(() => null);
  } catch (err) {
    console.error(TAG, "token request", err?.name === "TimeoutError" ? "timed out" : `failed (${err?.name || "error"})`);
    throw unavailable("Figbloom HR couldn't sign in to Figbloom Operations. Try again.");
  }
  if (!response.ok || typeof payload?.access_token !== "string" || !payload.access_token) {
    console.error(TAG, "token request refused", response.status); // the status only: the answer may echo the client
    throw unavailable("Figbloom HR couldn't sign in to Figbloom Operations. Check its settings.");
  }
  const seconds = Number(payload.expires_in) > 0 ? Number(payload.expires_in) : 3600;
  return { token: payload.access_token, expiresAt: Date.now() + seconds * 1000 };
}

async function token(s) {
  const key = `${s.tokenUrl}|${s.clientId}`;
  if (cached && cached.key === key && Date.now() < cached.expiresAt - TOKEN_MARGIN_MS) return cached.token;
  if (!pending || pending.key !== key) {
    const promise = requestToken(s).then(
      (t) => {
        cached = { key, ...t };
        if (pending?.promise === promise) pending = null;
        return t.token;
      },
      (err) => {
        if (pending?.promise === promise) pending = null;
        throw err;
      }
    );
    pending = { key, promise };
  }
  return pending.promise;
}

// ---- the gRPC client ----
let AssetService = null;
const clients = new Map(); // address|insecure -> client

function client(s) {
  if (!AssetService) {
    const def = protoLoader.loadSync(PROTO, { keepCase: true, longs: String, enums: String, defaults: true, oneofs: true });
    AssetService = grpc.loadPackageDefinition(def).figbloom.operations.v1.AssetService;
  }
  const key = `${s.address}|${s.insecure}`;
  if (!clients.has(key)) {
    const creds = s.insecure ? grpc.credentials.createInsecure() : grpc.credentials.createSsl();
    clients.set(key, new AssetService(s.address, creds));
  }
  return clients.get(key);
}

function listOnce(s, bearer, tenant, request) {
  return new Promise((resolve, reject) => {
    const md = new grpc.Metadata();
    md.set("authorization", `Bearer ${bearer}`);
    md.set("x-figbloom-tenant", tenant);
    client(s).ListAssets(request, md, { deadline: Date.now() + DEADLINE_MS }, (err, res) => (err ? reject(err) : resolve(res)));
  });
}

/** Every asset one holder has (up to MAX_PAGES pages); null when Operations isn't linked to this tenant. */
async function listHeld(s, tenant, holder, retried = false) {
  const bearer = await token(s);
  const assets = [];
  let pageToken = "";
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await listOnce(s, bearer, tenant, { holder, page_size: PAGE_SIZE, page_token: pageToken });
      assets.push(...(res?.assets || []));
      pageToken = res?.next_page_token || "";
      if (!pageToken) break;
    }
  } catch (err) {
    if (err?.code === grpc.status.NOT_FOUND) return null;
    if (err?.code === grpc.status.UNAUTHENTICATED && !retried) {
      cached = null;
      return listHeld(s, tenant, holder, true);
    }
    // the code and method only: never the metadata (it carries the token)
    console.error(TAG, "ListAssets", err?.code !== undefined ? `failed (grpc ${err.code})` : `failed (${err?.name || "error"})`);
    if (err?.code === grpc.status.UNAUTHENTICATED || err?.code === grpc.status.PERMISSION_DENIED) {
      throw unavailable("Figbloom Operations refused Figbloom HR's connection. Check its settings.");
    }
    throw unavailable();
  }
  return assets;
}

/** What the exit page shows for one asset. */
export function shapeAsset(a) {
  return {
    id: a.id,
    source: a.source || "",
    name: a.name || "",
    asset_tag: a.asset_tag || "",
    category: a.category || "",
    serial_number: a.serial_number || "",
    plate_number: a.plate_number || "",
    status: a.status || "",
    condition: a.condition || "",
    assigned_at: a.holder?.assigned_at || "",
    source_url: a.source_url || a.hr_url || "",
    purchase_cost: a.purchase_cost || "",
    currency: a.currency || "",
  };
}

/**
 * The assets a person holds, from Operations: by employee id and by e-mail, merged by asset id. Resolves
 * { connected: true, assets } or { connected: false, reason }.
 */
export async function assetsHeldBy({ platformTenantId, employeeId, email }) {
  const s = settings();
  if (!s) return { connected: false, reason: "not_configured" };
  if (!platformTenantId) return { connected: false, reason: "no_platform_tenant" };
  const holders = [];
  if (employeeId && UUID_RE.test(employeeId)) holders.push({ employee_id: employeeId });
  if (email) holders.push({ email });
  if (!holders.length) return { connected: true, assets: [] };
  const lists = await Promise.all(holders.map((h) => listHeld(s, platformTenantId, h)));
  if (lists.some((l) => l === null)) return { connected: false, reason: "operations_off" };
  const byId = new Map();
  for (const a of lists.flat()) if (a?.id && !byId.has(a.id)) byId.set(a.id, shapeAsset(a));
  const assets = [...byId.values()].sort((x, y) => x.source.localeCompare(y.source) || x.name.localeCompare(y.name));
  return { connected: true, assets };
}

export function createOperationsAssetsRouter() {
  const router = express.Router();
  router.get("/exits/:exitId", async (req, res) => {
    try {
      if (!admin) throw new HttpError(500, "Admin API is not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)");
      const caller = await authenticate(req);
      if (!(await callerHasModule(caller, EXIT_MODULES))) throw new HttpError(403, "Forbidden");
      const exitId = String(req.params.exitId || "");
      if (!UUID_RE.test(exitId)) throw new HttpError(400, "exitId must be a uuid");

      const { data: exit, error: exitError } = await admin
        .from("employee_exits")
        .select("id, employee_number")
        .eq("id", exitId)
        .eq("tenant_id", caller.tenantId)
        .maybeSingle();
      if (exitError) throw exitError;
      if (!exit) throw new HttpError(404, "Exit not found");

      const [{ data: employee, error: empError }, { data: tenant, error: tenantError }] = await Promise.all([
        admin
          .from("employees")
          .select('id, "Work Email"')
          .eq("tenant_id", caller.tenantId)
          .eq("Employee Number", exit.employee_number)
          .maybeSingle(),
        admin.from("tenants").select("platform_tenant_id").eq("id", caller.tenantId).maybeSingle(),
      ]);
      if (empError) throw empError;
      if (tenantError) throw tenantError;

      const email = String(employee?.["Work Email"] || "").trim().toLowerCase();
      const result = await assetsHeldBy({ platformTenantId: tenant?.platform_tenant_id || "", employeeId: employee?.id || "", email });
      res.json(result);
    } catch (err) {
      if (err instanceof OpsError) return res.status(err.status).json({ error: err.message, code: err.code });
      const status = err instanceof HttpError ? err.status : 500;
      if (status >= 500) console.error(TAG, err?.message || err);
      res.status(status).json({ error: status >= 500 ? "Could not load the assets" : err.message });
    }
  });
  return router;
}
