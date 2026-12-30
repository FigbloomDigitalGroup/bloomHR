// @vitest-environment node
//
// The web app's sign-in check (src/lib/signInChecks.ts) and the server's check before an account switch
// (figbloom_bar_routes.js supabaseSwitchStore().canSignIn) share one rule (sign_in_rules.js) and look at the same
// company: the one the session lands in (user_profiles.tenant_id, while it is active). Run on the same fixtures they
// agree; around midnight Africa/Nairobi the server is never more lenient (a Termination Date of today counts as left
// for it). It says no when it can't be sure, and fails (never a quiet no) when it can't tell.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-key';

type Row = Record<string, unknown>;
const SUB = '11111111-1111-4111-8111-111111111111';
const EMAIL = 'jane@acme.example';

// one world both checks read: the login u1, its profile (the company its session lands in), its memberships, employees
let world: {
  profile: Row | null;
  tenants: Row[];
  memberships: Row[];
  employees: Row[];
  authUser: Row | null;
  authError: { status?: number; message: string } | null;
};

// the web app's view of it: the users view (the profile, only while its company is active) and its own employee row
const web = vi.hoisted(() => ({ signOut: vi.fn(), from: (_t: string): unknown => null }));
vi.mock('../src/lib/supabase', () => ({ supabase: { auth: { signOut: web.signOut }, from: (t: string) => web.from(t), rpc: async () => ({ data: world.memberships, error: null }) } }));

const webFrom = (table: string) => {
  const q = {
    select: () => q,
    eq: () => q,
    single: async () => {
      const p = world.profile;
      const active = p && world.tenants.find((t) => t.id === p.tenant_id)?.status === 'active';
      return { data: active ? { id: 'u1', email: EMAIL, role: p.role, account_status: p.account_status } : null, error: null };
    },
    maybeSingle: async () => {
      const p = world.profile;
      const rows = world.employees.filter((e) => e.tenant_id === p?.tenant_id && e['Work Email'] === EMAIL);
      return { data: rows.length === 1 ? rows[0] : null, error: null };
    },
  };
  return table === 'users' || table === 'employees' ? q : null;
};

// the server's view: the service role reads the tables directly
const serverDb = {
  from: (table: string) => {
    const filters: [string, unknown, string][] = [];
    const source = (): Row[] => {
      if (table === 'identity_links') return [{ user_id: 'u1', pool: 'customers', sub: SUB }];
      if (table === 'user_profiles') return world.profile ? [{ user_id: 'u1', ...world.profile }] : [];
      if (table === 'tenants') return world.tenants;
      if (table === 'employees') return world.employees;
      if (table === 'memberships') return world.memberships;
      return [];
    };
    const rows = () => source().filter((r) => filters.every(([k, v, op]) => {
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
  },
  auth: { admin: { getUserById: async () => ({ data: { user: world.authUser }, error: world.authError }) } },
};

let webCheck: (userId: string, email: string) => Promise<{ ok: boolean }>;
let serverStore: (now: Date) => { canSignIn: (sub: string) => Promise<boolean> };

beforeAll(async () => {
  web.from = webFrom;
  webCheck = (await import('../src/lib/signInChecks')).checkCanSignIn as never;
  const mod = await import('../figbloom_bar_routes.js');
  serverStore = (now) => mod.supabaseSwitchStore(serverDb as never, { now: () => now });
});
beforeEach(() => {
  world = {
    profile: { tenant_id: 't1', role: 'STAFF', account_status: 'ACTIVE' },
    tenants: [{ id: 't1', status: 'active' }, { id: 't2', status: 'active' }],
    memberships: [{ user_id: 'u1', tenant_id: 't1', role: 'STAFF', account_status: 'ACTIVE' }],
    employees: [{ tenant_id: 't1', 'Work Email': EMAIL, Status: 'Active', 'Termination Date': null }],
    authUser: { id: 'u1', email: EMAIL, banned_until: null },
    authError: null,
  };
});
afterEach(() => vi.useRealTimers());

// both checks at the same moment (the web app's day is the browser's; here the test machine's, set by fake timers)
const both = async (at = new Date('2026-12-07T09:00:00Z')) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at);
  const w = (await webCheck('u1', EMAIL)).ok;
  const s = await serverStore(at).canSignIn(SUB);
  vi.useRealTimers();
  return { web: w, server: s };
};

describe('the web check and the server check agree', () => {
  it('active and still working there: both yes', async () => {
    expect(await both()).toEqual({ web: true, server: true });
  });
  it('suspended in the company the session lands in, though active in another: both no', async () => {
    world.profile = { tenant_id: 't1', role: 'STAFF', account_status: 'SUSPENDED' };
    world.memberships.push({ user_id: 'u1', tenant_id: 't2', role: 'STAFF', account_status: 'ACTIVE' });
    expect(await both()).toEqual({ web: false, server: false });
  });
  it('terminated in the company the session lands in: both no', async () => {
    world.employees[0].Status = 'Terminated';
    expect(await both()).toEqual({ web: false, server: false });
  });
  it('a termination date that has passed: both no', async () => {
    world.employees[0]['Termination Date'] = '2026-12-01';
    expect(await both()).toEqual({ web: false, server: false });
  });
  it('an ADMIN is not held to the employee record: both yes', async () => {
    world.profile = { tenant_id: 't1', role: 'ADMIN', account_status: 'ACTIVE' };
    world.employees[0].Status = 'Terminated';
    expect(await both()).toEqual({ web: true, server: true });
  });
  it('the company the session lands in is not active: both no', async () => {
    world.tenants[0].status = 'suspended';
    expect(await both()).toEqual({ web: false, server: false });
  });
  it('no profile: both no', async () => {
    world.profile = null;
    expect(await both()).toEqual({ web: false, server: false });
  });
});

describe('around midnight in Nairobi (the server is never more lenient)', () => {
  it('23:59 EAT on 7 December, last day the 7th: the server already says no (a browser in Nairobi would still let them in)', async () => {
    world.employees[0]['Termination Date'] = '2026-12-07';
    expect((await both(new Date('2026-12-07T20:59:00Z'))).server).toBe(false);
  });
  it('23:59 EAT on 7 December, last day the 8th: the server says yes', async () => {
    world.employees[0]['Termination Date'] = '2026-12-08';
    expect((await both(new Date('2026-12-07T20:59:00Z'))).server).toBe(true);
  });
  it('00:01 EAT on 8 December, last day the 7th: both no', async () => {
    world.employees[0]['Termination Date'] = '2026-12-07';
    expect((await both(new Date('2026-12-07T21:01:00Z'))).server).toBe(false);
  });
  it("the server uses Nairobi's day, not UTC's: 00:30 EAT on 8 December (still the 7th in UTC), last day the 8th: no", async () => {
    world.employees[0]['Termination Date'] = '2026-12-08';
    expect((await both(new Date('2026-12-07T21:30:00Z'))).server).toBe(false);
  });
  it('a last day still ahead in Nairobi: yes', async () => {
    world.employees[0]['Termination Date'] = '2026-12-09';
    expect((await both(new Date('2026-12-07T21:30:00Z'))).server).toBe(true);
  });
});

describe('the server when it is unsure or can not tell', () => {
  it('a login that is really gone: no', async () => {
    world.authUser = null;
    world.authError = { status: 404, message: 'User not found' };
    expect(await serverStore(new Date()).canSignIn(SUB)).toBe(false);
  });
  it('the auth lookup failing: throws (a 5xx at the route), never a quiet no', async () => {
    world.authUser = null;
    world.authError = { status: 500, message: 'Database error' };
    await expect(serverStore(new Date()).canSignIn(SUB)).rejects.toThrow(/auth user/);
  });
  it('blocked: no', async () => {
    world.authUser = { id: 'u1', email: EMAIL, banned_until: '2999-01-01T00:00:00Z' };
    expect(await serverStore(new Date()).canSignIn(SUB)).toBe(false);
  });
});
