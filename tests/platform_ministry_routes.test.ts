// @vitest-environment node
//
// Figbloom Ministry's organisations in the console (platform_ministry_routes.js). The caller is a signed-in platform
// admin whose console role allows the action. The list is Ministry's summaries (GET /api/platform/organizations, shared
// secret in x-platform-secret) joined to the platform's ministry organisations; creating goes to Ministry's POST
// /api/platform/organizations with the staff member's email as requestedBy; approving, rejecting, suspending and
// reactivating go to the platform's POST /organizations/{id}/status. Ministry's API, Cognito's token endpoint and the
// platform API are one fake HTTP server here.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  authUsers: [] as { id: string; email: string | null }[],
  platform_admins: [] as Row[],
}));

vi.mock('@supabase/supabase-js', () => {
  const table = (name: 'platform_admins') => {
    const filters: [string, unknown][] = [];
    const b: Record<string, unknown> = {
      select: () => b,
      eq: (k: string, v: unknown) => {
        filters.push([k, v]);
        return b;
      },
      maybeSingle: async () => ({ data: state[name].find((r) => filters.every(([k, v]) => r[k] === v)) ?? null, error: null }),
    };
    return b;
  };
  const client = {
    auth: { getUser: async (token: string) => ({ data: { user: state.authUsers.find((u) => u.id === token) ?? null }, error: null }) },
    from: (name: string) => table(name as 'platform_admins'),
  };
  return { createClient: () => client };
});

process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-key';

const MIN_SECRET = 'ministry-console-secret-0123456789abcdefgh';
const CLIENT_ID = '24bd770dufp2irb5m5tia1nr88';
const CLIENT_SECRET = 'console-client-secret-0123456789abcdefghijkl';
const T_ACTIVE = 'aaaaaaaa-0000-4000-8000-000000000001';
const T_PENDING = 'aaaaaaaa-0000-4000-8000-000000000002';
const T_FRESH = 'aaaaaaaa-0000-4000-8000-000000000003';
const P_ACTIVE = '11111111-1111-4111-8111-111111111111';
const P_PENDING = '22222222-2222-4222-8222-222222222222';
const P_ORPHAN = '44444444-4444-4444-8444-444444444444';

const summary = (id: string, name: string, extra: Row = {}) => ({
  id, name, status: 'active', created_at: '2026-12-01T08:00:00Z',
  platform_organization_id: null, platform_tenant_id: null, registered_at: null, registration_pending: false,
  counts: { churches: 12, leaders: 30, disciples: 400, baptisms: 25, missionaries: 4, active_field_phones: 6, records_awaiting_approval: 3 },
  last_sync_at: '2026-12-14T09:00:00Z',
  // something Ministry might add that must never reach the browser
  internal_note: 'never shown',
  ...extra,
});
const org = (id: string, status: string, localId: string, extra: Row = {}) => ({
  id, name: `Org ${localId}`, status, status_reason: null, owner_email: null, created_at: '2026-12-01T08:00:00Z',
  links: [{ module: 'ministry', local_organization_id: localId }], tenant_count: 1, tenants: [],
  ...extra,
});

const fake = {
  minCalls: [] as { method: string; path: string; headers: IncomingMessage['headers']; body: Row | null }[],
  apiCalls: [] as { method: string; path: string; body: Row }[],
  organizations: [] as Row[],
  orgs: [] as Row[],
  minOverride: null as null | ((method: string, path: string) => { status: number; json?: unknown; delayMs?: number } | null),
};
let fakeServer: Server;
let fakeUrl: string;
let server: Server;
let base: string;
let slowBase: string;
let groups: typeof import('../platform_school_groups_routes.js');
const logs: string[] = [];

beforeAll(async () => {
  fakeServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const reply = (status: number, json: unknown, delayMs = 0) =>
        setTimeout(() => {
          if (res.destroyed) return;
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(json));
        }, delayMs);
      if (req.url?.startsWith('/min/api/platform/')) {
        const body = raw ? JSON.parse(raw) : null;
        fake.minCalls.push({ method: req.method || '', path: req.url, headers: req.headers, body });
        if (req.headers['x-platform-secret'] !== MIN_SECRET) return reply(401, { error: { code: 'UNAUTHENTICATED', message: 'no' } });
        const o = fake.minOverride?.(req.method || '', req.url);
        if (o) return reply(o.status, o.json, o.delayMs);
        const path = req.url.slice('/min/api/platform'.length);
        if (req.method === 'GET' && path === '/organizations') return reply(200, { organizations: fake.organizations });
        if (req.method === 'POST' && path === '/organizations') {
          if (fake.organizations.some((x) => x.name === body.name)) {
            return reply(409, { error: { code: 'DUPLICATE_NAME', message: 'An organisation with that name exists', details: [{ field: 'name', message: 'Already taken' }] } });
          }
          const created = summary(T_FRESH, body.name, { counts: {}, last_sync_at: null, registration_pending: true });
          fake.organizations.push(created);
          return reply(201, { organization: created, directorPending: true });
        }
        return reply(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
      }
      if (req.url === '/oauth2/token') return reply(200, { access_token: 'tok-1', expires_in: 3600 });
      const body = raw ? JSON.parse(raw) : {};
      fake.apiCalls.push({ method: req.method || '', path: req.url || '', body });
      if (req.method === 'GET' && req.url?.startsWith('/organizations?')) {
        const url = new URL(req.url, 'http://x');
        const limit = Number(url.searchParams.get('limit'));
        const offset = Number(url.searchParams.get('offset'));
        return reply(200, { organizations: fake.orgs.slice(offset, offset + limit) });
      }
      const m = req.url?.match(/^\/organizations\/([^/]+)\/status$/);
      if (req.method === 'POST' && m) {
        const found = fake.orgs.find((x) => x.id === m[1]);
        if (!found) return reply(404, { error: { code: 'organization_not_found', message: 'No such organisation' } });
        found.status = body.status;
        found.status_reason = body.reason ?? null;
        return reply(200, { organization: { ...found, links: undefined } });
      }
      return reply(404, { error: { code: 'not_found', message: 'Not found' } });
    });
  });
  await new Promise<void>((resolve) => fakeServer.listen(0, resolve));
  fakeUrl = `http://127.0.0.1:${(fakeServer.address() as AddressInfo).port}`;

  const express = (await import('express')).default;
  const mod = await import('../platform_ministry_routes.js');
  groups = await import('../platform_school_groups_routes.js');
  const app = express();
  app.use(express.json());
  app.use('/api/platform/ministry', mod.default);
  app.use('/slow/ministry', mod.createMinistryRouter({ timeoutMs: 150, createTimeoutMs: 150 }));
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `${root}/api/platform/ministry`;
  slowBase = `${root}/slow/ministry`;
});
afterAll(() => {
  server.close();
  fakeServer.closeAllConnections();
  fakeServer.close();
});

beforeEach(() => {
  state.authUsers = [
    { id: 'own', email: 'own@figbloom.org' },
    { id: 'adm', email: 'adm@figbloom.org' },
    { id: 'sup', email: 'sup@figbloom.org' },
    { id: 'view', email: 'view@figbloom.org' },
    { id: 'stranger', email: 'x@a.co' },
  ];
  state.platform_admins = [
    { user_id: 'own', role: 'owner' },
    { user_id: 'adm', role: 'admin' },
    { user_id: 'sup', role: 'support' },
    { user_id: 'view', role: 'viewer' },
  ];
  fake.minCalls = [];
  fake.apiCalls = [];
  fake.organizations = [
    summary(T_ACTIVE, 'Grace Church', { platform_organization_id: P_ACTIVE }),
    // registered, but the summary hasn't caught up with the platform's ID: joined on the local ID
    summary(T_PENDING, 'New Hope'),
  ];
  fake.orgs = [
    org(P_ACTIVE, 'active', T_ACTIVE),
    org(P_PENDING, 'pending', T_PENDING),
    org(P_ORPHAN, 'pending', 'gone-tenant', { name: 'Gone Mission' }),
  ];
  fake.minOverride = null;
  process.env.MINISTRY_PLATFORM_URL = `${fakeUrl}/min/`;
  process.env.MINISTRY_PLATFORM_SECRET = MIN_SECRET;
  process.env.PLATFORM_API_URL = fakeUrl;
  process.env.PLATFORM_TOKEN_URL = `${fakeUrl}/oauth2/token`;
  process.env.PLATFORM_CONSOLE_CLIENT_ID = CLIENT_ID;
  process.env.PLATFORM_CONSOLE_CLIENT_SECRET = CLIENT_SECRET;
  groups.resetPlatformToken();
  logs.length = 0;
  for (const level of ['error', 'warn', 'log', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const line of logs) {
    expect(line).not.toContain(MIN_SECRET);
    expect(line).not.toContain(CLIENT_SECRET);
    expect(line).not.toMatch(/tok-\d/);
  }
});

const call = (as: string | null, path = '/organizations', init: { method?: string; body?: unknown } = {}, root = base) =>
  fetch(`${root}${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(as ? { authorization: `Bearer ${as}` } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
const create = (as: string, body: unknown, root = base) => call(as, '/organizations', { method: 'POST', body }, root);
const decide = (as: string, id: string, action: string, reason?: string) =>
  call(as, `/organizations/${id}/status`, { method: 'POST', body: { action, ...(reason !== undefined ? { reason } : {}) } });
const statusPosts = () => fake.apiCalls.filter((c) => c.method === 'POST');
const NEW_ORG = { name: 'Harvest Mission', directorName: 'Wanjiru Kamau', directorEmail: 'Wanjiru@Harvest.org', country: 'ke' };

describe('GET /api/platform/ministry/organizations', () => {
  it("joins Ministry's summaries to the platform's decision for each organisation", async () => {
    const res = await call('view');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.platform).toEqual({ ok: true });
    expect(body.organizations).toHaveLength(3);
    expect(body.organizations[0]).toEqual({
      id: T_ACTIVE, name: 'Grace Church', ministry_status: 'active', created_at: '2026-12-01T08:00:00Z',
      platform_organization_id: P_ACTIVE, registration_pending: false, director_pending: false,
      churches: 12, leaders: 30, disciples: 400, baptisms: 25, missionaries: 4, active_field_phones: 6, records_awaiting_approval: 3,
      last_sync_at: '2026-12-14T09:00:00Z',
      in_ministry: true, organization_id: P_ACTIVE, status: 'active', status_reason: null, owner_email: null,
    });
    expect(body.organizations[1]).toMatchObject({ id: T_PENDING, organization_id: P_PENDING, status: 'pending' });
    expect(body.organizations[2]).toMatchObject({ id: 'gone-tenant', name: 'Gone Mission', in_ministry: false, status: 'pending' });
    expect(body.counts).toEqual({ pending: 2, active: 1, suspended: 0, rejected: 0, unregistered: 0 });
    expect(JSON.stringify(body)).not.toContain('never shown');
    expect(fake.minCalls[0].headers['x-platform-secret']).toBe(MIN_SECRET);
  });

  it('needs a console role', async () => {
    expect((await call(null)).status).toBe(401);
    expect((await call('stranger')).status).toBe(403);
    expect(fake.minCalls).toHaveLength(0);
  });

  it('says not connected without the settings, or when Ministry\'s link is off', async () => {
    delete process.env.MINISTRY_PLATFORM_SECRET;
    let res = await call('view');
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe('ministry_not_connected');
    process.env.MINISTRY_PLATFORM_SECRET = MIN_SECRET;
    fake.minOverride = () => ({ status: 404, json: { error: { code: 'NOT_FOUND', message: 'Not found' } } });
    res = await call('view');
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe('ministry_not_connected');
  });

  it('is a 502 when Ministry refuses the secret, fails or is slow', async () => {
    process.env.MINISTRY_PLATFORM_SECRET = 'wrong-secret-0123456789abcdefghijklmnop';
    let res = await call('view');
    expect(res.status).toBe(502);
    expect((await res.json()).error.message).toMatch(/refused the console's connection/);
    process.env.MINISTRY_PLATFORM_SECRET = MIN_SECRET;
    fake.minOverride = () => ({ status: 500, json: {} });
    expect((await call('view')).status).toBe(502);
    fake.minOverride = () => ({ status: 200, json: { organizations: [] }, delayMs: 400 });
    res = await call('view', '/organizations', {}, slowBase);
    expect(res.status).toBe(502);
    expect((await res.json()).error.message).toMatch(/in time/);
  });

  it("still shows Ministry's organisations when the platform can't be read", async () => {
    delete process.env.PLATFORM_API_URL;
    const res = await call('view');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.platform.ok).toBe(false);
    expect(body.organizations).toHaveLength(2);
    expect(body.organizations.every((o: Row) => o.status === null)).toBe(true);
    expect(body.counts.unregistered).toBe(2);
  });
});

describe('POST /api/platform/ministry/organizations', () => {
  it("creates it in Ministry with the staff member's email, and it shows as not registered yet", async () => {
    const res = await create('adm', NEW_ORG);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.organization).toMatchObject({
      id: T_FRESH, name: 'Harvest Mission', registration_pending: true, director_pending: true, in_ministry: true, organization_id: null, status: null,
    });
    const sent = fake.minCalls.find((c) => c.method === 'POST');
    expect(sent?.body).toEqual({
      name: 'Harvest Mission', directorName: 'Wanjiru Kamau', directorEmail: 'wanjiru@harvest.org', country: 'KE', requestedBy: 'adm@figbloom.org',
    });
  });

  it('is Owner and Admin only', async () => {
    for (const who of ['sup', 'view']) expect((await create(who, NEW_ORG)).status).toBe(403);
    expect(fake.minCalls).toHaveLength(0);
  });

  it('checks the fields before asking Ministry', async () => {
    const res = await create('own', { name: ' ', directorName: 'A', directorEmail: 'not-an-email', country: 'Kenya' });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('validation_failed');
    expect(body.error.field_errors.map((f: Row) => f.path).sort()).toEqual(['country', 'directorEmail', 'name']);
    expect(fake.minCalls).toHaveLength(0);
  });

  it("passes Ministry's duplicate name through with its field error", async () => {
    const res = await create('own', { ...NEW_ORG, name: 'Grace Church' });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error.code).toBe('duplicate_name');
    expect(body.error.field_errors).toEqual([{ path: 'name', message: 'Already taken' }]);
  });

  it('is a 502 when Ministry answers without the organisation', async () => {
    fake.minOverride = (method) => (method === 'POST' ? { status: 201, json: { ok: true } } : null);
    expect((await create('own', NEW_ORG)).status).toBe(502);
  });
});

describe('POST /api/platform/ministry/organizations/:id/status', () => {
  it('approves a pending organisation on the platform, recording who decided', async () => {
    const res = await decide('adm', P_PENDING, 'approve');
    expect(res.status).toBe(200);
    expect((await res.json()).organization).toEqual({ organization_id: P_PENDING, status: 'active', status_reason: null });
    expect(statusPosts()[0]).toMatchObject({ path: `/organizations/${P_PENDING}/status`, body: { status: 'active', actor_email: 'adm@figbloom.org' } });
  });

  it('needs a reason to reject or suspend', async () => {
    let res = await decide('own', P_PENDING, 'reject');
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('reason_required');
    res = await decide('own', P_PENDING, 'reject', 'Not a ministry');
    expect(res.status).toBe(200);
    expect((await res.json()).organization).toMatchObject({ status: 'rejected', status_reason: 'Not a ministry' });
    res = await decide('own', P_ACTIVE, 'suspend', 'Unpaid');
    expect((await res.json()).organization.status).toBe('suspended');
    res = await decide('own', P_ACTIVE, 'reactivate');
    expect((await res.json()).organization.status).toBe('active');
  });

  it('refuses a decision that does not fit the status', async () => {
    const res = await decide('own', P_ACTIVE, 'approve');
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toBe("An active organisation can't be approved.");
    expect(statusPosts()).toHaveLength(0);
  });

  it('is Owner and Admin only, and checks the action and ID', async () => {
    expect((await decide('sup', P_PENDING, 'approve')).status).toBe(403);
    expect((await decide('own', P_PENDING, 'delete')).status).toBe(400);
    expect((await decide('own', 'not-a-uuid', 'approve')).status).toBe(400);
    expect((await decide('own', '99999999-9999-4999-8999-999999999999', 'approve')).status).toBe(404);
    expect(statusPosts()).toHaveLength(0);
  });
});
