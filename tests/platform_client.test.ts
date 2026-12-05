// @vitest-environment node
//
// platform_client.js through the real client, with a fake fetch (Cognito's token endpoint and the platform API):
//   401                                   the token is dropped, the call tried once more, then the credential's 502
//   403 without the platform's error body API Gateway refusing the token (scope): the same
//   403 with the platform's error body    the platform's decision about this request: PlatformError(403, code,
//                                         message), never retried, the token kept
// and, end to end, scripts/register-hr-companies-on-platform.mjs --link --apply when the platform company doesn't have
// HR switched on (403 "This account does not have hr"): "waiting for the console", not a 502.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-key';

const API = 'https://platform.test';
const TOKEN_URL = 'https://auth.test/oauth2/token';
const SETTINGS = {
  PLATFORM_API_URL: API,
  PLATFORM_TOKEN_URL: TOKEN_URL,
  PLATFORM_CLIENT_ID: 'hr-client',
  PLATFORM_CLIENT_SECRET: 'hr-secret-not-real',
};
const saved: Record<string, string | undefined> = {};

type Answer = { status: number; body?: unknown };
let tokensIssued = 0;
let apiCalls: { method: string; path: string; token: string; body: unknown }[] = [];
let answer: (method: string, path: string, n: number) => Answer = () => ({ status: 200, body: {} });

const json = (status: number, body: unknown) =>
  new Response(body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const fakeFetch = async (input: string | URL, init: RequestInit = {}) => {
  const url = String(input);
  if (url === TOKEN_URL) {
    tokensIssued += 1;
    return json(200, { access_token: `token-${tokensIssued}`, expires_in: 3600 });
  }
  const path = url.slice(API.length);
  const method = init.method ?? 'GET';
  const token = String((init.headers as Record<string, string>)?.authorization ?? '').replace('Bearer ', '');
  apiCalls.push({ method, path, token, body: init.body ? JSON.parse(String(init.body)) : undefined });
  const a = answer(method, path, apiCalls.length);
  return json(a.status, a.body);
};

let mod: typeof import('../platform_client.js');
const client = () => mod.createPlatformClient({
  clientIdEnv: 'PLATFORM_CLIENT_ID', clientSecretEnv: 'PLATFORM_CLIENT_SECRET', scope: 'platform/tenants.write',
  tag: '[test]', who: 'Figbloom HR', notConnected: 'not connected',
});

beforeAll(async () => {
  for (const [k, v] of Object.entries(SETTINGS)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  mod = await import('../platform_client.js');
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  tokensIssued = 0;
  apiCalls = [];
  answer = () => ({ status: 200, body: {} });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the credential: only a refusal of the token itself', () => {
  it('a 401 drops the token, tries once more with a new one, then is the credential 502', async () => {
    answer = () => ({ status: 401, body: { message: 'Unauthorized' } });
    const c = client();
    const err = await c.call('PUT', '/tenants/x/links/hr', { local_tenant_id: 'hr-1' }).catch((e) => e);
    expect(err).toBeInstanceOf(mod.PlatformError);
    expect(err).toMatchObject({ status: 502, code: 'platform_unavailable', message: "The Figbloom platform refused figbloom hr's connection. Check its settings." });
    expect(apiCalls.map((c) => c.token)).toEqual(['token-1', 'token-2']);
  });
  it('a 401 that a new token fixes: the call succeeds', async () => {
    answer = (_m, _p, n) => (n === 1 ? { status: 401, body: { error: { code: 'unauthorized', message: 'Token expired' } } } : { status: 200, body: { ok: true } });
    expect(await client().call('GET', '/tenants/x/modules')).toEqual({ ok: true });
    expect(apiCalls.map((c) => c.token)).toEqual(['token-1', 'token-2']);
  });
  it("a 403 without the platform's error body (API Gateway: the token's scope) is treated like a 401", async () => {
    answer = () => ({ status: 403, body: { message: 'Forbidden' } });
    const err = await client().call('POST', '/events', { type: 'hr.x.y' }).catch((e) => e);
    expect(err).toMatchObject({ status: 502, code: 'platform_unavailable' });
    expect(apiCalls).toHaveLength(2);
  });
  it('an empty 403 too', async () => {
    answer = () => ({ status: 403 });
    expect(await client().call('GET', '/x').catch((e) => e)).toMatchObject({ status: 502, code: 'platform_unavailable' });
    expect(apiCalls).toHaveLength(2);
  });
  it("logs what the gateway said (never the token)", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    answer = () => ({ status: 403, body: { message: 'Forbidden' } });
    await client().call('GET', '/x').catch(() => {});
    const logged = error.mock.calls.flat().join(' ');
    expect(logged).toContain('gateway said: Forbidden');
    expect(logged).not.toMatch(/token-\d/);
  });
});

describe('a 403 from something in front of the platform (not a token refusal)', () => {
  it('"Missing Authentication Token" (no such route): a 502, not retried, the gateway message logged', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    answer = () => ({ status: 403, body: { message: 'Missing Authentication Token' } });
    const err = await client().call('GET', '/no-such-route').catch((e) => e);
    expect(err).toMatchObject({ status: 502, code: 'platform_unavailable', message: "The Figbloom platform's gateway refused the request. Check the platform address and route." });
    expect(apiCalls).toHaveLength(1);
    expect(error.mock.calls.flat().join(' ')).toContain('gateway said: Missing Authentication Token');
  });
  it('a firewall page that is not JSON: the same, its text logged without the tags', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    answer = () => ({ status: 403, body: '<html><body><h1>Request blocked</h1> by the firewall</body></html>' });
    expect(await client().call('GET', '/x').catch((e) => e)).toMatchObject({ status: 502, code: 'platform_unavailable' });
    expect(apiCalls).toHaveLength(1);
    expect(error.mock.calls.flat().join(' ')).toContain('gateway said: Request blocked by the firewall');
  });
});

describe("the platform's own 403: a decision about this request", () => {
  it('is PlatformError(403, code, message), not retried, the token kept', async () => {
    answer = () => ({ status: 403, body: { error: { code: 'forbidden', message: 'This account does not have hr' } } });
    const c = client();
    const err = await c.call('PUT', '/tenants/pt-1/links/hr', { local_tenant_id: 'hr-1' }).catch((e) => e);
    expect(err).toBeInstanceOf(mod.PlatformError);
    expect(err).toMatchObject({ status: 403, code: 'forbidden', message: 'This account does not have hr' });
    expect(apiCalls).toHaveLength(1);
    // the next call reuses the same token
    answer = () => ({ status: 200, body: {} });
    await c.call('GET', '/x');
    expect(tokensIssued).toBe(1);
  });
  it('other 4xx are unchanged', async () => {
    answer = () => ({ status: 409, body: { error: { code: 'local_id_linked_elsewhere', message: 'linked to another' } } });
    expect(await client().call('PUT', '/x', {}).catch((e) => e)).toMatchObject({ status: 409, code: 'local_id_linked_elsewhere' });
  });
  it('a platform 403 with an odd code is still the platform\'s answer: passed on as platform_error', async () => {
    answer = () => ({ status: 403, body: { error: { code: 'Not-Allowed!', message: 'Only an owner of this account can do this' } } });
    const err = await client().call('PUT', '/x', {}).catch((e) => e);
    expect(err).toMatchObject({ status: 403, code: 'platform_error', message: 'Only an owner of this account can do this' });
    expect(apiCalls).toHaveLength(1);
  });
  it('credentialRefused() and refusalKind()', () => {
    expect(mod.credentialRefused(401, { error: { code: 'unauthorized', message: 'x' } })).toBe(true);
    expect(mod.credentialRefused(403, { message: 'Forbidden' }, '{"message":"Forbidden"}')).toBe(true);
    expect(mod.credentialRefused(403, null, '')).toBe(true);
    expect(mod.credentialRefused(403, { error: { code: 'forbidden', message: 'Only an owner' } }, 'x')).toBe(false);
    expect(mod.credentialRefused(404, null, '')).toBe(false);
    expect(mod.refusalKind(403, { error: { code: 'ODD', message: 'x' } }, 'x')).toBe('platform');
    expect(mod.refusalKind(403, { message: 'Missing Authentication Token' }, 'x')).toBe('gateway');
    expect(mod.refusalKind(403, null, '<html>blocked</html>')).toBe('gateway');
  });
});

describe('register-hr-companies-on-platform --link --apply, through the real client', () => {
  const HR = '00000000-0000-4000-8000-000000000021';
  const PT = '00000000-0000-4000-8000-000000000121';
  it('a platform company without HR: kept in HR and "waiting for the console", not a 502', async () => {
    answer = (method, path) =>
      method === 'PUT' && path === `/tenants/${PT}/links/hr`
        ? { status: 403, body: { error: { code: 'forbidden', message: 'This account does not have hr' } } }
        : { status: 200, body: {} };
    const companies = [{ id: HR, name: 'Odd Co', slug: 'odd-co', status: 'active', platform_tenant_id: null as string | null, kra_pin: null }];
    const store = {
      companies: async () => companies.map((c) => ({ ...c })),
      setPlatformTenant: async (id: string, pt: string) => {
        companies.find((c) => c.id === id)!.platform_tenant_id = pt;
      },
    };
    const script = await import('../scripts/register-hr-companies-on-platform.mjs');
    const members = await import('../platform_members.js');
    const lines: string[] = [];
    const totals = await script.run({
      apply: true, links: [{ hr: HR, platform: PT }], store, platform: client(), members, memberStore: {} as never,
      log: (l: string) => lines.push(l),
    } as never);
    expect(totals).toMatchObject({ waiting_for_console: 1, linked: 0, failed: 0 });
    expect(companies[0].platform_tenant_id).toBe(PT);
    expect(lines.join(' | ')).toContain('Switch HR on for it in the console');
    expect(apiCalls.filter((c) => c.path === `/tenants/${PT}/links/hr`)).toHaveLength(1);
  });
  for (const message of ['Only an owner of this account can do this', 'This client speaks for hr, not fleet', 'Product services only', 'This account does not have fleet']) {
    it(`any other 403 ("${message}"): failed, HR keeps no platform tenant`, async () => {
      answer = (method, path) =>
        method === 'PUT' && path === `/tenants/${PT}/links/hr`
          ? { status: 403, body: { error: { code: 'forbidden', message } } }
          : { status: 200, body: {} };
      const companies = [{ id: HR, name: 'Odd Co', slug: 'odd-co', status: 'active', platform_tenant_id: null as string | null, kra_pin: null }];
      const store = {
        companies: async () => companies.map((c) => ({ ...c })),
        setPlatformTenant: async (id: string, pt: string) => {
          companies.find((c) => c.id === id)!.platform_tenant_id = pt;
        },
      };
      const script = await import('../scripts/register-hr-companies-on-platform.mjs');
      const members = await import('../platform_members.js');
      const lines: string[] = [];
      const totals = await script.run({
        apply: true, links: [{ hr: HR, platform: PT }], store, platform: client(), members, memberStore: {} as never,
        log: (l: string) => lines.push(l),
      } as never);
      expect(totals).toMatchObject({ waiting_for_console: 0, linked: 0, failed: 1 });
      expect(companies[0].platform_tenant_id).toBeNull();
      expect(lines.join(' | ')).toContain(message);
    });
  }
  it('hrNotSwitchedOn() matches only the platform\'s exact refusal', async () => {
    const script = await import('../scripts/register-hr-companies-on-platform.mjs');
    expect(script.hrNotSwitchedOn(new mod.PlatformError(403, 'forbidden', 'This account does not have hr'))).toBe(true);
    expect(script.hrNotSwitchedOn(new mod.PlatformError(403, 'forbidden', 'This account does not have fleet'))).toBe(false);
    expect(script.hrNotSwitchedOn(new mod.PlatformError(403, 'platform_error', 'This account does not have hr'))).toBe(false);
    expect(script.hrNotSwitchedOn(new mod.PlatformError(502, 'platform_unavailable', 'This account does not have hr'))).toBe(false);
  });
});
