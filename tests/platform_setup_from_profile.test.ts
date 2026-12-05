// @vitest-environment node
//
// platform.module.enabled with the company profile (platform_events_routes.js, ERP/PORTAL_CONTRACT.md 11.3):
//   PLATFORM_SETUP_FROM_PROFILE off   exactly as before: platform_enable_hr(), the profile ignored
//   on                                platform_setup_hr() with the profile, the branches and the source
//   source "portal" / "signup"        passed as that, not guessed as "schools"
//   PLATFORM_MEMBERS_ENABLED on       everyone already in the company is reported after the link; a failure that may
//                                     work later fails the event (the platform sends it again)
// The database is a fake store, the platform a fake client (the SQL is tested in supabase/tests/platform_setup_hr).
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-key';

const PT = '7a1c2a4e-3b7d-4c1e-9a55-2d8f0e7b9c10';
type Row = Record<string, unknown>;

let mod: typeof import('../platform_events_routes.js');
let PlatformError: new (status: number, code: string, message: string) => Error;

const calls: { fn: string; args: Row }[] = [];
const store = {
  enableHr: async (args: Row) => {
    calls.push({ fn: 'enableHr', args });
    return { tenant_id: 'hr-1', slug: 'kiruti', name: args.name, created: true, invited: 1 };
  },
  setupHr: async (args: Row) => {
    calls.push({ fn: 'setupHr', args });
    return { tenant_id: 'hr-1', slug: 'kiruti', name: args.name, created: true, invited: 1, profile: { filled: ['tax_pin', 'city'], left: [], branches_added: 2 } };
  },
};
const platformCalls: { method: string; path: string; body: unknown }[] = [];
const platform = {
  call: async (method: string, path: string, body: unknown) => {
    platformCalls.push({ method, path, body });
    return {};
  },
};
let reported: Row[] = [];
let reportAnswer: () => Promise<unknown> = async () => ({ sent: 2, skipped: 1, failed: 0, errors: [] });
const reportMembers = async (company: Row) => {
  reported.push(company);
  return reportAnswer();
};

const PROFILE = { legal_name: 'Kiruti Farms Limited', country: 'KE', tax_pin: 'P051234567X', city: 'Nairobi', currency: 'KES', financial_year_start_month: 1 };
const BRANCHES = [{ id: 'b1', name: 'Head office', is_head_office: true, status: 'active' }];
const event = (data: Row) => ({ type: 'platform.module.enabled', id: 'evt-1', platform_tenant_id: PT, tenant_local_id: null, data: { module: 'hr', ...data } });
const apply = (data: Row, env: Row = {}) =>
  mod.applyEvent(event(data), { store: store as never, platform: platform as never, timeoutMs: 1000, env: env as never, reportMembers: reportMembers as never });

beforeAll(async () => {
  mod = await import('../platform_events_routes.js');
  PlatformError = (await import('../platform_client.js')).PlatformError as never;
});
beforeEach(() => {
  calls.length = 0;
  platformCalls.length = 0;
  reported = [];
  reportAnswer = async () => ({ sent: 2, skipped: 1, failed: 0, errors: [] });
});

describe('PLATFORM_SETUP_FROM_PROFILE off (the default)', () => {
  it('is exactly as before: platform_enable_hr, the profile ignored, no member reports', async () => {
    const result = await apply({ tenant: { name: 'Kiruti Farms Limited', slug: 'kiruti' }, admins: [{ email: 'Owner@Kiruti.example', role: 'owner' }], source: 'portal', profile: PROFILE, branches: BRANCHES });
    expect(calls).toEqual([{ fn: 'enableHr', args: { platformTenantId: PT, name: 'Kiruti Farms Limited', slug: 'kiruti', admins: [{ email: 'owner@kiruti.example' }], source: 'schools' } }]);
    expect(platformCalls).toEqual([{ method: 'PUT', path: `/tenants/${PT}/links/hr`, body: { local_tenant_id: 'hr-1', local_slug: 'kiruti' } }]);
    expect(reported).toEqual([]);
    expect(result).toBe('company hr-1 created, 1 admin(s) invited, linked');
  });
});

describe('PLATFORM_SETUP_FROM_PROFILE on', () => {
  const env = { PLATFORM_SETUP_FROM_PROFILE: 'on' };
  it('sets the company up from the profile and branches, then links it', async () => {
    const result = await apply({ tenant: { name: 'Kiruti Farms Limited', slug: 'kiruti' }, admins: [{ email: 'owner@kiruti.example', role: 'owner' }], source: 'portal', profile: PROFILE, branches: BRANCHES }, env);
    expect(calls).toEqual([{ fn: 'setupHr', args: {
      platformTenantId: PT, name: 'Kiruti Farms Limited', slug: 'kiruti', admins: [{ email: 'owner@kiruti.example' }], source: 'portal', profile: PROFILE, branches: BRANCHES,
    } }]);
    expect(platformCalls.map((c) => c.path)).toEqual([`/tenants/${PT}/links/hr`]);
    expect(result).toBe('company hr-1 created, 1 admin(s) invited, linked, profile: 2 field(s) filled, 2 branch(es) added');
  });
  it('takes the name from the profile when the event has no tenant name', async () => {
    await apply({ profile: PROFILE }, env);
    expect(calls[0].args.name).toBe('Kiruti Farms Limited');
  });
  it('an event without a profile still works (profile and branches null)', async () => {
    await apply({ tenant: { name: 'Plain Co' }, source: 'console' }, env);
    expect(calls[0].args).toMatchObject({ profile: null, branches: null, source: 'schools' });
  });
  it('a refusal without any name', async () => {
    await expect(apply({ profile: {} }, env)).rejects.toMatchObject({ status: 400, code: 'invalid_event' });
  });
});

describe('setupSource()', () => {
  it('a portal request or a self sign-up is that, not a guess of schools', () => {
    expect(mod.setupSource({ source: 'portal', admins: [{ role: 'portal_requester' }] })).toBe('portal');
    expect(mod.setupSource({ source: 'signup', admins: [{ role: 'owner' }] })).toBe('signup');
  });
  it('a product HR maps still wins, named or hinted by the admins\' roles', () => {
    expect(mod.setupSource({ source: 'fleet' })).toBe('fleet');
    expect(mod.setupSource({ source: 'portal', admins: [{ role: 'property_manager' }] })).toBe('property');
    expect(mod.setupSource({ product: 'schools', source: 'portal' })).toBe('schools');
  });
  it('the console with no hint keeps the old guess', () => {
    expect(mod.setupSource({ source: 'console' })).toBe('schools');
    expect(mod.setupSource({})).toBe('schools');
  });
});

describe('PLATFORM_MEMBERS_ENABLED on', () => {
  const env = { PLATFORM_SETUP_FROM_PROFILE: 'on', PLATFORM_MEMBERS_ENABLED: 'on' };
  it('reports everyone already in the company after the link', async () => {
    const result = await apply({ tenant: { name: 'Kiruti Farms Limited' }, profile: PROFILE }, env);
    expect(reported).toEqual([expect.objectContaining({ tenant_id: 'hr-1' })]);
    expect(result).toContain('members: 2 sent, 1 skipped');
  });
  it('a platform failure that may work later fails the event, so the platform sends it again', async () => {
    reportAnswer = async () => {
      throw new PlatformError(502, 'platform_unavailable', 'down');
    };
    await expect(apply({ tenant: { name: 'Kiruti Farms Limited' } }, env)).rejects.toBeInstanceOf(PlatformError);
  });
  it('also with the profile set-up off', async () => {
    await apply({ tenant: { name: 'Kiruti Farms Limited' } }, { PLATFORM_MEMBERS_ENABLED: 'on' });
    expect(calls[0].fn).toBe('enableHr');
    expect(reported).toHaveLength(1);
  });
});
