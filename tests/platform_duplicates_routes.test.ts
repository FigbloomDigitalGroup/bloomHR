// @vitest-environment node
//
// Duplicate companies in the console (platform_duplicates_routes.js, design 5.7): Owner and Admin list likely duplicates,
// preview a merge (the platform's dry run) and merge, named on the platform as console:<email>. Cognito's token
// endpoint and the platform API are fake HTTP servers here.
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

const CLIENT_ID = '24bd770dufp2irb5m5tia1nr88';
const CLIENT_SECRET = 'console-client-secret-0123456789abcdefghijkl';
const DUP = '11111111-1111-4111-8111-111111111111';
const KEEP = '22222222-2222-4222-8222-222222222222';

const company = (id: string, extra: Row = {}) => ({
  id, legal_name: 'Figbloom Digital Group', display_name: null, status: 'active', created_at: '2026-11-01T08:00:00.000Z',
  modules: [], links: [], owners: ['sub-1'], ...extra,
});
const plan = {
  duplicate: { id: DUP, legal_name: 'Figbloom Digital Group' },
  target: { id: KEEP, legal_name: 'Figbloom Digital Group' },
  links: [], modules: [{ module: 'crm', action: 'add', duplicate_status: 'active', target_status: null, result_status: 'active' }],
  organization: { action: 'none' }, members: [{ user_sub: 'sub-1', action: 'add', before: null, after: { role: 'owner', status: 'active' } }],
  member_products: [], requests: [], details: { copied: {}, kept_target: [] }, branches: { action: 'none', count: 0 }, proposals_superseded: 0, repointed: [], notes: [],
};

const fake = {
  tokenCalls: [] as { headers: IncomingMessage['headers']; body: string }[],
  apiCalls: [] as { method: string; path: string; body: Row }[],
  pairs: [] as Row[],
  override: null as null | ((method: string, path: string, body: Row) => { status: number; json?: unknown } | null),
};
let fakeServer: Server;
let fakeUrl: string;
let server: Server;
let base: string;
let mod: typeof import('../platform_duplicates_routes.js');
let groups: typeof import('../platform_school_groups_routes.js');
const logs: string[] = [];

beforeAll(async () => {
  fakeServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const reply = (status: number, json: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      if (req.url === '/oauth2/token') {
        fake.tokenCalls.push({ headers: req.headers, body: raw });
        return reply(200, { access_token: `tok-${fake.tokenCalls.length}`, expires_in: 3600, token_type: 'Bearer' });
      }
      const body = raw ? JSON.parse(raw) : {};
      fake.apiCalls.push({ method: req.method || '', path: req.url || '', body });
      const o = fake.override?.(req.method || '', req.url || '', body);
      if (o) return reply(o.status, o.json);
      if (req.method === 'GET' && req.url === '/tenant-duplicates') return reply(200, { pairs: fake.pairs });
      const m = req.url?.match(/^\/tenants\/([^/]+)\/merge$/);
      if (req.method === 'POST' && m) {
        return reply(200, { dry_run: body.dry_run, already_merged: false, can_merge: true, changed: !body.dry_run, blockers: [], plan, events: [{ id: 'e' }] });
      }
      return reply(404, { error: { code: 'not_found', message: 'Not found' } });
    });
  });
  await new Promise<void>((resolve) => fakeServer.listen(0, resolve));
  fakeUrl = `http://127.0.0.1:${(fakeServer.address() as AddressInfo).port}`;

  const express = (await import('express')).default;
  mod = await import('../platform_duplicates_routes.js');
  groups = await import('../platform_school_groups_routes.js');
  const app = express();
  app.use(express.json());
  app.use('/api/platform/duplicates', mod.default);
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/platform/duplicates`;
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
    { id: 'no-email', email: null },
  ];
  state.platform_admins = [
    { user_id: 'own', role: 'owner' },
    { user_id: 'adm', role: 'admin' },
    { user_id: 'sup', role: 'support' },
    { user_id: 'view', role: 'viewer' },
    { user_id: 'no-email', role: 'owner' },
  ];
  fake.tokenCalls = [];
  fake.apiCalls = [];
  fake.override = null;
  fake.pairs = [
    {
      reasons: ['same_name', 'same_owner'],
      a: company(DUP, { modules: [{ module: 'crm', status: 'active' }] }),
      b: company(KEEP, { created_at: '2026-11-19T08:00:00.000Z', modules: [{ module: 'accounting', status: 'active' }, { module: 'hr', status: 'active' }], links: ['accounting', 'hr'] }),
    },
  ];
  process.env.PLATFORM_API_URL = `${fakeUrl}/`;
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
  for (const line of logs) {
    expect(line).not.toContain(CLIENT_SECRET);
    expect(line).not.toMatch(/tok-\d/);
  }
});

const call = (as: string | null, path = '', init: { method?: string; body?: unknown } = {}) =>
  fetch(`${base}${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(as ? { authorization: `Bearer ${as}` } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
const merges = () => fake.apiCalls.filter((c) => c.method === 'POST');

describe('GET /api/platform/duplicates', () => {
  it('lists likely duplicates and suggests keeping the one more products are linked to', async () => {
    const res = await call('adm');
    expect(res.status).toBe(200);
    const { pairs } = await res.json();
    expect(pairs).toHaveLength(1);
    expect(pairs[0].reasons).toEqual(['same_name', 'same_owner']);
    expect(pairs[0].suggested_keep).toBe(KEEP);
    expect(pairs[0].b).toMatchObject({ id: KEEP, links: ['accounting', 'hr'], owners: 1 });
    // the owners' subs never reach the browser, only how many
    expect(JSON.stringify(pairs)).not.toContain('sub-1');
  });

  it('Owner and Admin only', async () => {
    expect((await call(null)).status).toBe(401);
    for (const who of ['sup', 'view']) {
      const res = await call(who);
      expect(res.status).toBe(403);
      expect((await res.json()).error.message).toMatch(/owner or admin/);
    }
    expect(fake.apiCalls).toHaveLength(0);
  });
});

describe('preview and merge', () => {
  it('preview is the platform dry run, named with your email; nothing changes', async () => {
    const res = await call('own', '/preview', { method: 'POST', body: { duplicate_id: DUP, keep_id: KEEP } });
    expect(res.status).toBe(200);
    const report = await res.json();
    expect(report).toMatchObject({ can_merge: true, changed: false, blockers: [] });
    expect(report.plan.modules[0]).toMatchObject({ module: 'crm', action: 'add' });
    expect(merges()).toEqual([
      expect.objectContaining({ path: `/tenants/${DUP}/merge`, body: { into: KEEP, reason: 'Preview in the console', dry_run: true, actor_email: 'own@figbloom.org' } }),
    ]);
  });

  it('merge needs a reason, and sends it with your email', async () => {
    const none = await call('adm', '/merge', { method: 'POST', body: { duplicate_id: DUP, keep_id: KEEP } });
    expect(none.status).toBe(400);
    expect((await none.json()).error.code).toBe('reason_required');
    expect(merges()).toHaveLength(0);
    const res = await call('adm', '/merge', { method: 'POST', body: { duplicate_id: DUP, keep_id: KEEP, reason: '  The owner asked on 9 Dec  ' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ changed: true });
    expect(merges()[0].body).toEqual({ into: KEEP, reason: 'The owner asked on 9 Dec', dry_run: false, actor_email: 'adm@figbloom.org' });
  });

  it('refuses bad input and other roles before calling the platform', async () => {
    const post = (as: string, body: unknown, path = '/merge') => call(as, path, { method: 'POST', body });
    expect((await post('sup', { duplicate_id: DUP, keep_id: KEEP, reason: 'x' })).status).toBe(403);
    expect((await post('view', { duplicate_id: DUP, keep_id: KEEP }, '/preview')).status).toBe(403);
    expect((await (await post('own', { duplicate_id: 'nope', keep_id: KEEP, reason: 'x' })).json()).error.code).toBe('invalid_company_id');
    expect((await (await post('own', { duplicate_id: DUP, keep_id: DUP.toUpperCase(), reason: 'x' })).json()).error.code).toBe('same_company');
    expect((await (await post('own', { duplicate_id: DUP, keep_id: KEEP, reason: 'x'.repeat(501) })).json()).error.code).toBe('invalid_reason');
    expect((await (await post('no-email', { duplicate_id: DUP, keep_id: KEEP, reason: 'x' })).json()).error.code).toBe('no_actor_email');
    expect(merges()).toHaveLength(0);
  });

  it("passes the platform's refusal through (a blocked merge changes nothing)", async () => {
    fake.override = (method, path) =>
      method === 'POST' && path.endsWith('/merge')
        ? { status: 409, json: { error: { code: 'merge_blocked', message: 'Both companies are linked to accounting, as different accounting companies' } } }
        : null;
    const res = await call('own', '/merge', { method: 'POST', body: { duplicate_id: DUP, keep_id: KEEP, reason: 'same company' } });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toEqual({ code: 'merge_blocked', message: 'Both companies are linked to accounting, as different accounting companies' });
  });
});

describe('suggestKeep', () => {
  it('more links, then more products, then the older one', () => {
    const c = (id: string, links: string[], modules: number, created: string) => ({ id, links, modules: Array.from({ length: modules }, () => ({ module: 'x', status: 'active' })), created_at: created }) as never;
    expect(mod.suggestKeep(c('a', ['hr'], 1, '2026-02'), c('b', [], 3, '2026-01'))).toBe('a');
    expect(mod.suggestKeep(c('a', [], 1, '2026-01'), c('b', [], 3, '2026-02'))).toBe('b');
    expect(mod.suggestKeep(c('a', [], 1, '2026-03'), c('b', [], 1, '2026-02'))).toBe('b');
  });
});

describe('stuck deliveries', () => {
  it('passes supersede_pending only when asked, and shows the pending deliveries', async () => {
    fake.override = (method, path, body) =>
      method === 'POST' && path.endsWith('/merge')
        ? { status: 200, json: { already_merged: false, can_merge: true, changed: !body.dry_run, blockers: [], plan: { ...plan, pending_deliveries: [{ id: '9', module: 'fleet', type: 'platform.member.changed', attempts: 7, has_address: true, blocking: true }] } } }
        : null;
    const res = await call('own', '/preview', { method: 'POST', body: { duplicate_id: DUP, keep_id: KEEP, supersede_pending: true } });
    expect((await res.json()).plan.pending_deliveries).toEqual([{ module: 'fleet', type: 'platform.member.changed', attempts: 7, blocking: true }]);
    expect(merges()[0].body.supersede_pending).toBe(true);
    await call('own', '/merge', { method: 'POST', body: { duplicate_id: DUP, keep_id: KEEP, reason: 'same company' } });
    expect(merges()[1].body).not.toHaveProperty('supersede_pending');
    await call('own', '/merge', { method: 'POST', body: { duplicate_id: DUP, keep_id: KEEP, reason: 'same company', supersede_pending: 'yes' } });
    expect(merges()[2].body).not.toHaveProperty('supersede_pending');
  });
});
