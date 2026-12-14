// @vitest-environment node
//
// Figbloom Accounting's organisations in the console (platform_accounting_routes.js; ERP/ACCOUNTING_CONTRACT.md phase 3, the
// CRM_PLATFORM_CONTRACT pattern with product "accounting"). The caller is a
// signed-in platform admin whose console role allows the action. The list is Accounting's summaries (GET
// /api/platform/organizations, shared secret in x-platform-secret) joined to the platform's accounting organisations; creating
// goes to Accounting's POST /api/platform/organizations with the staff member's email; suspending and reactivating go to the
// platform's POST /organizations/{id}/status. Accounting's API, Cognito's token endpoint and the platform API are one fake HTTP
// server here, answering as the contract says.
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

const ACCOUNTING_SECRET = 'accounting-console-secret-0123456789abcdefghij';
const CLIENT_ID = '24bd770dufp2irb5m5tia1nr88';
const CLIENT_SECRET = 'console-client-secret-0123456789abcdefghijkl';
const FIGBLOOM = '11111111-1111-4111-8111-111111111111';
const SUSPENDED = '22222222-2222-4222-8222-222222222222';
const BY_LOCAL = '33333333-3333-4333-8333-333333333333';
const ORPHAN = '44444444-4444-4444-8444-444444444444';

const summary = (id: string, name: string, extra: Row = {}) => ({
  id, name, slug: name.toLowerCase().replace(/\s+/g, '-'), status: 'active', createdAt: '2026-10-01T08:00:00.000Z',
  admin: { name: `Admin of ${name}`, email: `admin@${id}.co.ke` },
  counts: { activeMembers: 7, pendingInvitations: 1, expensesThisMonth: 42, openApprovals: 3, invoicesThisMonth: 18, connectedIntegrations: ['eTIMS', 'Paystack'] },
  lastActivityAt: '2026-11-18T07:55:00.000Z',
  platformOrganizationId: null,
  ...extra,
});
const org = (id: string, status: string, localId: string, extra: Row = {}) => ({
  id, name: `Org ${localId}`, status, status_reason: null, owner_email: `admin@${localId}.co.ke`, created_at: '2026-10-01T08:00:00.000Z',
  links: [{ module: 'accounting', local_organization_id: localId }], tenant_count: 1, tenants: [],
  ...extra,
});

const fake = {
  accountingCalls: [] as { method: string; path: string; headers: IncomingMessage['headers']; body: Row | null }[],
  tokenCalls: [] as { body: string }[],
  apiCalls: [] as { method: string; path: string; headers: IncomingMessage['headers']; body: Row }[],
  organizations: [] as Row[],
  orgs: [] as Row[],
  accountingOverride: null as null | ((method: string, path: string) => { status: number; json?: unknown; raw?: string; delayMs?: number } | null),
  platformOverride: null as null | ((method: string, path: string) => { status: number; json?: unknown } | null),
};
let fakeServer: Server;
let fakeUrl: string;
let server: Server;
let base: string;
let slowBase: string;
let requestsBase: string;
let mod: typeof import('../platform_accounting_routes.js');
let groups: typeof import('../platform_school_groups_routes.js');
const logs: string[] = [];

beforeAll(async () => {
  fakeServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const reply = (status: number, json: unknown, delayMs = 0, rawBody?: string) =>
        setTimeout(() => {
          if (res.destroyed) return;
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(rawBody ?? JSON.stringify(json));
        }, delayMs);
      // Accounting's console API
      if (req.url?.startsWith('/accounting/api/platform/')) {
        const body = raw ? JSON.parse(raw) : null;
        fake.accountingCalls.push({ method: req.method || '', path: req.url, headers: req.headers, body });
        if (req.headers['x-platform-secret'] !== ACCOUNTING_SECRET) {
          return reply(401, { error: 'Unauthorized', code: 'UNAUTHORIZED', message: 'Unauthorized' });
        }
        const o = fake.accountingOverride?.(req.method || '', req.url);
        if (o) return reply(o.status, o.json, o.delayMs, o.raw);
        const path = req.url.slice('/accounting/api/platform'.length);
        if (req.method === 'GET' && path === '/organizations') return reply(200, { organizations: fake.organizations });
        const one = path.match(/^\/organizations\/([^/]+)$/);
        if (req.method === 'GET' && one) {
          const found = fake.organizations.find((x) => x.id === decodeURIComponent(one[1]));
          return found
            ? reply(200, { organization: found })
            : reply(404, { error: 'Organisation not found', code: 'NOT_FOUND', message: 'Organisation not found' });
        }
        if (req.method === 'POST' && path === '/organizations') {
          if (fake.organizations.some((x) => x.slug === body.slug)) {
            return reply(409, {
              error: 'That slug is taken', code: 'SLUG_TAKEN', message: 'That slug is taken',
              fieldErrors: [{ path: 'slug', message: 'That slug is taken' }],
            });
          }
          const created = summary('org_new', body.name, {
            slug: body.slug ?? 'acme', admin: { name: body.adminName, email: body.adminEmail },
            counts: { activeMembers: 0, pendingInvitations: 1, expensesThisMonth: 0, openApprovals: 0, invoicesThisMonth: 0, connectedIntegrations: [] }, lastActivityAt: null,
          });
          fake.organizations.push(created);
          return reply(201, { organization: created });
        }
        return reply(404, { error: 'Not found', code: 'NOT_FOUND', message: 'Not found' });
      }
      if (req.url === '/oauth2/token') {
        fake.tokenCalls.push({ body: raw });
        return reply(200, { access_token: `tok-${fake.tokenCalls.length}`, expires_in: 3600 });
      }
      const body = raw ? JSON.parse(raw) : {};
      fake.apiCalls.push({ method: req.method || '', path: req.url || '', headers: req.headers, body });
      const o = fake.platformOverride?.(req.method || '', req.url || '');
      if (o) return reply(o.status, o.json);
      if (req.method === 'GET' && req.url?.startsWith('/organizations?')) {
        const url = new URL(req.url, 'http://x');
        const limit = Number(url.searchParams.get('limit'));
        const offset = Number(url.searchParams.get('offset'));
        return reply(200, { organizations: fake.orgs.slice(offset, offset + limit), counts: {}, limit, offset });
      }
      const m = req.url?.match(/^\/organizations\/([^/]+)\/status$/);
      if (req.method === 'POST' && m) {
        const found = fake.orgs.find((x) => x.id === m[1]);
        if (!found) return reply(404, { error: { code: 'organization_not_found', message: 'No such organisation' } });
        found.status = body.status;
        found.status_reason = body.reason ?? null;
        return reply(200, { organization: { ...found, links: undefined, tenants: undefined }, change: {}, deliveries: [{ id: 7 }] });
      }
      return reply(404, { error: { code: 'not_found', message: 'Not found' } });
    });
  });
  await new Promise<void>((resolve) => fakeServer.listen(0, resolve));
  fakeUrl = `http://127.0.0.1:${(fakeServer.address() as AddressInfo).port}`;

  const express = (await import('express')).default;
  mod = await import('../platform_accounting_routes.js');
  groups = await import('../platform_school_groups_routes.js');
  const app = express();
  app.use(express.json());
  app.use('/api/platform/accounting', mod.default);
  app.use('/api/platform/product-requests', (await import('../platform_product_requests_routes.js')).default);
  app.use('/slow/accounting', mod.createAccountingRouter({ timeoutMs: 150, createTimeoutMs: 150 }));
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `${root}/api/platform/accounting`;
  requestsBase = `${root}/api/platform/product-requests`;
  slowBase = `${root}/slow/accounting`;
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
    { id: 'company-admin', email: 'admin@a.co' },
    { id: 'no-email', email: null },
  ];
  state.platform_admins = [
    { user_id: 'own', role: 'owner' },
    { user_id: 'adm', role: 'admin' },
    { user_id: 'sup', role: 'support' },
    { user_id: 'view', role: 'viewer' },
    { user_id: 'no-email', role: 'owner' },
  ];
  fake.accountingCalls = [];
  fake.tokenCalls = [];
  fake.apiCalls = [];
  fake.organizations = [
    summary('org_figbloom', 'Figbloom', { platformOrganizationId: FIGBLOOM }),
    summary('org_paused', 'Paused Ltd', { status: 'suspended', platformOrganizationId: SUSPENDED }),
    // registered, but Accounting's summary hasn't caught up with the platform's ID: joined on the local ID
    summary('org_local', 'Local Match', { platformOrganizationId: null }),
    // created a moment ago: not on the platform yet
    summary('org_fresh', 'Fresh Start', { admin: null, lastActivityAt: null }),
  ];
  fake.orgs = [
    org(FIGBLOOM, 'active', 'org_figbloom'),
    org(SUSPENDED, 'suspended', 'org_paused', { status_reason: 'Unpaid' }),
    org(BY_LOCAL, 'active', 'org_local'),
    org(ORPHAN, 'active', 'org_gone', { name: 'Gone Traders' }),
  ];
  fake.accountingOverride = null;
  fake.platformOverride = null;
  process.env.ACCOUNTING_PLATFORM_URL = `${fakeUrl}/accounting/`;
  process.env.ACCOUNTING_PLATFORM_SECRET = ACCOUNTING_SECRET;
  process.env.PLATFORM_API_URL = fakeUrl;
  process.env.PLATFORM_TOKEN_URL = `${fakeUrl}/oauth2/token`;
  process.env.PLATFORM_CONSOLE_CLIENT_ID = CLIENT_ID;
  process.env.PLATFORM_CONSOLE_CLIENT_SECRET = CLIENT_SECRET;
  groups.resetPlatformToken();
  logs.length = 0;
  for (const level of ['error', 'warn', 'log', 'info'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  // never a secret or a token in a log line
  for (const line of logs) {
    expect(line).not.toContain(ACCOUNTING_SECRET);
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
const posts = () => fake.apiCalls.filter((c) => c.method === 'POST');
const accountingPosts = () => fake.accountingCalls.filter((c) => c.method === 'POST');
const NEW_ORG = { name: 'Acme Insurance', slug: 'acme', adminName: 'Wanjiru Kamau', adminEmail: 'Wanjiru@Acme.co.ke' };

describe('GET /api/platform/accounting/organizations', () => {
  it("joins Accounting's summaries to the platform's status for each organisation", async () => {
    const res = await call('view');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.platform).toEqual({ ok: true });
    expect(body.truncated).toBe(false);
    expect(body.organizations).toHaveLength(5);
    expect(body.organizations[0]).toEqual({
      id: 'org_figbloom', name: 'Figbloom', slug: 'figbloom', accounting_status: 'active', created_at: '2026-10-01T08:00:00.000Z',
      admin_name: 'Admin of Figbloom', admin_email: 'admin@org_figbloom.co.ke',
      counts: {
        active_members: 7, pending_invitations: 1, expenses_this_month: 42, open_approvals: 3, invoices_this_month: 18,
        connected_integrations: ['eTIMS', 'Paystack'],
      },
      last_activity_at: '2026-11-18T07:55:00.000Z', platform_organization_id: FIGBLOOM,
      in_accounting: true, organization_id: FIGBLOOM, status: 'active', status_reason: null,
      // no platform tenant in the list: no HR state, nothing asked
      platform_tenant_id: null, hr: null,
    });
    expect(body.organizations[1]).toMatchObject({ id: 'org_paused', status: 'suspended', status_reason: 'Unpaid' });
    expect(body.organizations[2]).toMatchObject({ id: 'org_local', platform_organization_id: null, organization_id: BY_LOCAL, status: 'active' });
    // not on the platform yet: no platform status, Accounting's own still shows
    expect(body.organizations[3]).toMatchObject({ id: 'org_fresh', organization_id: null, status: null, accounting_status: 'active', admin_name: null });
    // on the platform but not in Accounting's list: still shown
    expect(body.organizations[4]).toMatchObject({ id: 'org_gone', name: 'Gone Traders', in_accounting: false, organization_id: ORPHAN, status: 'active' });
    expect(body.organizations[4].counts).toEqual({
      active_members: null, pending_invitations: null, expenses_this_month: null, open_approvals: null, invoices_this_month: null,
      connected_integrations: null,
    });
    expect(body.counts).toEqual({ active: 4, suspended: 1, inactive: 0, unregistered: 0 });

    expect(fake.accountingCalls).toHaveLength(1);
    expect(fake.accountingCalls[0].path).toBe('/accounting/api/platform/organizations');
    expect(fake.accountingCalls[0].headers['x-platform-secret']).toBe(ACCOUNTING_SECRET);
    expect(fake.accountingCalls[0].headers.authorization).toBeUndefined();
    expect(fake.apiCalls.map((c) => c.path)).toEqual(['/organizations?module=accounting&limit=200&offset=0']);
    expect(fake.apiCalls[0].headers.authorization).toBe('Bearer tok-1');
    expect(Object.fromEntries(new URLSearchParams(fake.tokenCalls[0].body))).toEqual({ grant_type: 'client_credentials', scope: 'platform/console' });
  });

  it('passes on only the summary fields: never an amount, whatever Accounting might send', async () => {
    fake.organizations = [summary('org_x', 'X', {
      balance: 1_000_000, customers: [{ email: 'customer@x.co' }],
      counts: {
        invoicesThisMonth: 3, invoicedAmount: 987654, expensesTotal: 55555,
        connectedIntegrations: ['eTIMS', { name: 'Paystack', secretKey: 'sk_live_x' }, 12, '', 'eTIMS'],
      },
    })];
    const text = await (await call('view')).text();
    expect(text).not.toMatch(/balance|invoicedAmount|expensesTotal|customer@x\.co|1000000|987654|55555|sk_live_x|secretKey/);
    expect(JSON.parse(text).organizations[0].counts).toEqual({
      active_members: null, pending_invitations: null, expenses_this_month: null, open_approvals: null, invoices_this_month: 3,
      connected_integrations: ['eTIMS', 'Paystack'],
    });
  });

  it('takes ACCOUNTING_PLATFORM_URL with or without /api', async () => {
    process.env.ACCOUNTING_PLATFORM_URL = `${fakeUrl}/accounting/api`;
    expect((await call('view')).status).toBe(200);
    expect(fake.accountingCalls[0].path).toBe('/accounting/api/platform/organizations');
  });

  it('reads every page of the platform', async () => {
    fake.orgs = Array.from({ length: 450 }, (_, i) => org(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, 'active', `o${i}`));
    fake.organizations = [];
    const body = await (await call('view')).json();
    expect(body.organizations).toHaveLength(450);
    expect(fake.apiCalls.map((c) => new URL(c.path, 'http://x').searchParams.get('offset'))).toEqual(['0', '200', '400']);
  });

  it('every console role sees it; anyone else is refused and nothing is called', async () => {
    for (const as of ['own', 'adm', 'sup', 'view']) expect((await call(as)).status).toBe(200);
    fake.accountingCalls = [];
    fake.apiCalls = [];
    expect((await call(null)).status).toBe(401);
    expect((await call('nobody')).status).toBe(401);
    expect((await call('company-admin')).status).toBe(403);
    expect(fake.accountingCalls).toEqual([]);
    expect(fake.apiCalls).toEqual([]);
  });

  it.each(['ACCOUNTING_PLATFORM_URL', 'ACCOUNTING_PLATFORM_SECRET'])('without %s: 503 accounting_not_connected, and Accounting is not called', async (name) => {
    process.env[name] = ' ';
    const res = await call('view');
    expect(res.status).toBe(503);
    expect((await res.json()).error).toEqual({ code: 'accounting_not_connected', message: "Figbloom Accounting isn't connected to the console yet." });
    expect(fake.accountingCalls).toEqual([]);
  });

  it("without the platform, the organisations still show with Accounting's own status, and say why", async () => {
    process.env.PLATFORM_CONSOLE_CLIENT_SECRET = '';
    const body = await (await call('view')).json();
    expect(body.platform).toEqual({ ok: false, code: 'platform_not_connected', message: "The Figbloom platform isn't connected to the console yet." });
    expect(body.organizations).toHaveLength(4);
    expect(body.organizations.every((c: Row) => c.status === null && c.organization_id === null)).toBe(true);
    expect(body.counts).toEqual({ active: 3, suspended: 1, inactive: 0, unregistered: 0 });
  });

  it("Accounting's link switched off (its API answers 404): 503 accounting_not_connected", async () => {
    fake.accountingOverride = () => ({ status: 404, json: { error: 'Not found', code: 'NOT_FOUND', message: 'Not found' } });
    const res = await call('view');
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe('accounting_not_connected');
    const created = await create('own', NEW_ORG);
    expect(created.status).toBe(503);
    expect((await created.json()).error.code).toBe('accounting_not_connected');
  });

  it('a refused secret is a 502, without the secret anywhere', async () => {
    process.env.ACCOUNTING_PLATFORM_SECRET = 'wrong-secret';
    const res = await call('view');
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(JSON.parse(text).error).toEqual({ code: 'accounting_unavailable', message: "Figbloom Accounting refused the console's connection. Check its settings." });
    expect(text).not.toContain('wrong-secret');
    expect(logs.join('\n')).not.toContain('wrong-secret');
  });

  it('an unreachable Accounting, a 5xx, a non-JSON answer, an answer without organisations or a slow Accounting is a 502', async () => {
    fake.accountingOverride = () => ({ status: 500, json: { error: 'db down' } });
    expect((await call('view')).status).toBe(502);
    fake.accountingOverride = () => ({ status: 200, raw: '<html>' });
    expect((await call('view')).status).toBe(502);
    fake.accountingOverride = () => ({ status: 200, json: { rows: [] } });
    expect((await (await call('view')).json()).error.code).toBe('accounting_unavailable');
    fake.accountingOverride = () => ({ status: 200, json: { organizations: [] }, delayMs: 400 });
    const slow = await call('view', '/organizations', {}, slowBase);
    expect(slow.status).toBe(502);
    expect((await slow.json()).error.message).toMatch(/didn't answer in time/);
    fake.accountingOverride = null;
    process.env.ACCOUNTING_PLATFORM_URL = 'http://127.0.0.1:9';
    expect((await (await call('view')).json()).error.code).toBe('accounting_unavailable');
  });
});

describe('GET /api/platform/accounting/organizations/:id', () => {
  it('one organisation, with its platform status', async () => {
    const res = await call('view', '/organizations/org_paused');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.platform).toEqual({ ok: true });
    expect(body.organization).toMatchObject({ id: 'org_paused', organization_id: SUSPENDED, status: 'suspended', status_reason: 'Unpaid' });
    expect(body.organization.counts.open_approvals).toBe(3);
    expect(fake.accountingCalls[0].path).toBe('/accounting/api/platform/organizations/org_paused');
  });

  it("Accounting's 404 passes through; a bad ID is a 400 without calling Accounting", async () => {
    const res = await call('view', '/organizations/org_nope');
    expect(res.status).toBe(404);
    expect((await res.json()).error).toEqual({ code: 'not_found', message: 'Organisation not found' });
    // the platform is asked at the same time; let that read land here, not in the next test
    await vi.waitFor(() => expect(fake.apiCalls.some((c) => c.path.startsWith('/organizations?'))).toBe(true));
    fake.accountingCalls = [];
    expect((await call('view', '/organizations/a%20b')).status).toBe(400);
    expect(fake.accountingCalls).toEqual([]);
  });
});

describe('POST /api/platform/accounting/organizations', () => {
  it("creates it in Accounting with the staff member's email, and answers 201 with the summary", async () => {
    const res = await create('adm', { ...NEW_ORG, name: '  Acme Insurance ' });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.organization).toMatchObject({
      id: 'org_new', name: 'Acme Insurance', slug: 'acme', admin_name: 'Wanjiru Kamau', admin_email: 'wanjiru@acme.co.ke',
      counts: expect.objectContaining({ pending_invitations: 1, connected_integrations: [] }), in_accounting: true, organization_id: null, status: null, platform_organization_id: null,
    });
    expect(accountingPosts()).toHaveLength(1);
    expect(accountingPosts()[0].path).toBe('/accounting/api/platform/organizations');
    expect(accountingPosts()[0].headers['x-platform-secret']).toBe(ACCOUNTING_SECRET);
    expect(accountingPosts()[0].headers['content-type']).toBe('application/json');
    expect(accountingPosts()[0].body).toEqual({ name: 'Acme Insurance', slug: 'acme', adminName: 'Wanjiru Kamau', adminEmail: 'wanjiru@acme.co.ke', by: 'adm@figbloom.org' });
    // the platform is not involved: Accounting registers it itself
    expect(fake.apiCalls).toEqual([]);
  });

  it('leaves the slug out when none is given', async () => {
    expect((await create('own', { ...NEW_ORG, slug: '  ' })).status).toBe(201);
    expect(accountingPosts()[0].body).not.toHaveProperty('slug');
  });

  it('only an owner or admin creates', async () => {
    for (const as of ['sup', 'view']) {
      const res = await create(as, NEW_ORG);
      expect(res.status).toBe(403);
      expect((await res.json()).error.message).toBe('Only an owner or admin can create an Accounting organisation.');
    }
    expect((await create('company-admin', NEW_ORG)).status).toBe(403);
    expect(accountingPosts()).toEqual([]);
  });

  it('checks the fields first, and says which', async () => {
    const res = await create('own', { name: ' ', adminName: '', adminEmail: 'not-an-email', slug: 5 });
    expect(res.status).toBe(400);
    const { error } = await res.json();
    expect(error.code).toBe('validation_failed');
    expect(error.field_errors).toEqual([
      { path: 'name', message: 'Required.' },
      { path: 'slug', message: 'Must be text.' },
      { path: 'adminName', message: 'Required.' },
      { path: 'adminEmail', message: 'Enter a valid email address.' },
    ]);
    expect(accountingPosts()).toEqual([]);
  });

  it("passes Accounting's 409 slug taken through, with the field", async () => {
    const res = await create('own', { ...NEW_ORG, slug: 'figbloom' });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toEqual({
      code: 'slug_taken', message: 'That slug is taken', field_errors: [{ path: 'slug', message: 'That slug is taken' }],
    });
  });

  it("passes Accounting's 400 validation errors through", async () => {
    fake.accountingOverride = (method) =>
      method === 'POST'
        ? { status: 400, json: { error: 'Invalid', code: 'VALIDATION_FAILED', message: 'Invalid', fieldErrors: [{ path: 'adminEmail', message: 'Already a member elsewhere' }] } }
        : null;
    const res = await create('own', NEW_ORG);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toEqual({
      code: 'validation_failed', message: 'Invalid', field_errors: [{ path: 'adminEmail', message: 'Already a member elsewhere' }],
    });
  });

  it('needs a staff email, and Accounting connected', async () => {
    expect((await (await create('no-email', NEW_ORG)).json()).error.code).toBe('no_actor_email');
    process.env.ACCOUNTING_PLATFORM_URL = '';
    const off = await create('own', NEW_ORG);
    expect(off.status).toBe(503);
    expect((await off.json()).error.code).toBe('accounting_not_connected');
    expect(accountingPosts()).toEqual([]);
  });

  it('a slow or failing Accounting is a 502, and the create is not retried', async () => {
    fake.accountingOverride = (method) => (method === 'POST' ? { status: 201, json: { organization: summary('org_slow', 'Slow') }, delayMs: 400 } : null);
    const res = await create('own', NEW_ORG, slowBase);
    expect(res.status).toBe(502);
    expect((await res.json()).error.message).toMatch(/didn't answer in time/);
    fake.accountingOverride = (method) => (method === 'POST' ? { status: 500, json: { error: 'boom' } } : null);
    expect((await create('own', NEW_ORG)).status).toBe(502);
    expect(accountingPosts()).toHaveLength(2);
  });
});

describe('POST /api/platform/accounting/organizations/:organizationId/status', () => {
  it("suspends an active organisation on the platform with a reason, recording the caller's email", async () => {
    const res = await decide('own', FIGBLOOM, 'suspend', '  Unpaid invoice ');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ organization: { organization_id: FIGBLOOM, status: 'suspended', status_reason: 'Unpaid invoice' } });
    expect(posts()).toEqual([
      expect.objectContaining({ path: `/organizations/${FIGBLOOM}/status`, body: { status: 'suspended', reason: 'Unpaid invoice', actor_email: 'own@figbloom.org' } }),
    ]);
    // decided on the platform, never by asking Accounting
    expect(fake.accountingCalls).toEqual([]);
  });

  it('reactivates a suspended one, as an admin', async () => {
    const res = await decide('adm', SUSPENDED, 'reactivate');
    expect(res.status).toBe(200);
    expect((await res.json()).organization).toEqual({ organization_id: SUSPENDED, status: 'active', status_reason: null });
    expect(posts()[0].body).toEqual({ status: 'active', actor_email: 'adm@figbloom.org' });
  });

  it('support and viewers decide nothing (approve_companies)', async () => {
    for (const as of ['sup', 'view']) {
      expect((await decide(as, FIGBLOOM, 'suspend', 'x')).status).toBe(403);
      expect((await decide(as, SUSPENDED, 'reactivate')).status).toBe(403);
    }
    expect(posts()).toEqual([]);
  });

  it('each action only from its own status; nothing to approve or reject', async () => {
    const res = await decide('own', FIGBLOOM, 'reactivate');
    expect(res.status).toBe(409);
    expect((await res.json()).error).toEqual({ code: 'invalid_transition', message: "An active organisation can't be reactivated." });
    expect((await decide('own', SUSPENDED, 'suspend', 'x')).status).toBe(409);
    for (const action of ['approve', 'reject', 'delete']) expect((await (await decide('own', FIGBLOOM, action, 'x')).json()).error.code).toBe('invalid_action');
    expect(posts()).toEqual([]);
  });

  it('needs a reason to suspend, a platform ID of an Accounting organisation, and an email', async () => {
    expect((await (await decide('own', FIGBLOOM, 'suspend')).json()).error.code).toBe('reason_required');
    expect((await (await decide('own', FIGBLOOM, 'suspend', '  ')).json()).error.code).toBe('reason_required');
    expect((await decide('own', FIGBLOOM, 'suspend', 'x'.repeat(501))).status).toBe(400);
    expect((await (await decide('own', 'org_figbloom', 'suspend', 'x')).json()).error.code).toBe('invalid_organization_id');
    // not an accounting organisation on the platform (another product's, or none)
    expect((await decide('own', '99999999-9999-4999-8999-999999999999', 'suspend', 'x')).status).toBe(404);
    expect((await (await decide('no-email', FIGBLOOM, 'suspend', 'x')).json()).error.code).toBe('no_actor_email');
    expect(posts()).toEqual([]);
  });

  it("passes the platform's refusal through, and says when it isn't connected", async () => {
    fake.platformOverride = (method) =>
      method === 'POST' ? { status: 409, json: { error: { code: 'invalid_transition', message: 'Already suspended' } } } : null;
    const res = await decide('own', FIGBLOOM, 'suspend', 'x');
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('invalid_transition');
    process.env.PLATFORM_API_URL = '';
    const off = await decide('own', FIGBLOOM, 'suspend', 'x');
    expect(off.status).toBe(503);
    expect((await off.json()).error.code).toBe('platform_not_connected');
  });

  it('never sends the token or a secret back', async () => {
    const text = await (await decide('own', FIGBLOOM, 'suspend', 'x')).text();
    expect(text).not.toMatch(/tok-\d/);
    expect(text).not.toContain(CLIENT_SECRET);
    expect(text).not.toContain(ACCOUNTING_SECRET);
    expect(text).not.toContain('deliveries');
  });
});

describe('HR & Payroll per Accounting organisation (as for Fleet companies)', () => {
  // the two that need it now: Figbloom Digital Group and Kiruti Farms LTD (Accounting's own IDs as in its platform links)
  const T_FIGBLOOM = '8ee5cddc-5016-4e43-8a40-cc92a1d9fb0c';
  const T_KIRUTI = '0f8aa597-42db-487d-a585-8d5edfd9d61d';
  const KIRUTI_ID = 'cmx30uyt70069x7cxwd0up6s0';
  const KIRUTI_ORG = '77777777-7777-4777-8777-777777777777';
  const T_LOCAL = '55555555-5555-4555-8555-555555555555';
  const T_PAUSED = '66666666-6666-4666-8666-666666666666';
  const T_NO_LINK = '88888888-8888-4888-8888-888888888888';
  const tenant = (id: string, localId: string, extra: Row = {}) => ({ id, name: localId, links: [{ module: 'accounting', local_tenant_id: localId, local_slug: localId }], ...extra });
  const tenants: Record<string, Row> = {};
  const hrOn = new Set<string>();
  const enable = (as: string, id: string) => call(as, `/hr/${id}/enable`, { method: 'POST' });
  const puts = () => fake.apiCalls.filter((c) => c.method === 'PUT');

  beforeEach(() => {
    fake.organizations.push(summary(KIRUTI_ID, 'Kiruti Farms LTD', { platformOrganizationId: KIRUTI_ORG, admin: { name: 'Kiruti Admin', email: 'admin@kiruti.co.ke' } }));
    fake.orgs[0] = org(FIGBLOOM, 'active', 'org_figbloom', { tenants: [tenant(T_FIGBLOOM, 'org_figbloom')] });
    fake.orgs[1] = org(SUSPENDED, 'suspended', 'org_paused', { status_reason: 'Unpaid', tenants: [tenant(T_PAUSED, 'org_paused')] });
    // two tenants, one not linked to Accounting: the linked one
    fake.orgs[2] = org(BY_LOCAL, 'active', 'org_local', {
      tenants: [tenant('99999999-9999-4999-8999-999999999990', 'other', { links: [{ module: 'crm', local_tenant_id: 'x' }] }), tenant(T_LOCAL, 'org_local')],
    });
    // its only tenant isn't linked to Accounting: no tenant at all
    fake.orgs[3] = org(ORPHAN, 'active', 'org_gone', { name: 'Gone Traders', tenants: [tenant(T_NO_LINK, 'x', { links: [] })] });
    fake.orgs.push(org(KIRUTI_ORG, 'active', KIRUTI_ID, {
      tenants: [tenant(T_KIRUTI, KIRUTI_ID, { links: [{ module: 'accounting', local_tenant_id: KIRUTI_ID }, { module: 'hr', local_tenant_id: 'hr-co-kiruti' }] })],
    }));
    tenants[T_FIGBLOOM] = { modules: [{ module: 'accounting', status: 'active' }], links: [{ module: 'accounting', local_tenant_id: 'org_figbloom' }] };
    tenants[T_KIRUTI] = { modules: [], links: [{ module: 'accounting', local_tenant_id: KIRUTI_ID }, { module: 'hr', local_tenant_id: 'hr-co-kiruti' }] };
    tenants[T_LOCAL] = { modules: [{ module: 'hr', status: 'active' }], links: [{ module: 'accounting', local_tenant_id: 'org_local' }] };
    tenants[T_PAUSED] = { modules: [], links: [{ module: 'accounting', local_tenant_id: 'org_paused' }] };
    tenants[T_NO_LINK] = { modules: [], links: [] };
    hrOn.clear();
    fake.platformOverride = (method, path) => {
      const g = path.match(/^\/tenants\/([^/]+)$/);
      if (method === 'GET' && g) {
        const t = tenants[g[1]];
        if (!t) return { status: 404, json: { error: { code: 'tenant_not_found', message: 'No such account' } } };
        const modules = [...(t.modules as Row[]), ...(hrOn.has(g[1]) ? [{ module: 'hr', status: 'active' }] : [])];
        return { status: 200, json: { tenant: { id: g[1], legal_name: 'X' }, modules, links: t.links } };
      }
      if (method === 'PUT' && /^\/tenants\/[^/]+\/modules\/hr$/.test(path)) {
        hrOn.add(path.split('/')[2]);
        return { status: 200, json: { module: { module: 'hr', status: 'active' }, event: {} } };
      }
      return null;
    };
  });

  it('each organisation shows its platform tenant (linked to Accounting) and HR state', async () => {
    const body = await (await call('view')).json();
    const byId = Object.fromEntries(body.organizations.map((o: Row) => [o.id, o]));
    expect(byId[KIRUTI_ID]).toMatchObject({ platform_tenant_id: T_KIRUTI, hr: { state: 'on', hr_tenant_id: 'hr-co-kiruti' } });
    expect(byId.org_figbloom).toMatchObject({ platform_tenant_id: T_FIGBLOOM, hr: { state: 'off', module_status: null } });
    expect(byId.org_local).toMatchObject({ platform_tenant_id: T_LOCAL, hr: { state: 'enabling', module_status: 'active' } });
    expect(byId.org_paused).toMatchObject({ platform_tenant_id: T_PAUSED, status: 'suspended' });
    // a tenant not linked to Accounting is never used, even when it is the only one
    expect(byId.org_gone).toMatchObject({ platform_tenant_id: null, hr: null });
    // not on the platform yet: no tenant, no HR state
    expect(byId.org_fresh).toMatchObject({ platform_tenant_id: null, hr: null });
    // linked ones are not asked about again
    expect(fake.apiCalls.filter((c) => c.path.startsWith('/tenants/')).map((c) => c.path).sort()).toEqual([`/tenants/${T_FIGBLOOM}`, `/tenants/${T_LOCAL}`, `/tenants/${T_PAUSED}`].sort());
  });

  it("never takes a tenant from Accounting's summary (it isn't checked against the platform)", async () => {
    fake.organizations = fake.organizations.map((o) => (o.id === 'org_fresh' ? { ...o, platformTenantId: T_NO_LINK } : o));
    const body = await (await call('view')).json();
    expect(body.organizations.find((o: Row) => o.id === 'org_fresh')).toMatchObject({ platform_tenant_id: null, hr: null });
  });

  it('without the platform: no tenant and no HR state, so nothing can be switched on', async () => {
    process.env.PLATFORM_API_URL = '';
    const body = await (await call('view')).json();
    expect(body.platform.ok).toBe(false);
    for (const o of body.organizations) expect(o).toMatchObject({ platform_tenant_id: null, hr: null });
  });

  it('the detail carries the HR state too', async () => {
    const body = await (await call('view', '/organizations/org_figbloom')).json();
    expect(body.organization).toMatchObject({ platform_tenant_id: T_FIGBLOOM, hr: { state: 'off' } });
  });

  it('GET /hr/:tenantId: one tenant\'s HR state, for any console role; only an Accounting one', async () => {
    const res = await call('view', `/hr/${T_LOCAL}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ organization: { platform_tenant_id: T_LOCAL, hr: { state: 'enabling', module_status: 'active', hr_tenant_id: null } } });
    expect(fake.apiCalls.map((c) => c.path)).toEqual([`/tenants/${T_LOCAL}`]);
    expect((await call('view', `/hr/${T_NO_LINK}`)).status).toBe(404);
    expect((await call('view', '/hr/nope')).status).toBe(400);
    expect((await call(null, `/hr/${T_LOCAL}`)).status).toBe(401);
  });

  it("Enable: switches hr on with the organisation's administrator as an accounting_admin, recorded under the caller", async () => {
    const res = await enable('adm', T_FIGBLOOM);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      organization: { platform_tenant_id: T_FIGBLOOM, hr: { state: 'enabling', module_status: 'active', hr_tenant_id: null }, admins_invited: 1 },
    });
    expect(puts()).toHaveLength(1);
    expect(puts()[0].path).toBe(`/tenants/${T_FIGBLOOM}/modules/hr`);
    // no source (the platform names it "console") and no fleet_ / property_ role: HR sets it up as a standalone company
    expect(puts()[0].body).toEqual({
      status: 'active', actor_email: 'adm@figbloom.org',
      admins: [{ email: 'admin@org_figbloom.co.ke', name: 'Admin of Figbloom', role: 'accounting_admin' }],
    });
    // the admin was read from Accounting's summary of the organisation, by its own ID
    expect(fake.accountingCalls.map((c) => c.path)).toEqual(['/accounting/api/platform/organizations/org_figbloom']);
    expect(logs.some((l) => l.includes('[platform/accounting] HR switched on for') && l.includes(T_FIGBLOOM))).toBe(true);
  });

  it("reads the admin by the organisation's own ID, which is also what Accounting puts on its tenant link", async () => {
    tenants[T_KIRUTI] = { modules: [], links: [{ module: 'accounting', local_tenant_id: KIRUTI_ID }] };
    const res = await enable('own', T_KIRUTI);
    expect((await res.json()).organization.admins_invited).toBe(1);
    expect(fake.accountingCalls.map((c) => c.path)).toEqual([`/accounting/api/platform/organizations/${KIRUTI_ID}`]);
    expect(puts()[0].body.admins).toEqual([{ email: 'admin@kiruti.co.ke', name: 'Kiruti Admin', role: 'accounting_admin' }]);
    // if the two ever disagree, the organisation's own ID wins, and it is logged
    fake.accountingCalls = [];
    hrOn.clear();
    tenants[T_KIRUTI] = { modules: [], links: [{ module: 'accounting', local_tenant_id: 'something-else' }] };
    await enable('own', T_KIRUTI);
    expect(fake.accountingCalls.map((c) => c.path)).toEqual([`/accounting/api/platform/organizations/${KIRUTI_ID}`]);
    expect(logs.some((l) => l.includes('something-else'))).toBe(true);
  });

  it('what HR does with it: a standalone company (console), never a Schools, Fleet or Property one, with or without the profile switch', async () => {
    await enable('adm', T_FIGBLOOM);
    const events = await import('../platform_events_routes.js');
    const data = { module: 'hr', source: 'console', admins: puts()[0].body.admins };
    expect(events.setupSource(data)).toBe('console');
    expect(events.enabledSource(data)).toBe('console');
    expect(events.enabledSource({ ...data, source: undefined })).toBe('console');
  });

  it('already on: nothing is changed', async () => {
    const res = await enable('own', T_KIRUTI);
    expect(res.status).toBe(200);
    expect((await res.json()).organization).toEqual({ platform_tenant_id: T_KIRUTI, hr: { state: 'on', module_status: null, hr_tenant_id: 'hr-co-kiruti' }, admins_invited: 0 });
    expect(puts()).toEqual([]);
  });

  it('only for an active organisation: a suspended one is a 409', async () => {
    const res = await enable('own', T_PAUSED);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toEqual({
      code: 'organization_not_active', message: 'HR & Payroll can only be switched on for an active organisation (this one is suspended).',
    });
    expect(puts()).toEqual([]);
  });

  it("only approve_companies; a bad id is a 400; a tenant that isn't an Accounting one is a 404; needs an email", async () => {
    for (const as of ['sup', 'view']) expect((await enable(as, T_FIGBLOOM)).status).toBe(403);
    expect((await call(null, `/hr/${T_FIGBLOOM}/enable`, { method: 'POST' })).status).toBe(401);
    expect((await (await enable('adm', 'nope')).json()).error.code).toBe('invalid_tenant_id');
    expect((await (await enable('no-email', T_FIGBLOOM)).json()).error.code).toBe('no_actor_email');
    // not linked to Accounting (the only tenant of an organisation), or no Accounting organisation's at all
    for (const t of [T_NO_LINK, '12345678-1234-4234-8234-123456789012']) {
      const res = await enable('adm', t);
      expect(res.status).toBe(404);
      expect((await res.json()).error.code).toBe('not_an_accounting_organization');
    }
    // the link gone since the list was read
    tenants[T_FIGBLOOM] = { modules: [], links: [{ module: 'fleet', local_tenant_id: 'cmp_1' }] };
    expect((await enable('adm', T_FIGBLOOM)).status).toBe(404);
    expect(puts()).toEqual([]);
  });

  it('Accounting down, or no admin with a real address: still switched on, and says nobody was invited', async () => {
    fake.accountingOverride = () => ({ status: 500, json: {} });
    const down = await enable('adm', T_FIGBLOOM);
    expect(down.status).toBe(200);
    expect((await down.json()).organization.admins_invited).toBe(0);
    expect(puts()[0].body.admins).toEqual([]);
    fake.accountingOverride = null;
    hrOn.clear();
    fake.organizations = fake.organizations.map((o) => (o.id === 'org_figbloom' ? { ...o, admin: null } : o));
    const none = await enable('adm', T_FIGBLOOM);
    expect((await none.json()).organization.admins_invited).toBe(0);
    expect(puts()[1].body.admins).toEqual([]);
  });

  it("passes the platform's refusal through, and says when it isn't connected", async () => {
    const before = fake.platformOverride!;
    fake.platformOverride = (method, path) =>
      method === 'PUT' ? { status: 409, json: { error: { code: 'tenant_merged', message: 'This account was merged' } } } : before(method, path);
    const res = await enable('adm', T_FIGBLOOM);
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('tenant_merged');
    process.env.PLATFORM_API_URL = '';
    const off = await enable('adm', T_FIGBLOOM);
    expect(off.status).toBe(503);
    expect((await off.json()).error.code).toBe('platform_not_connected');
  });
});

describe('POS, Projects and Operations per Accounting organisation (platform_product_modules.js)', () => {
  const T = '8ee5cddc-5016-4e43-8a40-cc92a1d9fb0c';
  const T_OTHER = '88888888-8888-4888-8888-888888888888';
  const ADMIN = { email: 'admin@org_figbloom.co.ke', name: 'Admin of Figbloom', role: 'accounting_admin' };
  let modules: Row[] = [];
  let links: Row[] = [];
  const sw = (as: string, module: string, body: unknown, id = T) => call(as, `/modules/${id}/${module}`, { method: 'PUT', body });
  const puts = () => fake.apiCalls.filter((c) => c.method === 'PUT');
  const off = (status: string | null = null) => ({ on: false, status, set_up: false });

  beforeEach(() => {
    modules = [{ module: 'accounting', status: 'active' }, { module: 'projects', status: 'suspended' }];
    links = [{ module: 'accounting', local_tenant_id: 'org_figbloom' }];
    // the platform's Accounting organisation for this tenant (as for Enable HR & Payroll)
    fake.orgs[0] = org(FIGBLOOM, 'active', 'org_figbloom', { tenants: [{ id: T, name: 'x', links: [{ module: 'accounting', local_tenant_id: 'org_figbloom' }] }] });
    fake.platformOverride = (method, path) => {
      if (method === 'GET' && path === `/tenants/${T}`) return { status: 200, json: { tenant: { id: T }, modules, links } };
      if (method === 'GET' && path === `/tenants/${T_OTHER}`) {
        return { status: 200, json: { tenant: { id: T_OTHER }, modules: [], links: [{ module: 'crm', local_tenant_id: 'x' }] } };
      }
      const m = path.match(/^\/tenants\/[^/]+\/modules\/([a-z]+)$/);
      if (method === 'PUT' && m) {
        modules = [...modules.filter((x) => x.module !== m[1]), { module: m[1], status: 'active' }];
        return { status: 200, json: { module: {}, event: null } };
      }
      return null;
    };
  });

  it('GET /modules/:tenantId: Accounting, POS, Projects and Operations, and whether each product set the company up', async () => {
    links.push({ module: 'pos', local_tenant_id: 'pos-org-1' });
    modules.push({ module: 'pos', status: 'active' });
    const res = await call('view', `/modules/${T}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      organization: {
        platform_tenant_id: T,
        modules: {
          accounting: { on: true, status: 'active', set_up: true },
          pos: { on: true, status: 'active', set_up: true },
          projects: off('suspended'),
          operations: off(),
        },
      },
    });
    expect((await call('view', `/modules/${T_OTHER}`)).status).toBe(404);
    expect((await call('view', '/modules/nope')).status).toBe(400);
    expect((await call(null, `/modules/${T}`)).status).toBe(401);
  });

  it("switching on sends the organisation's admin (as for HR), switching off suspends, recorded under the caller", async () => {
    const res = await sw('adm', 'pos', { on: true });
    expect(res.status).toBe(200);
    // on, but POS hasn't set it up yet (no link from POS)
    expect((await res.json()).organization.modules.pos).toEqual({ on: true, status: 'active', set_up: false });
    await sw('own', 'projects', { on: false });
    expect(puts().map((c) => [c.path, c.body])).toEqual([
      [`/tenants/${T}/modules/pos`, { status: 'active', admins: [ADMIN], actor_email: 'adm@figbloom.org' }],
      [`/tenants/${T}/modules/projects`, { status: 'suspended', actor_email: 'own@figbloom.org' }],
    ]);
    // the admin was read from Accounting's summary, by the organisation's own ID
    expect(fake.accountingCalls.map((c) => c.path)).toEqual(['/accounting/api/platform/organizations/org_figbloom']);
    // suspended is Off; switching on sets it back to active, with the admin
    await sw('own', 'projects', { on: true });
    expect(puts()[2].body).toEqual({ status: 'active', admins: [ADMIN], actor_email: 'own@figbloom.org' });
  });

  it('switching on again while on but not set up (Set up again) sends it again, with the admin', async () => {
    modules.push({ module: 'pos', status: 'active' });
    const res = await sw('adm', 'pos', { on: true });
    expect(res.status).toBe(200);
    expect(puts().map((c) => c.body)).toEqual([{ status: 'active', admins: [ADMIN], actor_email: 'adm@figbloom.org' }]);
  });

  it("no admin with an email in Accounting (or Accounting down): refused with a plain message, the platform isn't called", async () => {
    fake.organizations = fake.organizations.map((o) => (o.id === 'org_figbloom' ? { ...o, admin: null } : o));
    const res = await sw('adm', 'pos', { on: true });
    expect(res.status).toBe(409);
    const { error } = await res.json();
    expect(error.code).toBe('no_admin');
    expect(error.message).toMatch(/has no admin with an email address .* Figbloom POS needs one to set it up/);
    fake.organizations = fake.organizations.map((o) => (o.id === 'org_figbloom' ? { ...o, admin: { name: 'X', email: 'not-an-email' } } : o));
    expect((await sw('adm', 'projects', { on: true })).status).toBe(409);
    fake.accountingOverride = () => ({ status: 500, json: {} });
    expect((await sw('adm', 'projects', { on: true })).status).toBe(409);
    expect(puts()).toEqual([]);
    // switching off needs no admin
    expect((await sw('adm', 'projects', { on: false })).status).toBe(200);
  });

  it('only approve_companies, only pos or projects, a boolean, an Accounting tenant, and an email', async () => {
    for (const as of ['sup', 'view']) expect((await sw(as, 'pos', { on: true })).status).toBe(403);
    expect((await (await sw('own', 'accounting', { on: false })).json()).error.code).toBe('invalid_module');
    expect((await (await sw('own', 'hr', { on: true })).json()).error.code).toBe('invalid_module');
    expect((await (await sw('own', 'pos', { on: 'yes' })).json()).error.code).toBe('invalid_on');
    expect((await sw('own', 'pos', { on: true }, T_OTHER)).status).toBe(404);
    expect((await (await sw('no-email', 'pos', { on: true })).json()).error.code).toBe('no_actor_email');
    // linked to Accounting, but not one of the platform's Accounting organisations
    fake.orgs[0] = org(FIGBLOOM, 'active', 'org_figbloom');
    expect((await sw('own', 'pos', { on: true })).status).toBe(404);
    expect(puts()).toEqual([]);
  });

  it("switches Operations on with the organisation's admin, and off (suspended)", async () => {
    const res = await sw('adm', 'operations', { on: true });
    expect(res.status).toBe(200);
    expect((await res.json()).organization.modules.operations).toEqual({ on: true, status: 'active', set_up: false });
    await sw('own', 'operations', { on: false });
    expect(puts().map((c) => [c.path, c.body])).toEqual([
      [`/tenants/${T}/modules/operations`, { status: 'active', admins: [ADMIN], actor_email: 'adm@figbloom.org' }],
      [`/tenants/${T}/modules/operations`, { status: 'suspended', actor_email: 'own@figbloom.org' }],
    ]);
  });

  it('Operations with no admin is refused (409 no_admin), and the platform is not called', async () => {
    fake.organizations = fake.organizations.map((o) => (o.id === 'org_figbloom' ? { ...o, admin: null } : o));
    const res = await sw('adm', 'operations', { on: true });
    expect(res.status).toBe(409);
    const { error } = await res.json();
    expect(error.code).toBe('no_admin');
    expect(error.message).toMatch(/Figbloom Operations needs one to set it up/);
    expect(puts()).toEqual([]);
  });

  it("passes the platform's refusal and its message through", async () => {
    const before = fake.platformOverride!;
    const message = 'POS is on for this account and needs Accounting at least as on as POS (status and trial end): change POS first';
    fake.platformOverride = (method, path) =>
      method === 'PUT' ? { status: 409, json: { error: { code: 'accounting_required_by_pos', message } } } : before(method, path);
    const res = await sw('adm', 'pos', { on: false });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toEqual({ code: 'accounting_required_by_pos', message });
  });
});

describe("the console's Requests page (platform_product_requests_routes.js)", () => {
  const T = '8ee5cddc-5016-4e43-8a40-cc92a1d9fb0c';
  const T_HR = '99999999-9999-4999-8999-999999999999';
  const R_OPS = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const R_HR = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const R_CRM = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const R_OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const R_FLEET = '12121212-1212-4121-8121-121212121212';
  const R_PROPERTY = '34343434-3434-4343-8343-343434343434';
  const ADMIN = { email: 'admin@org_figbloom.co.ke', name: 'Admin of Figbloom', role: 'accounting_admin' };
  const platformRequest = (id: string, module: string, tenantId: string, name: string) => ({
    id, tenant_id: tenantId, module, status: 'requested', note: module === 'operations' ? 'For the warehouse' : null,
    requested_by: { sub: 'sub-mike', email: 'mike@figbloom.org', name: 'Mike' },
    created_at: '2026-12-09T08:00:00.000Z', decided_at: null, decided_by: null, reason: null,
    tenant: { id: tenantId, slug: 'x', legal_name: `${name} Ltd`, display_name: name, status: 'active' }, module_status: null,
  });
  let open: Row[] = [];
  let decided: Row[] = [];
  const rq = (as: string | null, path = '', init: { method?: string; body?: unknown } = {}) => call(as, path, init, requestsBase);
  const decide = (as: string, id: string, what: string, body: unknown = {}) => rq(as, `/${id}/${what}`, { method: 'POST', body });
  const writes = () => fake.apiCalls.filter((c) => c.method !== 'GET');

  beforeEach(() => {
    open = [
      platformRequest(R_OPS, 'operations', T, 'Figbloom Digital Group'),
      platformRequest(R_HR, 'hr', T_HR, 'Acme'),
      platformRequest(R_CRM, 'crm', T_HR, 'Acme'),
      platformRequest(R_OTHER, 'projects', T_HR, 'Acme'),
      platformRequest(R_FLEET, 'fleet', T_HR, 'Figbloom Digital Group'),
      platformRequest(R_PROPERTY, 'property', T_HR, 'Acme'),
    ];
    decided = [];
    fake.orgs[0] = org(FIGBLOOM, 'active', 'org_figbloom', { tenants: [{ id: T, name: 'x', links: [{ module: 'accounting', local_tenant_id: 'org_figbloom' }] }] });
    fake.platformOverride = (method, path) => {
      if (method === 'GET' && path.startsWith('/product-requests?')) return { status: 200, json: { requests: open, counts: { requested: open.length } } };
      const one = path.match(/^\/product-requests\/([^/?]+)$/);
      if (method === 'GET' && one) {
        const found = [...open, ...decided].find((r) => r.id === one[1]);
        return found ? { status: 200, json: { request: found } } : { status: 404, json: { error: { code: 'request_not_found', message: 'No such product request' } } };
      }
      if (method === 'GET' && path === `/tenants/${T}`) {
        return { status: 200, json: { tenant: { id: T }, modules: [{ module: 'accounting', status: 'active' }], links: [{ module: 'accounting', local_tenant_id: 'org_figbloom' }] } };
      }
      if (method === 'GET' && path === `/tenants/${T_HR}`) return { status: 200, json: { tenant: { id: T_HR }, modules: [], links: [{ module: 'hr', local_tenant_id: 'hr-1' }] } };
      if (method === 'PUT' && path === `/tenants/${T}/modules/operations`) return { status: 200, json: { module: {}, event: null, request: { id: R_OPS, status: 'approved' } } };
      if (method === 'PUT' && path === `/tenants/${T_HR}/modules/fleet`) return { status: 200, json: { module: {}, event: {}, request: { id: R_FLEET, status: 'approved' } } };
      if (method === 'POST' && /^\/product-requests\/[^/]+\/(decline|approve)$/.test(path)) return { status: 200, json: { request: {} } };
      return null;
    };
  });

  it('lists every open request for any console role, with only the fields the page needs, and who may decide', async () => {
    const res = await rq('view');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.can_decide).toBe(false);
    expect(body.requests[0]).toEqual({
      id: R_OPS, module: 'operations', status: 'requested',
      company: { platform_tenant_id: T, name: 'Figbloom Digital Group', status: 'active' },
      requested_by: { name: 'Mike', email: 'mike@figbloom.org' }, note: 'For the warehouse', created_at: '2026-12-09T08:00:00.000Z',
      module_status: null, decided_elsewhere: false, can_switch_on: true,
    });
    expect(body.requests[1]).toMatchObject({ module: 'hr', decided_elsewhere: true, can_switch_on: false });
    expect(body.requests[4]).toMatchObject({ module: 'fleet', decided_elsewhere: false, can_switch_on: true });
    expect(body.requests[5]).toMatchObject({ module: 'property', decided_elsewhere: true, can_switch_on: false });
    expect(JSON.stringify(body)).not.toContain('sub-mike');
    expect((await (await rq('adm')).json()).can_decide).toBe(true);
    expect((await rq(null)).status).toBe(401);
    expect(fake.apiCalls.find((c) => c.path.startsWith('/product-requests'))!.path).toBe('/product-requests?status=requested&limit=200');
  });

  it("approves Operations: switched on with request_id and the organisation's admin", async () => {
    const res = await decide('adm', R_OPS, 'approve');
    expect(res.status).toBe(200);
    expect((await res.json()).request).toMatchObject({ id: R_OPS, status: 'approved' });
    expect(writes().map((c) => [c.method, c.path, c.body])).toEqual([
      ['PUT', `/tenants/${T}/modules/operations`, { status: 'active', admins: [ADMIN], actor_email: 'adm@figbloom.org', request_id: R_OPS }],
    ]);
  });

  it("approves Fleet on the request's own account, with no Accounting organisation and no admins named", async () => {
    const res = await decide('own', R_FLEET, 'approve');
    expect(res.status).toBe(200);
    expect((await res.json()).request).toMatchObject({ id: R_FLEET, module: 'fleet', status: 'approved' });
    expect(writes().map((c) => [c.method, c.path, c.body])).toEqual([
      ['PUT', `/tenants/${T_HR}/modules/fleet`, { status: 'active', request_id: R_FLEET, actor_email: 'own@figbloom.org' }],
    ]);
    // no Accounting lookups for Fleet
    expect(fake.apiCalls.some((c) => c.path === `/tenants/${T_HR}`)).toBe(false);
  });

  it('declines and marks done Fleet requests; Property stays decided by the product', async () => {
    expect((await decide('adm', R_FLEET, 'decline', { reason: 'Not yet' })).status).toBe(200);
    expect((await decide('adm', R_FLEET, 'mark-done')).status).toBe(200);
    expect(writes().map((c) => [c.path, c.body])).toEqual([
      [`/product-requests/${R_FLEET}/decline`, { reason: 'Not yet', actor_email: 'adm@figbloom.org' }],
      [`/product-requests/${R_FLEET}/approve`, { actor_email: 'adm@figbloom.org' }],
    ]);
    expect((await (await decide('own', R_PROPERTY, 'approve')).json()).error.code).toBe('decided_elsewhere');
  });

  it('refuses to approve without an admin (no_admin), a company that is not an Accounting organisation, or a product not switched on here', async () => {
    fake.organizations = fake.organizations.map((o) => (o.id === 'org_figbloom' ? { ...o, admin: null } : o));
    expect((await (await decide('adm', R_OPS, 'approve')).json()).error.code).toBe('no_admin');
    const other = await (await decide('adm', R_OTHER, 'approve')).json();
    expect(other.error.code).toBe('not_an_accounting_organization');
    expect(other.error.message).toMatch(/Mark as done/);
    expect((await (await decide('adm', R_CRM, 'approve')).json()).error.code).toBe('cannot_switch_on_here');
    expect(writes()).toEqual([]);
  });

  it('declines with an optional reason and marks done, recorded under the caller', async () => {
    expect((await decide('own', R_CRM, 'decline', { reason: '  Not in Uganda yet ' })).status).toBe(200);
    expect((await decide('own', R_CRM, 'decline')).status).toBe(200);
    expect((await decide('adm', R_OPS, 'mark-done', { reason: 'On for its Accounting organisation' })).status).toBe(200);
    expect(writes().map((c) => [c.path, c.body])).toEqual([
      [`/product-requests/${R_CRM}/decline`, { reason: 'Not in Uganda yet', actor_email: 'own@figbloom.org' }],
      [`/product-requests/${R_CRM}/decline`, { actor_email: 'own@figbloom.org' }],
      [`/product-requests/${R_OPS}/approve`, { reason: 'On for its Accounting organisation', actor_email: 'adm@figbloom.org' }],
    ]);
  });

  it('only approve_companies decides; HR (decided by the product), closed and unknown requests are refused', async () => {
    for (const as of ['sup', 'view']) {
      for (const what of ['approve', 'decline', 'mark-done']) expect((await decide(as, R_OPS, what)).status).toBe(403);
    }
    for (const what of ['approve', 'decline', 'mark-done']) expect((await (await decide('own', R_HR, what)).json()).error.code).toBe('decided_elsewhere');
    expect((await (await decide('own', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'decline')).json()).error.code).toBe('request_not_found');
    // read one by one, so a request past the list's first 200 is still found; a decided one is refused
    const R_DONE = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    decided = [{ ...platformRequest(R_DONE, 'pos', T, 'Figbloom Digital Group'), status: 'declined' }];
    const done = await (await decide('own', R_DONE, 'decline')).json();
    expect(done.error.code).toBe('request_not_open');
    expect(done.error.message).toMatch(/it was declined/);
    // the role is checked before the input: a support login with a bad reason is a 403, not a 400
    expect((await decide('sup', R_CRM, 'decline', { reason: 42 })).status).toBe(403);
    expect((await decide('view', R_CRM, 'mark-done', { reason: 'x'.repeat(501) })).status).toBe(403);
    expect((await decide('own', 'nope', 'decline')).status).toBe(400);
    expect((await (await decide('no-email', R_CRM, 'decline')).json()).error.code).toBe('no_actor_email');
    expect((await (await decide('own', R_CRM, 'decline', { reason: 'x'.repeat(501) })).json()).error.code).toBe('invalid_reason');
    expect(writes()).toEqual([]);
  });
});
