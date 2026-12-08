// @vitest-environment node
//
// platform.module.enabled with the company profile (platform_events_routes.js, ERP/PORTAL_CONTRACT.md 11.3):
//   PLATFORM_SETUP_FROM_PROFILE off   exactly as before: platform_enable_hr(), the profile ignored
//   on                                platform_setup_hr() with the profile, the branches and the source
//   source                            Schools only when the event says Schools; portal, signup, console, payment or
//                                     none is a standalone company (decided by Mike, 2026-12-05)
//   PLATFORM_MEMBERS_ENABLED on       reporting everyone already in the company is started after the link, with the
//                                     event's platform client, and never waited for: the event is answered at once and
//                                     a failure never fails it
// The database is a fake store, the platform a fake client (the SQL is tested in supabase/tests/platform_setup_hr).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
let reportedWith: unknown[] = [];
const reportMembers = async (company: Row, client: unknown) => {
  reported.push(company);
  reportedWith.push(client);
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
  reportedWith = [];
  reportAnswer = async () => ({ sent: 2, skipped: 1, failed: 0, errors: [] });
});

describe('PLATFORM_SETUP_FROM_PROFILE off (the default)', () => {
  it('is as before: platform_enable_hr, the profile ignored, no member reports; a standalone source is passed as it is', async () => {
    const result = await apply({ tenant: { name: 'Kiruti Farms Limited', slug: 'kiruti' }, admins: [{ email: 'Owner@Kiruti.example', role: 'owner' }], source: 'portal', profile: PROFILE, branches: BRANCHES });
    // enabledSource() no longer says schools for a standalone source (platform_enable_hr() still files a source it doesn't know as schools)
    expect(calls).toEqual([{ fn: 'enableHr', args: { platformTenantId: PT, name: 'Kiruti Farms Limited', slug: 'kiruti', admins: [{ email: 'owner@kiruti.example', role: 'owner' }], source: 'portal' } }]);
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
      platformTenantId: PT, name: 'Kiruti Farms Limited', slug: 'kiruti', admins: [{ email: 'owner@kiruti.example', role: 'owner' }], source: 'portal', profile: PROFILE, branches: BRANCHES,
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
    expect(calls[0].args).toMatchObject({ profile: null, branches: null, source: 'console' });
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
  it('the console with no product hint is a standalone HR company, not Schools (Mike, 2026-12-05)', () => {
    expect(mod.setupSource({ source: 'console' })).toBe('console');
    expect(mod.setupSource({ source: 'payment' })).toBe('payment');
    expect(mod.setupSource({})).toBe('console');
    expect(mod.setupSource({ source: 'something-new' })).toBe('console');
  });
  it('Schools only when the event says Schools', () => {
    expect(mod.setupSource({ source: 'schools' })).toBe('schools');
    expect(mod.setupSource({ source: 'console', source_module: 'schools' })).toBe('schools');
  });
  it('a console switch-on is passed to platform_setup_hr as console', async () => {
    await apply({ source: 'console', tenant: { name: 'Kiruti Farms Limited' } }, { PLATFORM_SETUP_FROM_PROFILE: 'on' });
    expect(calls[0]).toMatchObject({ fn: 'setupHr', args: { source: 'console' } });
  });
});

describe('PLATFORM_MEMBERS_ENABLED on', () => {
  const env = { PLATFORM_SETUP_FROM_PROFILE: 'on', PLATFORM_MEMBERS_ENABLED: 'on' };
  afterEach(() => vi.restoreAllMocks());
  it("starts reporting everyone already in the company after the link, with the event's own platform client", async () => {
    const result = await apply({ tenant: { name: 'Kiruti Farms Limited' }, profile: PROFILE }, env);
    await vi.waitFor(() => expect(reported).toEqual([expect.objectContaining({ tenant_id: 'hr-1' })]));
    expect(reportedWith).toEqual([platform]);
    expect(platformCalls.map((c) => c.path)).toEqual([`/tenants/${PT}/links/hr`]);
    expect(result).toContain('members report started');
  });
  it('the event is answered without waiting for the report', async () => {
    let finish: (v: unknown) => void = () => {};
    reportAnswer = () => new Promise((resolve) => {
      finish = resolve;
    });
    const result = await apply({ tenant: { name: 'Kiruti Farms Limited' } }, env);
    expect(result).toContain('linked');
    finish({ sent: 0, skipped: 0, failed: 0, errors: [] });
  });
  it('a platform failure never fails the event: it is logged with the command that sends it again', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    reportAnswer = async () => {
      throw new PlatformError(502, 'platform_unavailable', 'down');
    };
    await expect(apply({ tenant: { name: 'Kiruti Farms Limited' } }, env)).resolves.toContain('linked');
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(String(error.mock.calls[0])).toContain('node scripts/report-platform-members.mjs --tenant hr-1 --apply');
  });
  it('also with the profile set-up off', async () => {
    await apply({ tenant: { name: 'Kiruti Farms Limited' } }, { PLATFORM_MEMBERS_ENABLED: 'on' });
    expect(calls[0].fn).toBe('enableHr');
    await vi.waitFor(() => expect(reported).toHaveLength(1));
  });
});
