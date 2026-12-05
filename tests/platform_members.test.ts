// @vitest-environment node
//
// HR's members on the Figbloom platform (platform_members.js, ERP/PORTAL_CONTRACT.md 4.2): who counts (a login in the
// company with a Figbloom account), what is sent (PUT /products/hr/tenants/{id}/members), only for linked companies,
// never by email, never failing the caller, and the whole-company plan the backfill and platform.module.enabled use.
// The database is a fake store, the platform a fake client.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-key';

const PT = '7a1c2a4e-3b7d-4c1e-9a55-2d8f0e7b9c10';
const ON = { PLATFORM_MEMBERS_ENABLED: 'on' };
type Row = Record<string, unknown>;

let mod: typeof import('../platform_members.js');
let PlatformError: new (status: number, code: string, message: string) => Error;

const db = {
  companies: new Map<string, Row>(),
  memberships: [] as Row[],
  subs: new Map<string, string>(),
  fail: false,
};
const store = {
  company: async (id: string) => {
    if (db.fail) throw new Error('database down');
    return db.companies.get(id) ?? null;
  },
  linkedCompanies: async () => [...db.companies.values()].filter((c) => c.platform_tenant_id),
  membership: async (t: string, u: string) => db.memberships.find((m) => m.tenant_id === t && m.user_id === u) ?? null,
  membershipsOf: async (u: string) => db.memberships.filter((m) => m.user_id === u),
  membersOf: async (t: string) => db.memberships.filter((m) => m.tenant_id === t),
  subsOf: async (ids: string[]) => new Map(ids.filter((id) => db.subs.has(id)).map((id) => [id, db.subs.get(id)!])),
};
const platform = {
  calls: [] as { method: string; path: string; body: Row }[],
  answer: null as null | ((path: string, body: Row) => unknown),
  call: async (method: string, path: string, body: Row) => {
    platform.calls.push({ method, path, body });
    const a = platform.answer?.(path, body);
    if (a instanceof Error) throw a;
    return a ?? { matched: true };
  },
};
const deps = { store: store as never, platform: platform as never };

beforeAll(async () => {
  mod = await import('../platform_members.js');
  PlatformError = (await import('../platform_client.js')).PlatformError as never;
});
beforeEach(() => {
  db.companies = new Map([
    ['hr-1', { id: 'hr-1', name: 'Kiruti Farms', status: 'active', platform_tenant_id: PT }],
    ['hr-2', { id: 'hr-2', name: 'Not Linked Ltd', status: 'active', platform_tenant_id: null }],
  ]);
  db.memberships = [
    { user_id: 'u-admin', tenant_id: 'hr-1', role: 'ADMIN', account_status: 'ACTIVE' },
    { user_id: 'u-staff', tenant_id: 'hr-1', role: 'STAFF', account_status: 'ACTIVE' },
    { user_id: 'u-gone', tenant_id: 'hr-1', role: 'ADMIN', account_status: 'DEACTIVATED' },
    { user_id: 'u-nosub', tenant_id: 'hr-1', role: 'STAFF', account_status: 'ACTIVE' },
    { user_id: 'u-admin', tenant_id: 'hr-2', role: 'ADMIN', account_status: 'ACTIVE' },
  ];
  db.subs = new Map([['u-admin', 'sub-admin'], ['u-staff', 'sub-staff'], ['u-gone', 'sub-gone']]);
  db.fail = false;
  platform.calls = [];
  platform.answer = null;
});
afterEach(() => vi.restoreAllMocks());

describe('memberBody(): who is a member, and an admin', () => {
  it('an ACTIVE login is active; ADMIN is the admin role', () => {
    expect(mod.memberBody('s', { role: 'ADMIN', account_status: 'ACTIVE' })).toEqual({ sub: 's', status: 'active', is_admin: true });
    expect(mod.memberBody('s', { role: 'HR', account_status: 'ACTIVE' })).toEqual({ sub: 's', status: 'active', is_admin: false });
  });
  it('a suspended, deactivated or deleted login is removed (and never an admin)', () => {
    expect(mod.memberBody('s', { role: 'ADMIN', account_status: 'SUSPENDED' })).toEqual({ sub: 's', status: 'removed', is_admin: false });
    expect(mod.memberBody('s', { role: 'STAFF', account_status: 'DEACTIVATED' })).toEqual({ sub: 's', status: 'removed', is_admin: false });
    expect(mod.memberBody('s', null)).toEqual({ sub: 's', status: 'removed', is_admin: false });
  });
});

describe('reportMember()', () => {
  it('off (the default): nothing is read or sent', async () => {
    expect(await mod.reportMember({ tenantId: 'hr-1', userId: 'u-admin', ...deps, env: {} as never })).toBe('off');
    expect(platform.calls).toEqual([]);
  });
  it('sends the person by sub to the company\'s members route', async () => {
    expect(await mod.reportMember({ tenantId: 'hr-1', userId: 'u-admin', ...deps, env: ON as never })).toBe('sent');
    expect(platform.calls).toEqual([{ method: 'PUT', path: '/products/hr/tenants/hr-1/members', body: { sub: 'sub-admin', status: 'active', is_admin: true } }]);
  });
  it('never by email: a login without a Figbloom account is skipped', async () => {
    expect(await mod.reportMember({ tenantId: 'hr-1', userId: 'u-nosub', ...deps, env: ON as never })).toBe('skipped: no Figbloom account');
    expect(platform.calls).toEqual([]);
  });
  it('only companies linked to the platform', async () => {
    expect(await mod.reportMember({ tenantId: 'hr-2', userId: 'u-admin', ...deps, env: ON as never })).toBe('skipped: company not linked');
    expect(platform.calls).toEqual([]);
  });
  it('a login just deleted is removed, with the sub read before', async () => {
    expect(await mod.reportMember({ tenantId: 'hr-1', userId: 'u-deleted', sub: 'sub-deleted', ...deps, env: ON as never })).toBe('sent');
    expect(platform.calls[0].body).toEqual({ sub: 'sub-deleted', status: 'removed', is_admin: false });
  });
  it('the platform\'s 404 (no link there, not an account) is skipped and logged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    platform.answer = () => new PlatformError(404, 'tenant_not_found', 'No customer account is linked');
    expect(await mod.reportMember({ tenantId: 'hr-1', userId: 'u-admin', ...deps, env: ON as never })).toBe('skipped: tenant_not_found');
    expect(warn).toHaveBeenCalled();
  });
  it('never rejects: a platform failure is logged with the IDs and the command that sends it again', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    platform.answer = () => new PlatformError(502, 'platform_unavailable', 'down');
    expect(await mod.reportMember({ tenantId: 'hr-1', userId: 'u-staff', ...deps, env: ON as never })).toBe('failed');
    const line = error.mock.calls.flat().join(' ');
    expect(line).toContain('company hr-1, login u-staff');
    expect(line).toContain('node scripts/report-platform-members.mjs --tenant hr-1 --apply');
    expect(line).not.toContain('sub-staff');
  });
  it('never rejects on a database failure either', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    db.fail = true;
    expect(await mod.reportMember({ tenantId: 'hr-1', userId: 'u-staff', ...deps, env: ON as never })).toBe('failed');
  });
});

describe('reportPerson(): after a Figbloom sign-in', () => {
  it('reports each linked company the person is in, with the sub from the sign-in', async () => {
    expect(await mod.reportPerson({ userId: 'u-admin', sub: 'sub-from-token', ...deps, env: ON as never })).toEqual(['sent', 'skipped: company not linked']);
    expect(platform.calls).toEqual([{ method: 'PUT', path: '/products/hr/tenants/hr-1/members', body: { sub: 'sub-from-token', status: 'active', is_admin: true } }]);
  });
  it('off: nothing', async () => {
    expect(await mod.reportPerson({ userId: 'u-admin', sub: 's', ...deps, env: {} as never })).toEqual([]);
  });
});

describe('subBeforeRemoval()', () => {
  it('reads the sub only when reporting is on', async () => {
    expect(await mod.subBeforeRemoval('u-staff', { store: store as never, env: ON as never })).toBe('sub-staff');
    expect(await mod.subBeforeRemoval('u-staff', { store: store as never, env: {} as never })).toBeNull();
  });
  it('a failed lookup is null, never an error', async () => {
    const broken = { subsOf: async () => { throw new Error('down'); } };
    expect(await mod.subBeforeRemoval('u-staff', { store: broken as never, env: ON as never })).toBeNull();
  });
});

describe('a whole company (backfill, platform.module.enabled)', () => {
  it('plans every login: active, removed, and those without a Figbloom account skipped', async () => {
    expect(await mod.planCompany(store as never, db.companies.get('hr-1') as never)).toEqual([
      { user_id: 'u-admin', body: { sub: 'sub-admin', status: 'active', is_admin: true } },
      { user_id: 'u-staff', body: { sub: 'sub-staff', status: 'active', is_admin: false } },
      { user_id: 'u-gone', body: { sub: 'sub-gone', status: 'removed', is_admin: false } },
      { user_id: 'u-nosub', skip: 'no Figbloom account yet' },
    ]);
  });
  it('a company not linked plans nothing', async () => {
    expect(await mod.planCompany(store as never, db.companies.get('hr-2') as never)).toEqual([]);
  });
  it('sends the plan and counts; one failure does not stop the rest', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    platform.answer = (_path, body) => (body.sub === 'sub-staff' ? new PlatformError(503, 'platform_unavailable', 'down') : { matched: true });
    const company = db.companies.get('hr-1') as never;
    const r = await mod.sendPlan(platform as never, company, await mod.planCompany(store as never, company));
    expect(r).toMatchObject({ sent: 2, skipped: 1, failed: 1 });
    expect(platform.calls).toHaveLength(3);
  });
  it('stopOnUnavailable throws the first failure that may work later', async () => {
    platform.answer = () => new PlatformError(502, 'platform_unavailable', 'down');
    const company = db.companies.get('hr-1') as never;
    await expect(mod.sendPlan(platform as never, company, await mod.planCompany(store as never, company), { stopOnUnavailable: true })).rejects.toBeInstanceOf(PlatformError);
  });
  it('sending twice sends the same thing (the platform\'s route is an upsert)', async () => {
    const company = db.companies.get('hr-1') as never;
    const plan = await mod.planCompany(store as never, company);
    await mod.sendPlan(platform as never, company, plan);
    await mod.sendPlan(platform as never, company, plan);
    expect(platform.calls.slice(0, 3)).toEqual(platform.calls.slice(3));
  });
});
