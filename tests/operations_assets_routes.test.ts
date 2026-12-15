// @vitest-environment node
//
// "Assets this person still holds" on an exit (operations_assets_routes.js, ERP/HR_OPERATIONS_ASSETS_CONTRACT.md 5).
// A real gRPC server stands in for Operations' AssetService (from the same proto) and a fake HTTP server for Cognito's
// token endpoint; Supabase is mocked.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import express from 'express';
import grpc from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  users: [] as { id: string; email: string }[],
  tables: {} as Record<string, Row[]>,
}));

vi.mock('@supabase/supabase-js', () => {
  const table = (name: string) => {
    const filters: [string, unknown][] = [];
    const b: Record<string, unknown> = {
      select: () => b,
      eq: (k: string, v: unknown) => {
        filters.push([k, v]);
        return b;
      },
      maybeSingle: async () => ({ data: (state.tables[name] || []).find((r) => filters.every(([k, v]) => r[k] === v)) ?? null, error: null }),
    };
    return b;
  };
  const client = {
    auth: { getUser: async (token: string) => ({ data: { user: state.users.find((u) => u.id === token) ?? null }, error: null }) },
    from: (name: string) => table(name),
    rpc: async () => ({ data: null, error: null }),
  };
  return { createClient: () => client };
});

process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-key';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '99999999-9999-4999-8999-999999999999';
const PLATFORM_TENANT = '22222222-2222-4222-8222-222222222222';
const EXIT = '33333333-3333-4333-8333-333333333333';
const EMPLOYEE = '44444444-4444-4444-8444-444444444444';
const ADMIN_USER = 'admin-user';
const STAFF_USER = 'staff-user';

const calls: { holder: Row; auth: string; tenant: string }[] = [];
let tokenRequests = 0;
let linked = true;
let grpcServer: grpc.Server;
let tokenServer: Server;
let app: Server;
let base = '';
let mod: typeof import('../operations_assets_routes.js');

const asset = (id: string, extra: Row) => ({ id, source: 'hr', name: '', status: 'assigned', ...extra });

beforeAll(async () => {
  const def = protoLoader.loadSync(join(__dirname, '..', 'proto', 'figbloom', 'operations', 'v1', 'assets.proto'), { keepCase: true, defaults: true, oneofs: true });
  const svc = (grpc.loadPackageDefinition(def) as any).figbloom.operations.v1.AssetService;
  grpcServer = new grpc.Server();
  grpcServer.addService(svc.service, {
    ListAssets: (call: any, cb: any) => {
      const tenant = String(call.metadata.get('x-figbloom-tenant')[0] || '');
      calls.push({ holder: call.request.holder, auth: String(call.metadata.get('authorization')[0] || ''), tenant });
      if (!linked) return cb({ code: grpc.status.NOT_FOUND, details: 'no Operations company is linked to this platform tenant' });
      const h = call.request.holder || {};
      if (h.employee_id === EMPLOYEE) return cb(null, { assets: [asset('a1', { name: 'Laptop', asset_tag: 'LT-7' }), asset('a2', { name: 'Phone' })] });
      if (h.email === 'jane@example.co.ke') return cb(null, { assets: [asset('a2', { name: 'Phone' }), asset('a3', { source: 'fleet', name: 'Toyota Hilux', plate_number: 'KDA 123A', source_url: 'https://fleet.figbloom.org/vehicles/7' })] });
      cb(null, { assets: [] });
    },
    GetAsset: (_c: any, cb: any) => cb({ code: grpc.status.UNIMPLEMENTED }),
  });
  const port = await new Promise<number>((res, rej) => grpcServer.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) => (e ? rej(e) : res(p))));

  tokenServer = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      tokenRequests++;
      expect(new URLSearchParams(body).get('scope')).toBe('operations/assets.read');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ access_token: 'svc-token', expires_in: 3600 }));
    });
  });
  await new Promise<void>((r) => tokenServer.listen(0, '127.0.0.1', r));

  process.env.OPERATIONS_GRPC_ADDRESS = `127.0.0.1:${port}`;
  process.env.OPERATIONS_GRPC_INSECURE = '1';
  process.env.PLATFORM_TOKEN_URL = `http://127.0.0.1:${(tokenServer.address() as AddressInfo).port}/oauth2/token`;
  process.env.PLATFORM_CLIENT_ID = 'hr-service-client';
  process.env.PLATFORM_CLIENT_SECRET = 'hr-service-secret';

  mod = await import('../operations_assets_routes.js');
  const e = express();
  e.use('/api/operations-assets', mod.createOperationsAssetsRouter());
  app = e.listen(0, '127.0.0.1');
  await new Promise((r) => app.once('listening', r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}/api/operations-assets`;
});

afterAll(async () => {
  grpcServer.forceShutdown();
  await new Promise((r) => tokenServer.close(r));
  await new Promise((r) => app.close(r));
});

beforeEach(() => {
  calls.length = 0;
  tokenRequests = 0;
  linked = true;
  mod.resetForTests();
  state.users = [
    { id: ADMIN_USER, email: 'admin@example.co.ke' },
    { id: STAFF_USER, email: 'staff@example.co.ke' },
  ];
  state.tables = {
    user_profiles: [
      { user_id: ADMIN_USER, role: 'ADMIN', account_status: 'ACTIVE', tenant_id: TENANT, company_role_id: null, tenants: { status: 'active' } },
      { user_id: STAFF_USER, role: 'EMPLOYEE', account_status: 'ACTIVE', tenant_id: TENANT, company_role_id: null, tenants: { status: 'active' } },
    ],
    role_permissions: [{ tenant_id: TENANT, role_name: 'EMPLOYEE', permissions: ['my-hr'] }],
    employee_exits: [{ id: EXIT, tenant_id: TENANT, employee_number: 'E-001' }],
    employees: [{ id: EMPLOYEE, tenant_id: TENANT, 'Employee Number': 'E-001', 'Work Email': 'Jane@Example.co.ke' }],
    tenants: [{ id: TENANT, platform_tenant_id: PLATFORM_TENANT }],
  };
});

const get = (path: string, user = ADMIN_USER) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${user}` } });

describe('GET /exits/:exitId', () => {
  it('lists what the person holds in every product, by employee id and by e-mail, merged', async () => {
    const res = await get(`/exits/${EXIT}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.connected).toBe(true);
    expect(body.assets.map((a: Row) => a.id)).toEqual(['a3', 'a1', 'a2']); // fleet first, then hr by name
    expect(body.assets[0]).toMatchObject({ source: 'fleet', plate_number: 'KDA 123A', source_url: 'https://fleet.figbloom.org/vehicles/7' });
    expect(calls.map((c) => c.holder)).toEqual(expect.arrayContaining([{ employee_id: EMPLOYEE, holder: 'employee_id' }, { email: 'jane@example.co.ke', holder: 'email' }]));
    expect(calls.every((c) => c.auth === 'Bearer svc-token' && c.tenant === PLATFORM_TENANT)).toBe(true);
    expect(tokenRequests).toBe(1);
  });

  it('keeps the service token between requests', async () => {
    await get(`/exits/${EXIT}`);
    await get(`/exits/${EXIT}`);
    expect(tokenRequests).toBe(1);
  });

  it('says Operations is off when it is not linked to the company', async () => {
    linked = false;
    const body = await (await get(`/exits/${EXIT}`)).json();
    expect(body).toEqual({ connected: false, reason: 'operations_off' });
  });

  it('says so when the company has no platform tenant, without calling Operations', async () => {
    state.tables.tenants = [{ id: TENANT, platform_tenant_id: null }];
    const body = await (await get(`/exits/${EXIT}`)).json();
    expect(body).toEqual({ connected: false, reason: 'no_platform_tenant' });
    expect(calls).toHaveLength(0);
  });

  it('refuses someone who does not manage exits', async () => {
    expect((await get(`/exits/${EXIT}`, STAFF_USER)).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it("never reads another company's exit", async () => {
    state.tables.employee_exits = [{ id: EXIT, tenant_id: OTHER_TENANT, employee_number: 'E-001' }];
    expect((await get(`/exits/${EXIT}`)).status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  it('refuses a bad id and a missing session', async () => {
    expect((await get('/exits/not-a-uuid')).status).toBe(400);
    expect((await fetch(`${base}/exits/${EXIT}`)).status).toBe(401);
  });

  it('is a 502 when Operations cannot be reached', async () => {
    const saved = process.env.OPERATIONS_GRPC_ADDRESS;
    process.env.OPERATIONS_GRPC_ADDRESS = '127.0.0.1:9';
    try {
      const res = await get(`/exits/${EXIT}`);
      expect(res.status).toBe(502);
      expect((await res.json()).code).toBe('operations_unavailable');
    } finally {
      process.env.OPERATIONS_GRPC_ADDRESS = saved;
    }
  });
});
