// @vitest-environment node
//
// GET /api/figbloom-bar/context (figbloom_bar_routes.js): off unless FIGBLOOM_BAR is on; only for a signed-in person;
// their own Figbloom account and their current company's platform tenant; never cached.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-key';

let server: Server;
let base = '';
const env: Record<string, string> = {};
let HttpError: new (status: number, message: string) => Error;
let subs: Record<string, string> = {};
let canSignIn: Record<string, boolean> = {};
let switchFails = false;
const switchStore = {
  canSignIn: async (sub: string) => {
    if (switchFails) throw new Error('auth user: 500 down');
    return !!canSignIn[sub];
  },
};
let allowed = true;
const allow = () => allowed;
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
  app.use('/api/figbloom-bar', mod.createFigbloomBarRouter({ store, switchStore, auth: auth as never, env, allow }));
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
    switchFails = false;
    allowed = true;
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
  it("never the caller's own Figbloom account", async () => {
    env.FIGBLOOM_BAR = 'on';
    subs = { 'u-jane': OK };
    expect((await post({ portalSub: OK.toUpperCase() }, 'jane')).status).toBe(400);
  });
  it('rate-limited per caller (429)', async () => {
    env.FIGBLOOM_BAR = 'on';
    allowed = false;
    expect((await post({ portalSub: OK }, 'jane')).status).toBe(429);
  });
  it("when it can't tell: a 5xx, never a quiet no", async () => {
    env.FIGBLOOM_BAR = 'on';
    switchFails = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await post({ portalSub: OK }, 'jane')).status).toBe(500);
    vi.restoreAllMocks();
  });
});

describe('perMinuteLimiter()', () => {
  it('10 a minute per caller, then again after a minute', async () => {
    const mod = await import('../figbloom_bar_routes.js');
    let t = 0;
    const allowOne = mod.perMinuteLimiter(10, () => t);
    for (let i = 0; i < 10; i += 1) expect(allowOne('u1')).toBe(true);
    expect(allowOne('u1')).toBe(false);
    expect(allowOne('u2')).toBe(true);
    t = 60 * 1000 + 1;
    expect(allowOne('u1')).toBe(true);
  });
});
