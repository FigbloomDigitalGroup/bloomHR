// @vitest-environment node
//
// GET /api/mpesa/status: a server holds one company's M-Pesa details, so only that company hears it is set up and sees
// the paybill; another company never sees it.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const people = [
  { user_id: 'own', email: 'a@own.co', role: 'ADMIN', account_status: 'ACTIVE', tenant_id: 'tenant-own' },
  { user_id: 'other', email: 'a@other.co', role: 'ADMIN', account_status: 'ACTIVE', tenant_id: 'tenant-other' },
  { user_id: 'manager', email: 'm@own.co', role: 'MANAGER', account_status: 'ACTIVE', tenant_id: 'tenant-own' },
];
vi.mock('@supabase/supabase-js', () => {
  const table = (rows: Record<string, unknown>[]) => {
    const filters: [string, unknown][] = [];
    const b: Record<string, unknown> = {
      select: () => b,
      eq: (k: string, v: unknown) => (filters.push([k, v]), b),
      maybeSingle: async () => ({ data: rows.find((r) => filters.every(([k, v]) => r[k] === v)) ?? null, error: null }),
    };
    return b;
  };
  return {
    createClient: () => ({
      // the bearer token is simply the caller's user id in these tests
      auth: { getUser: async (t: string) => ({ data: { user: people.some((p) => p.user_id === t) ? { id: t } : null }, error: null }) },
      from: (name: string) =>
        table(name === 'user_profiles' ? people : name === 'role_permissions' ? [{ tenant_id: 'tenant-own', role_name: 'MANAGER', permissions: ['dashboard'] }] : []),
    }),
  };
});

Object.assign(process.env, {
  ENV_FILE: 'does-not-exist.env', SUPABASE_URL: 'http://fake', SUPABASE_SERVICE_ROLE_KEY: 'fake', DEFAULT_TENANT_ID: 'tenant-own',
  MPESA_CONSUMER_KEY: 'k', MPESA_CONSUMER_SECRET: 's', MPESA_INITIATOR_NAME: 'i', MPESA_SECURITY_CREDENTIAL: 'c', MPESA_SHORTCODE: '600111',
  MPESA_B2C_RESULT_URL: 'https://x/r', MPESA_B2C_QUEUE_TIMEOUT_URL: 'https://x/t',
});

let base = '';
let server: Server;
beforeAll(async () => {
  const { buildApp } = await import('../app.js');
  const { default: mpesaRouter } = await import('../mpesa.js');
  server = createServer(buildApp({ mpesaRouter }) as never);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server?.close());

const status = (token?: string) => fetch(`${base}/api/mpesa/status`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });

describe('M-Pesa status', () => {
  it("tells the company whose M-Pesa it is, with its paybill", async () => {
    expect(await (await status('own')).json()).toEqual({ connected: true, paybill: '600111' });
  });

  it("tells another company it isn't set up, without the paybill", async () => {
    expect(await (await status('other')).json()).toEqual({ connected: false, paybill: null });
  });

  it('refuses someone signed out, or without Mpesa Zap', async () => {
    expect((await status()).status).toBe(401);
    expect((await status('manager')).status).toBe(403);
  });
});
