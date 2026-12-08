// @vitest-environment node
//
// Figbloom Support in the console (platform_helpdesk_routes.js): the caller is a signed-in platform admin whose console
// role allows the call; the backend calls Helpdesk's console API with the shared secret and the caller's own email from
// their session, only on allow-listed routes, query parameters and body fields. Helpdesk is a fake HTTP server here.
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

const SECRET = 'helpdesk-console-secret-0123456789abcdef';

const fake = {
  calls: [] as { method: string; url: string; headers: IncomingMessage['headers']; body: Row | null }[],
  override: null as null | ((method: string, url: string) => { status: number; json?: unknown; delayMs?: number } | null),
};
let fakeServer: Server;
let fakeUrl: string;
let server: Server;
let base: string;
let slowBase: string;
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
      const body = raw ? JSON.parse(raw) : null;
      const url = req.url || '';
      fake.calls.push({ method: req.method || '', url, headers: req.headers, body });
      if (req.headers['x-platform-secret'] !== SECRET) return reply(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
      const o = fake.override?.(req.method || '', url);
      if (o) return reply(o.status, o.json, o.delayMs);
      const path = url.replace(/^\/help\/api\/console/, '');
      if (path === '/badge') return reply(200, { newUnassigned: 2, overdue: 1, mine: 3, feedbackNew: 0, total: 3 });
      if (path.startsWith('/tickets?') || path === '/tickets') return reply(200, { tickets: [] });
      if (/^\/tickets\/\d+(\/messages)?$/.test(path)) return reply(200, { ticket: { number: Number(path.split('/')[2]) }, team: [] });
      if (path.startsWith('/summary')) return reply(200, { tenantId: 't1', open: 2, overdue: 1, oldestOpen: null });
      if (path === '/sla') return reply(200, { sla: [] });
      if (path === '/team') return reply(200, { team: [] });
      return reply(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
    });
  });
  await new Promise<void>((resolve) => fakeServer.listen(0, resolve));
  fakeUrl = `http://127.0.0.1:${(fakeServer.address() as AddressInfo).port}`;

  const express = (await import('express')).default;
  const mod = await import('../platform_helpdesk_routes.js');
  const app = express();
  app.use(express.json());
  app.use('/api/platform/support', mod.default);
  app.use('/slow/support', mod.createHelpdeskRouter({ timeoutMs: 150 }));
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `${root}/api/platform/support`;
  slowBase = `${root}/slow/support`;
});
afterAll(() => {
  server.close();
  fakeServer.closeAllConnections();
  fakeServer.close();
});

beforeEach(() => {
  state.authUsers = [
    { id: 'own', email: 'Own@Figbloom.org' },
    { id: 'sup', email: 'sup@figbloom.org' },
    { id: 'view', email: 'view@figbloom.org' },
    { id: 'company-admin', email: 'admin@a.co' },
    { id: 'no-email', email: null },
  ];
  state.platform_admins = [
    { user_id: 'own', role: 'owner' },
    { user_id: 'sup', role: 'support' },
    { user_id: 'view', role: 'viewer' },
    { user_id: 'no-email', role: 'owner' },
  ];
  fake.calls = [];
  fake.override = null;
  process.env.HELPDESK_API_URL = `${fakeUrl}/help/api/console/`;
  process.env.HELPDESK_CONSOLE_SECRET = SECRET;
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
    expect(line).not.toContain(SECRET);
    expect(line).not.toContain('printer is on fire');
  }
});

const call = (as: string | null, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}, root = base) =>
  fetch(`${root}${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(as ? { authorization: `Bearer ${as}` } : {}), ...(init.headers ?? {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

describe('who may call', () => {
  it('refuses without a session, and anyone who is not a platform admin, before calling Helpdesk', async () => {
    expect((await call(null, '/badge')).status).toBe(401);
    expect((await call('company-admin', '/badge')).status).toBe(403);
    expect(fake.calls).toHaveLength(0);
  });

  it('lets any console role read, but only support and above reply or change a ticket', async () => {
    expect((await call('view', '/tickets')).status).toBe(200);
    const r = await call('view', '/tickets/12/messages', { method: 'POST', body: { kind: 'NOTE', body: 'hi' } });
    expect(r.status).toBe(403);
    expect((await call('view', '/tickets/12', { method: 'PATCH', body: { status: 'OPEN' } })).status).toBe(403);
    expect(fake.calls.map((c) => c.method)).toEqual(['GET']);
    expect((await call('sup', '/tickets/12', { method: 'PATCH', body: { status: 'OPEN' } })).status).toBe(200);
  });

  it('keeps SLA settings and the team to console owners and admins', async () => {
    expect((await call('sup', '/sla', { method: 'PUT', body: { restoreStandard: true } })).status).toBe(403);
    expect((await call('sup', '/team', { method: 'PUT', body: { email: 'a@figbloom.org', role: 'AGENT' } })).status).toBe(403);
    expect(fake.calls).toHaveLength(0);
    expect((await call('own', '/sla', { method: 'PUT', body: { restoreStandard: true } })).status).toBe(200);
  });

  it('refuses a login with no email', async () => {
    expect((await call('no-email', '/badge')).status).toBe(403);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('what Helpdesk gets', () => {
  it('sends the shared secret and the caller\'s own email from the session, never one from the browser', async () => {
    const r = await call('own', '/badge', { headers: { 'x-console-staff': 'someone-else@figbloom.org', 'x-platform-secret': 'nope' } });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ total: 3 });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].url).toBe('/help/api/console/badge');
    expect(fake.calls[0].headers['x-platform-secret']).toBe(SECRET);
    expect(fake.calls[0].headers['x-console-staff']).toBe('own@figbloom.org');
  });

  it('passes only the allow-listed query parameters on', async () => {
    const r = await call('own', '/tickets?kind=PROBLEM&assignee=me&overdue=1&q=printer%20is%20on%20fire&tenantId=t-1&evil=1&take=99999');
    expect(r.status).toBe(200);
    const url = new URL(fake.calls[0].url, 'http://x');
    expect(url.pathname).toBe('/help/api/console/tickets');
    expect([...url.searchParams.keys()].sort()).toEqual(['assignee', 'kind', 'overdue', 'q', 'tenantId']);
  });

  it('refuses a bad filter value without calling Helpdesk', async () => {
    for (const q of ['kind=SPAM', 'status=DELETED', 'tenantId=a%2Fb', 'assignee=not-an-email']) {
      const r = await call('own', `/tickets?${q}`);
      expect(r.status, q).toBe(400);
      expect((await r.json()).error.code).toBe('VALIDATION_FAILED');
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('takes a ticket number only as a positive integer', async () => {
    for (const n of ['0', '-1', '1.5', 'abc', '..%2Fsla', '12345678901']) {
      expect((await call('own', `/tickets/${n}`)).status, n).toBe(400);
    }
    expect(fake.calls).toHaveLength(0);
    expect((await call('own', '/tickets/42')).status).toBe(200);
    expect(fake.calls[0].url).toBe('/help/api/console/tickets/42');
  });

  it('sends only the allow-listed body fields', async () => {
    await call('sup', '/tickets/7', { method: 'PATCH', body: { priority: 'HIGH', assigneeEmail: 'Tech@Figbloom.org', organizationId: 'x' } });
    expect(fake.calls[0].body).toEqual({ priority: 'HIGH', assigneeEmail: 'tech@figbloom.org' });
    await call('sup', '/tickets/7/messages', { method: 'POST', body: { kind: 'REPLY', body: 'printer is on fire', authorId: 'x' } });
    expect(fake.calls[1].body).toEqual({ kind: 'REPLY', body: 'printer is on fire' });
    const bad = await call('sup', '/tickets/7/messages', { method: 'POST', body: { kind: 'EMAIL', body: 'x' } });
    expect(bad.status).toBe(400);
    expect(fake.calls).toHaveLength(2);
  });

  it('is no open proxy: other paths and methods are not Helpdesk calls', async () => {
    expect((await call('own', '/tickets', { method: 'POST', body: { subject: 'x' } })).status).toBe(404);
    expect((await call('own', '/tickets/1', { method: 'DELETE' })).status).toBe(404);
    expect((await call('own', '/anything/else')).status).toBe(404);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('answers', () => {
  it('passes Helpdesk\'s error codes through', async () => {
    fake.override = () => ({ status: 403, json: { error: { code: 'NOT_AN_AGENT', message: 'You are not on Figbloom Support' } } });
    let r = await call('own', '/badge');
    expect(r.status).toBe(403);
    expect((await r.json()).error.code).toBe('NOT_AN_AGENT');
    fake.override = () => ({ status: 503, json: { error: { code: 'DESK_NOT_SET_UP', message: 'No desk' } } });
    r = await call('own', '/badge');
    expect(r.status).toBe(503);
    expect((await r.json()).error.code).toBe('DESK_NOT_SET_UP');
  });

  it("gives the caller's Helpdesk role from the badge, never probing the SLA settings", async () => {
    fake.override = (_m, url) => (url.endsWith('/badge') ? { status: 200, json: { total: 0, role: 'TECHNICAL' } } : null);
    expect(await (await call('own', '/me')).json()).toEqual({ role: 'TECHNICAL' });
    expect(fake.calls.map((c) => c.url)).toEqual(['/help/api/console/badge']);
    fake.override = (_m, url) => (url.endsWith('/badge') ? { status: 200, json: { total: 0, role: 'ROOT' } } : null);
    expect(await (await call('own', '/me')).json()).toEqual({ role: null });
    fake.override = null; // an older Helpdesk: no role
    expect(await (await call('own', '/me')).json()).toEqual({ role: null });
  });

  it.each(['HELPDESK_API_URL', 'HELPDESK_CONSOLE_SECRET'])('without %s: 503 support_not_set_up, and Helpdesk is not called', async (name) => {
    process.env[name] = '';
    const r = await call('own', '/badge');
    expect(r.status).toBe(503);
    expect((await r.json()).error.code).toBe('support_not_set_up');
    expect(fake.calls).toHaveLength(0);
  });

  it('a refused secret is a 502 the caller can do nothing about', async () => {
    fake.override = () => ({ status: 401, json: { error: { code: 'UNAUTHORIZED', message: 'no' } } });
    const r = await call('own', '/badge');
    expect(r.status).toBe(502);
  });

  it('times out', async () => {
    fake.override = () => ({ status: 200, json: {}, delayMs: 400 });
    const r = await call('own', '/tickets?q=printer%20is%20on%20fire', {}, slowBase);
    expect(r.status).toBe(502);
    expect((await r.json()).error.code).toBe('support_unavailable');
  });
});
