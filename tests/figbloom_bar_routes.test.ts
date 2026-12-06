// @vitest-environment node
//
// GET /api/figbloom-bar/context (figbloom_bar_routes.js): off unless FIGBLOOM_BAR is on; only for a signed-in person;
// their own Figbloom account and their current company's platform tenant; never cached.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-key';

let server: Server;
let base = '';
const env: Record<string, string> = {};
let HttpError: new (status: number, message: string) => Error;
let subs: Record<string, string> = {};
let canSignIn: Record<string, boolean> = {};
const switchStore = { canSignIn: async (sub: string) => !!canSignIn[sub] };
const store = {
  subOf: async (userId: string) => subs[userId] ?? null,
  platformTenantOf: async (tenantId: string) => (tenantId === 'hr-1' ? '7a1c2a4e-3b7d-4c1e-9a55-2d8f0e7b9c10' : null),
};
const auth = async (req: { headers: Record<string, string> }) => {
  const who = req.headers.authorization?.replace('Bearer ', '');
  if (who === 'jane') return { id: 'u-jane', tenantId: 'hr-1' };
  if (who === 'own') return { id: 'u-own', tenantId: 'hr-2' };
  if (who === 'left') throw new HttpError(403, 'Your account is not active');
  throw new HttpError(401, 'Missing bearer token');
};

beforeAll(async () => {
  const mod = await import('../figbloom_bar_routes.js');
  HttpError = (await import('../admin_routes.js')).HttpError as never;
  const app = express();
  app.use(express.json());
  app.use('/api/figbloom-bar', mod.createFigbloomBarRouter({ store, switchStore, auth: auth as never, env }));
  server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/figbloom-bar/context`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  delete env.FIGBLOOM_BAR;
  subs = { 'u-jane': 'sub-jane' };
});

const get = async (as?: string) => {
  const res = await fetch(base, { headers: as ? { authorization: `Bearer ${as}` } : {} });
  return { status: res.status, body: await res.json(), cache: res.headers.get('cache-control') };
};

describe('GET /api/figbloom-bar/context', () => {
  it('is off (404) unless FIGBLOOM_BAR is on', async () => {
    expect((await get('jane')).status).toBe(404);
  });
  it('answers the person\'s own sub and company, never cached', async () => {
    env.FIGBLOOM_BAR = 'on';
    expect(await get('jane')).toEqual({ status: 200, body: { sub: 'sub-jane', company: '7a1c2a4e-3b7d-4c1e-9a55-2d8f0e7b9c10' }, cache: 'private, no-store' });
  });
  it('nulls for a login with no Figbloom account in a company not linked', async () => {
    env.FIGBLOOM_BAR = 'on';
    expect((await get('own')).body).toEqual({ sub: null, company: null });
  });
  it('needs a signed-in person: the error code follows the status', async () => {
    env.FIGBLOOM_BAR = 'on';
    expect(await get()).toMatchObject({ status: 401, body: { error: { code: 'unauthorized' } } });
    expect(await get('left')).toMatchObject({ status: 403, body: { error: { code: 'forbidden' } } });
  });
  it('reads the switch like every other stage 1 switch (on, true, yes, 1)', async () => {
    for (const value of ['true', 'YES', '1', ' on ']) {
      env.FIGBLOOM_BAR = value;
      expect((await get('jane')).status).toBe(200);
    }
    for (const value of ['off', 'false', '0', '']) {
      env.FIGBLOOM_BAR = value;
      expect((await get('jane')).status).toBe(404);
    }
  });
});

describe('one reading for every stage 1 switch', () => {
  it('the web app reads VITE_FIGBLOOM_BAR exactly as the server reads its switches (switches.js)', async () => {
    const server = await import('../switches.js');
    const web = await import('../src/lib/figbloomBar');
    for (const value of ['on', 'On', 'true', 'yes', '1', ' 1 ', 'off', 'false', '0', '', undefined, null, 'enabled']) {
      expect(web.switchOn(value)).toBe(server.switchOn(value));
    }
  });
});

describe('POST /api/figbloom-bar/can-switch', () => {
  const OK = '11111111-1111-4111-8111-111111111111';
  const NO = '22222222-2222-4222-8222-222222222222';
  const post = async (body: unknown, as?: string) => {
    const res = await fetch(base.replace('/context', '/can-switch'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(as ? { authorization: `Bearer ${as}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json(), cache: res.headers.get('cache-control') };
  };
  beforeEach(() => {
    canSignIn = { [OK]: true };
  });
  it('off (404) unless FIGBLOOM_BAR is on', async () => {
    expect((await post({ portalSub: OK }, 'jane')).status).toBe(404);
  });
  it('yes or no only, never cached', async () => {
    env.FIGBLOOM_BAR = 'on';
    expect(await post({ portalSub: OK }, 'jane')).toEqual({ status: 200, body: { ok: true }, cache: 'private, no-store' });
    expect((await post({ portalSub: NO }, 'jane')).body).toEqual({ ok: false });
  });
  it('needs a signed-in person and a Figbloom account id', async () => {
    env.FIGBLOOM_BAR = 'on';
    expect((await post({ portalSub: OK })).status).toBe(401);
    expect((await post({ portalSub: 'not-a-sub' }, 'jane')).status).toBe(400);
  });
});


describe('supabaseSwitchStore().canSignIn(): the checks a Figbloom sign-in meets', () => {
  type Row = Record<string, unknown>;
  const SUB = '11111111-1111-4111-8111-111111111111';
  let tables: Record<string, Row[]> = {};
  let authUser: Row | null = null;
  const query = (table: string) => {
    const filters: [string, unknown, 'eq' | 'ilike'][] = [];
    const rows = () => (tables[table] ?? []).filter((r) => filters.every(([k, v, op]) => {
      const key = k.replace(/"/g, '');
      return op === 'eq' ? r[key] === v : String(r[key] ?? '').toLowerCase() === String(v).toLowerCase();
    }));
    const q = {
      select: () => q,
      eq: (k: string, v: unknown) => (filters.push([k, v, 'eq']), q),
      ilike: (k: string, v: unknown) => (filters.push([k, v, 'ilike']), q),
      maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
      then: (resolve: (v: unknown) => unknown) => resolve({ data: rows(), error: null }),
    };
    return q;
  };
  const db = { from: query, auth: { admin: { getUserById: async () => ({ data: { user: authUser }, error: null }) } } };
  let store: { canSignIn: (sub: string) => Promise<boolean> };
  beforeAll(async () => {
    store = (await import('../figbloom_bar_routes.js')).supabaseSwitchStore(db as never);
  });
  beforeEach(() => {
    tables = {
      identity_links: [{ user_id: 'u1', pool: 'customers', sub: SUB }],
      memberships: [{ user_id: 'u1', tenant_id: 't1', role: 'STAFF', account_status: 'ACTIVE' }],
      tenants: [{ id: 't1', status: 'active' }],
      employees: [{ tenant_id: 't1', 'Work Email': 'a@acme.example', Status: 'Active', 'Termination Date': null }],
    };
    authUser = { id: 'u1', email: 'A@acme.example', banned_until: null };
  });
  it('a linked, active login in an active company, still working there: yes', async () => {
    expect(await store.canSignIn(SUB)).toBe(true);
  });
  it('no HR login for that Figbloom account: no', async () => {
    tables.identity_links = [];
    expect(await store.canSignIn(SUB)).toBe(false);
  });
  it('blocked, suspended, in a company that is not active, or has left: no', async () => {
    authUser = { ...authUser, banned_until: '2999-01-01T00:00:00Z' };
    expect(await store.canSignIn(SUB)).toBe(false);
    authUser = { ...authUser, banned_until: null };
    tables.memberships[0].account_status = 'SUSPENDED';
    expect(await store.canSignIn(SUB)).toBe(false);
    tables.memberships[0].account_status = 'ACTIVE';
    tables.tenants[0].status = 'suspended';
    expect(await store.canSignIn(SUB)).toBe(false);
    tables.tenants[0].status = 'active';
    tables.employees[0].Status = 'Terminated';
    expect(await store.canSignIn(SUB)).toBe(false);
  });
  it('an ADMIN is not held to the employee record', async () => {
    tables.memberships[0].role = 'ADMIN';
    tables.employees[0].Status = 'Terminated';
    expect(await store.canSignIn(SUB)).toBe(true);
  });
});
