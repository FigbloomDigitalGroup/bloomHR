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
  app.use('/api/figbloom-bar', mod.createFigbloomBarRouter({ store, auth: auth as never, env }));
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
