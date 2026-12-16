// api_server.js: the backend Vercel serves from api/index.js (admin, email, SMS, ...), as an always-on server for the
// AWS host (figbloom-platform, HrBackend stack). Like api/index.js it leaves out M-Pesa and the payroll payment workers;
// safaricom.js is the full backend with those.
import express from "express";
import { buildApp } from "./app.js";
import { admin } from "./admin_routes.js";
import { startFileScanner } from "./file_scanner.js";

const server = express();

// The load balancer's health check. Outside /api so it never reaches the app's routes, and it touches nothing else:
// a slow database must not make the host look dead.
server.get("/healthz", (_req, res) => res.json({ status: "ok" }));

server.use(buildApp());

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`API server running on port ${PORT}`);
});

// The upload scan worker (file_scanner.js), only where ClamAV runs alongside (the AWS host sets CLAMD_HOST). Without
// it, uploaded files stay held back for everyone but their uploader, so say so loudly.
if (process.env.CLAMD_HOST && admin) {
  startFileScanner(admin, { host: process.env.CLAMD_HOST, port: Number(process.env.CLAMD_PORT) || 3310 });
} else {
  console.warn("[file-scan] not started: CLAMD_HOST or the Supabase service key is not set, so uploads are not scanned");
}
