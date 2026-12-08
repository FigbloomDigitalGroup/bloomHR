// @vitest-environment node
//
// FIG-516: admin_routes.js uses the service-role key, which bypasses RLS, so tenant isolation
// there is enforced in code. These tests run the real router against an in-memory fake of the
// Supabase client and check that one tenant's admin can never see or touch another tenant's users.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';

type Profile = { user_id: string; email: string; role: string; account_status: string; tenant_id: string | null };
type Membership = { user_id: string; tenant_id: string; role: string; account_status: string };

const state = vi.hoisted(() => ({
  profiles: [] as Profile[],
  memberships: [] as Membership[],
  updates: [] as Record<string, unknown>[],
  authUsers: [] as { id: string; email: string; user_metadata: Record<string, unknown> }[],
  calls: [] as string[],
  sends: [] as Record<string, unknown>[],
  employees: [] as Record<string, unknown>[],
  exits: [] as Record<string, unknown>[],
  // what was told to the Figbloom platform (platform_members.js, mocked below)
  reports: [] as Record<string, unknown>[],
  reportFails: false,
  // the database's answer to the next memberships write (e.g. the last-admin refusal)
  membershipErrors: [] as Record<string, unknown>[],
  removals: [] as Record<string, unknown>[],
}));

vi.mock('../platform_members.js', () => ({
  reportMember: async (args: Record<string, unknown>) => {
    state.reports.push(args);
    if (state.reportFails) throw new Error('the platform is down');
    return 'sent';
  },
  reportRemoval: async (args: Record<string, unknown>) => {
    state.removals.push(args);
    if (state.reportFails) throw new Error('the platform is down');
    return { sent: 1, skipped: 0, failed: 0, dropped: 0 };
  },
}));

vi.mock('resend', () => ({
  Resend: class {
    emails = {
      send: async (msg: Record<string, unknown>) => {
        state.sends.push(msg);
        return { error: null };
      },
    };
  },
}));

vi.mock('@supabase/supabase-js', () => {
  // Minimal query builder over state[table]: select / eq / maybeSingle / upsert / delete.
  // user_profiles is read-only here (authenticate); the database mirrors memberships into it.
  const makeTable = (name: 'profiles' | 'memberships' | 'employees' | 'exits') => {
    const filters: [string, unknown][] = [];
    const tests: ((row: Record<string, unknown>) => boolean)[] = [];
    const rowsOf = () => state[name] as Record<string, unknown>[];
    const run = () => rowsOf().filter((p) => filters.every(([k, v]) => p[k] === v) && tests.every((t) => t(p)));
    const unquote = (k: string) => k.replace(/^"|"$/g, '');
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (k: string, v: unknown) => {
        filters.push([unquote(k), v]);
        return builder;
      },
      ilike: (k: string, v: string) => {
        tests.push((row) => String(row[unquote(k)] ?? '').toLowerCase() === v.replace(/\\(.)/g, '$1').toLowerCase());
        return builder;
      },
      in: (k: string, vs: unknown[]) => {
        tests.push((row) => vs.includes(row[unquote(k)]));
        return builder;
      },
      limit: () => builder,
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      then: (resolve: (v: unknown) => void) => resolve({ data: run(), error: null }),
      upsert: async (row: Record<string, unknown>) => {
        if (name === 'memberships' && state.membershipErrors.length) return { error: state.membershipErrors.shift() };
        state.calls.push(`upsert:${name}:${row.user_id}:${row.tenant_id}`);
        state.updates.push(row);
        const keys = name === 'memberships' ? ['user_id', 'tenant_id'] : ['user_id'];
        const i = rowsOf().findIndex((p) => keys.every((k) => p[k] === row[k]));
        if (i >= 0) rowsOf()[i] = { ...rowsOf()[i], ...row };
        else rowsOf().push(row);
        return { error: null };
      },
      delete: () => {
        const del: Record<string, unknown> = {
          eq: (k: string, v: unknown) => {
            filters.push([k, v]);
            return del;
          },
          then: (resolve: (v: unknown) => void) => {
            state.calls.push(`delete:${name}:${filters.map(([, v]) => v).join(':')}`);
            const doomed = new Set(run());
            (state[name] as unknown[]) = rowsOf().filter((r) => !doomed.has(r));
            resolve({ error: null });
          },
        };
        return del;
      },
    };
    return builder;
  };

  const client = {
    auth: {
      // The bearer token is simply the caller's user id in these tests.
      getUser: async (token: string) => ({ data: { user: state.authUsers.find((u) => u.id === token) ?? null }, error: null }),
      resetPasswordForEmail: async (email: string) => {
        state.calls.push(`reset:${email}`);
        return { error: null };
      },
      admin: {
        listUsers: async () => ({ data: { users: state.authUsers }, error: null }),
        getUserById: async (id: string) => ({ data: { user: state.authUsers.find((u) => u.id === id) ?? null }, error: null }),
        createUser: async ({ email }: { email: string }) => {
          const user = { id: `new-${email}`, email, user_metadata: {} };
          state.authUsers.push(user);
          state.calls.push(`createUser:${email}`);
          return { data: { user }, error: null };
        },
        updateUserById: async (id: string, update: Record<string, unknown>) => {
          state.calls.push(`updateUser:${id}${update?.ban_duration ? `:ban=${update.ban_duration}` : ''}`);
          return { data: { user: state.authUsers.find((u) => u.id === id) }, error: null };
        },
        deleteUser: async (id: string) => {
          state.calls.push(`deleteUser:${id}`);
          return { error: null };
        },
      },
    },
    from: (table: string) => {
      if (table === 'user_profiles') return makeTable('profiles');
      if (table === 'memberships') return makeTable('memberships');
      if (table === 'employees') return makeTable('employees');
      if (table === 'employee_exits') return makeTable('exits');
      throw new Error(`unexpected table ${table}`);
    },
  };
  return { createClient: () => client };
});

process.env.SUPABASE_URL = 'http://fake';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-key';

let server: Server;
let base: string;

beforeAll(async () => {
  const express = (await import('express')).default;
  const router = (await import('../admin_routes.js')).default;
  const app = express();
  app.use(express.json());
  app.use('/api/admin', router);
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin`;
});

afterAll(() => {
  server.close();
});

beforeEach(() => {
  state.calls = [];
  state.authUsers = [
    { id: 'admin-a', email: 'admin@a.co', user_metadata: {} },
    { id: 'staff-a', email: 'staff@a.co', user_metadata: {} },
    { id: 'admin-b', email: 'admin@b.co', user_metadata: {} },
    { id: 'staff-b', email: 'staff@b.co', user_metadata: {} },
    { id: 'orphan', email: 'orphan@x.co', user_metadata: {} },
  ];
  state.profiles = [
    { user_id: 'admin-a', email: 'admin@a.co', role: 'ADMIN', account_status: 'ACTIVE', tenant_id: TENANT_A },
    { user_id: 'staff-a', email: 'staff@a.co', role: 'STAFF', account_status: 'ACTIVE', tenant_id: TENANT_A },
    { user_id: 'admin-b', email: 'admin@b.co', role: 'ADMIN', account_status: 'ACTIVE', tenant_id: TENANT_B },
    { user_id: 'staff-b', email: 'staff@b.co', role: 'STAFF', account_status: 'ACTIVE', tenant_id: TENANT_B },
  ];
  state.memberships = state.profiles.map((p) => ({ user_id: p.user_id, tenant_id: p.tenant_id as string, role: p.role, account_status: p.account_status }));
  state.updates = [];
  state.employees = [];
  state.exits = [];
});

const call = (method: string, path: string, as: string, body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${as}` },
    body: body ? JSON.stringify(body) : undefined,
  });

describe('admin API tenant isolation', () => {
  it('lists only the caller’s tenant (and never logins without a profile)', async () => {
    const res = await call('GET', '/users', 'admin-a');
    const { users } = await res.json();
    expect(users.map((u: { id: string }) => u.id).sort()).toEqual(['admin-a', 'staff-a']);
  });

  it('auth-users (sign-up matching) is tenant scoped too', async () => {
    const res = await call('GET', '/auth-users', 'admin-b');
    const { users } = await res.json();
    expect(users.map((u: { id: string }) => u.id).sort()).toEqual(['admin-b', 'staff-b']);
  });

  it('creates new logins inside the caller’s tenant', async () => {
    const res = await call('POST', '/users', 'admin-a', { email: 'New@A.co', password: 'secret1', role: 'STAFF' });
    expect(res.status).toBe(201);
    expect(state.calls).toContain(`upsert:memberships:new-new@a.co:${TENANT_A}`);
  });

  it('cannot change a user in another tenant', async () => {
    const res = await call('PATCH', '/users/staff-b', 'admin-a', { role: 'ADMIN' });
    expect(res.status).toBe(404);
    expect(state.calls.filter((c) => c.startsWith('updateUser'))).toEqual([]);
    expect(state.memberships.find((m) => m.user_id === 'staff-b')?.role).toBe('STAFF');
  });

  it('can change a user in its own tenant, which stays in that tenant', async () => {
    const res = await call('PATCH', '/users/staff-a', 'admin-a', { account_status: 'SUSPENDED' });
    expect(res.status).toBe(200);
    expect(state.memberships.find((m) => m.user_id === 'staff-a')).toMatchObject({ tenant_id: TENANT_A, account_status: 'SUSPENDED' });
  });

  it('the database refusing to lose the last active administrator is a 409 with its message', async () => {
    const message = 'The company needs at least one active administrator: make someone else an administrator first';
    state.membershipErrors = [{ code: 'P0001', hint: 'last_admin', message }];
    const res = await call('PATCH', '/users/staff-a', 'admin-a', { account_status: 'SUSPENDED' });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(message);
    // the login is left as it was: refused before it is touched
    expect(state.calls.filter((c) => c.startsWith('updateUser'))).toEqual([]);
    expect(state.memberships.find((m) => m.user_id === 'staff-a')).toMatchObject({ account_status: 'ACTIVE' });
  });

  it('a deadlock with a platform change is tried once more; twice is a 409 "try again"', async () => {
    state.membershipErrors = [{ code: '40P01', message: 'deadlock detected' }];
    expect((await call('PATCH', '/users/staff-a', 'admin-a', { account_status: 'SUSPENDED' })).status).toBe(200);
    expect(state.memberships.find((m) => m.user_id === 'staff-a')).toMatchObject({ account_status: 'SUSPENDED' });

    state.calls.length = 0;
    state.membershipErrors = [{ code: '40P01', message: 'deadlock detected' }, { code: '40P01', message: 'deadlock detected' }];
    const res = await call('PATCH', '/users/staff-a', 'admin-a', { account_status: 'ACTIVE' });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/Try again/);
    expect(state.calls.filter((c) => c.startsWith('updateUser'))).toEqual([]);
  });

  it('cannot delete a user in another tenant', async () => {
    const res = await call('DELETE', '/users/staff-b', 'admin-a');
    expect(res.status).toBe(404);
    expect(state.calls.filter((c) => c.startsWith('deleteUser'))).toEqual([]);
  });

  it('cannot send a password reset to a user in another tenant', async () => {
    const res = await call('POST', '/users/staff-b/reset-email', 'admin-a', {});
    expect(res.status).toBe(404);
    expect(state.calls.filter((c) => c.startsWith('reset'))).toEqual([]);
  });

  it('refuses callers whose profile has no tenant', async () => {
    state.profiles.push({ user_id: 'orphan', email: 'orphan@x.co', role: 'ADMIN', account_status: 'ACTIVE', tenant_id: null });
    const res = await call('GET', '/users', 'orphan');
    expect(res.status).toBe(403);
  });

  it('never writes a membership for any company but the caller’s', async () => {
    await call('POST', '/users', 'admin-a', { email: 'x@a.co', password: 'secret1', role: 'STAFF' });
    await call('PATCH', '/users/staff-a', 'admin-a', { role: 'HR' });
    expect(state.updates.length).toBeGreaterThan(0);
    expect(state.updates.every((u) => u.tenant_id === TENANT_A)).toBe(true);
  });
});

describe('a person in several companies', () => {
  // dual works in A as STAFF and in B as HR; their login is shared, their roles and statuses are not
  beforeEach(() => {
    state.authUsers.push({ id: 'dual', email: 'dual@x.co', user_metadata: {} });
    state.profiles.push({ user_id: 'dual', email: 'dual@x.co', role: 'STAFF', account_status: 'ACTIVE', tenant_id: TENANT_A });
    state.memberships.push(
      { user_id: 'dual', tenant_id: TENANT_A, role: 'STAFF', account_status: 'ACTIVE' },
      { user_id: 'dual', tenant_id: TENANT_B, role: 'HR', account_status: 'ACTIVE' }
    );
  });

  it('shows up in both companies, with the role they have in each', async () => {
    const a = (await (await call('GET', '/users', 'admin-a')).json()).users;
    const b = (await (await call('GET', '/users', 'admin-b')).json()).users;
    expect(a.find((u: { id: string }) => u.id === 'dual').role).toBe('STAFF');
    expect(b.find((u: { id: string }) => u.id === 'dual').role).toBe('HR');
  });

  it('can be managed by the other company’s admin even while working in the first company', async () => {
    // profile (current company) is A, but admin-b can still see and change their B membership
    const res = await call('PATCH', '/users/dual', 'admin-b', { role: 'MANAGER' });
    expect(res.status).toBe(200);
    expect(state.memberships.find((m) => m.user_id === 'dual' && m.tenant_id === TENANT_B)?.role).toBe('MANAGER');
    expect(state.memberships.find((m) => m.user_id === 'dual' && m.tenant_id === TENANT_A)?.role).toBe('STAFF');
  });

  it('an admin of one company cannot change the password or email of a login that also belongs to another company', async () => {
    for (const body of [{ password: 'takeover1' }, { email: 'attacker@x.co' }, { role: 'HR', password: 'takeover1' }]) {
      const res = await call('PATCH', '/users/dual', 'admin-a', body);
      expect(res.status, JSON.stringify(body)).toBe(409);
    }
    expect(state.calls.filter((c) => c.startsWith('updateUser:dual'))).toEqual([]);
  });

  it('can still change the role or status of that login, and the password of a login that is only theirs', async () => {
    expect((await call('PATCH', '/users/dual', 'admin-a', { role: 'MANAGER' })).status).toBe(200);
    expect((await call('PATCH', '/users/staff-a', 'admin-a', { password: 'newsecret1' })).status).toBe(200);
  });

  it('suspending them in one company does not ban the login they use for the other', async () => {
    await call('PATCH', '/users/dual', 'admin-a', { account_status: 'SUSPENDED' });
    expect(state.calls).toContain('updateUser:dual:ban=none'); // explicitly not banned
    expect(state.calls.some((c) => c.includes(':ban=876000h'))).toBe(false);
  });

  it('suspending someone whose only company this is still bans the login', async () => {
    await call('PATCH', '/users/staff-a', 'admin-a', { account_status: 'SUSPENDED' });
    expect(state.calls).toContain('updateUser:staff-a:ban=876000h');
  });

  it('removing them from one company keeps their login and their other company', async () => {
    const res = await call('DELETE', '/users/dual', 'admin-a');
    expect(res.status).toBe(200);
    expect(state.memberships.filter((m) => m.user_id === 'dual').map((m) => m.tenant_id)).toEqual([TENANT_B]);
    expect(state.calls.filter((c) => c.startsWith('deleteUser'))).toEqual([]);
  });

  it('removing someone from their only company deletes the login', async () => {
    await call('DELETE', '/users/staff-a', 'admin-a');
    expect(state.calls).toContain('deleteUser:staff-a');
    expect(state.memberships.some((m) => m.user_id === 'staff-a')).toBe(false);
  });
});

describe('reactivating someone who has left (their employee record says so)', () => {
  const leave = (status: string, ended: string | null) => {
    state.memberships.find((m) => m.user_id === 'staff-a')!.account_status = 'DEACTIVATED';
    state.employees.push({ 'Employee Number': 'E7', 'First Name': 'Given', 'Last Name': 'Jim', 'Work Email': 'Staff@A.co', Status: status, 'Termination Date': ended, tenant_id: TENANT_A });
  };

  it('points to Bring back when their exit is still open, and changes nothing', async () => {
    leave('Terminated', '2026-11-03');
    state.exits.push({ id: 'x1', tenant_id: TENANT_A, employee_number: 'E7', status: 'approved' });
    const res = await call('PATCH', '/users/staff-a', 'admin-a', { account_status: 'ACTIVE' });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/Given Jim has left through an exit.*Bring back/);
    expect(state.calls.some((c) => c.startsWith('updateUser') || c.startsWith('upsert'))).toBe(false);
  });

  it('points to the employee record when no exit is open (a Terminated status, or a termination date passed)', async () => {
    leave('Active', '2020-01-31');
    const res = await call('PATCH', '/users/staff-a', 'admin-a', { account_status: 'ACTIVE' });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/clear their Termination Date/);
  });

  it('reactivates as before once the employee record is back to Active', async () => {
    leave('Active', null);
    const res = await call('PATCH', '/users/staff-a', 'admin-a', { account_status: 'ACTIVE' });
    expect(res.status).toBe(200);
    expect(state.memberships.find((m) => m.user_id === 'staff-a')!.account_status).toBe('ACTIVE');
  });
});

// ---- With Figbloom sign-in (ERP/HR_COGNITO_CONTRACT.md section 2): admins never choose someone's password
describe('with Figbloom sign-in', () => {
  let accounts: typeof import('../figbloom_accounts.js').figbloomAccounts;
  const saved: Record<string, unknown> = {};
  const figbloom: Record<string, unknown>[] = [];
  let existing = false;

  beforeAll(async () => {
    accounts = (await import('../figbloom_accounts.js')).figbloomAccounts;
    for (const k of ['ensure', 'link']) saved[k] = (accounts as unknown as Record<string, unknown>)[k];
    accounts.ensure = async (a) => {
      figbloom.push({ call: 'ensure', ...a });
      return { sub: 'sub-added', created: !existing };
    };
    accounts.link = async (userId, sub, opts) => {
      figbloom.push({ call: 'link', userId, sub, ...opts });
      return 'linked';
    };
  });
  afterAll(() => {
    Object.assign(accounts, saved);
    delete process.env.COGNITO_SIGN_IN;
  });
  beforeEach(() => {
    figbloom.length = 0;
    state.sends.length = 0;
    existing = false;
    process.env.COGNITO_SIGN_IN = 'on';
  });

  it('adds a person without a password: their Figbloom account waits for it, and they get "Set your password"', async () => {
    const res = await call('POST', '/users', 'admin-a', { email: 'New@A.co', role: 'STAFF' });
    expect(res.status).toBe(201);
    expect((await res.json()).figbloom).toEqual({ created: true });
    expect(figbloom).toEqual([
      { call: 'ensure', email: 'new@a.co', name: undefined },
      { call: 'link', userId: 'new-new@a.co', sub: 'sub-added', madeHere: true },
    ]);
    expect(state.calls).toContain('reset:new@a.co');
  });

  it('links someone who already has a Figbloom account and tells them: sign in, or "Forgot password"', async () => {
    existing = true;
    process.env.RESEND_API_KEY = 're_test';
    process.env.SITE_URL = 'https://hr.example/';
    try {
      const res = await call('POST', '/users', 'admin-a', { email: 'known@a.co', role: 'STAFF', password: 'ignored1' });
      expect(res.status).toBe(201);
      expect(figbloom.at(-1)).toMatchObject({ call: 'link', madeHere: false });
      // no link that sets a password: their own password stays theirs
      expect(state.calls.some((c) => c.startsWith('reset:'))).toBe(false);
      expect(state.sends).toHaveLength(1);
      expect(state.sends[0]).toMatchObject({ to: 'known@a.co' });
      expect(String(state.sends[0].subject)).toMatch(/^You've been added/);
      expect(String(state.sends[0].text)).toContain('https://hr.example/login');
      expect(String(state.sends[0].text)).toContain('Forgot your password?');
    } finally {
      delete process.env.RESEND_API_KEY;
      delete process.env.SITE_URL;
    }
  });

  it('adding the same person again (their account made by an earlier add) tells them again, instead of nothing', async () => {
    existing = true;
    const res = await call('POST', '/users', 'admin-a', { email: 'again@a.co', role: 'STAFF' });
    expect(res.status).toBe(201);
    // without Resend the email is skipped and logged; the add itself still succeeds
    expect((await res.json()).figbloom).toEqual({ created: false });
  });

  it("refuses to change someone's password or email: they belong to the person's Figbloom account", async () => {
    const pw = await call('PATCH', '/users/staff-a', 'admin-a', { password: 'newsecret1' });
    expect(pw.status).toBe(409);
    expect((await pw.json()).error).toMatch(/reset email|Forgot password/);
    const email = await call('PATCH', '/users/staff-a', 'admin-a', { email: 'other@a.co' });
    expect(email.status).toBe(409);
    expect(state.calls.filter((c) => c.startsWith('updateUser'))).toEqual([]);
    // everything else still works
    expect((await call('PATCH', '/users/staff-a', 'admin-a', { account_status: 'SUSPENDED' })).status).toBe(200);
  });
});

describe(`"You've been added" email (figbloom_accounts.js)`, () => {
  it('names the company, links to sign-in, explains "Forgot password", everything escaped', async () => {
    const { addedEmail } = await import('../figbloom_accounts.js');
    const m = addedEmail({ company: 'Favor <Farm>', signIn: 'https://hr.example/login?a=1&b=2' });
    expect(m.subject).toBe("You've been added to Favor <Farm> on Figbloom HR");
    expect(m.html).toContain('Favor &lt;Farm&gt;');
    expect(m.html).toContain('https://hr.example/login?a=1&amp;b=2');
    expect(m.text).toContain('Forgot your password?');
    expect(addedEmail({ company: null, signIn: null }).html).not.toContain('<a ');
  });

  it('never throws, and says when it could not send', async () => {
    const { sendAddedEmail } = await import('../figbloom_accounts.js');
    expect(await sendAddedEmail({ email: 'a@b.co', company: null, site: '', send: undefined })).toBe('not_sent');
    const failing = async () => {
      throw new Error('resend down');
    };
    expect(await sendAddedEmail({ email: 'a@b.co', company: null, site: '', send: failing })).toBe('not_sent');
  });
});

describe('"Set your password" email (figbloom_accounts.js)', () => {
  it('is its own email, not "Reset your password", with the company and the link, everything escaped', async () => {
    const { setPasswordEmail } = await import('../figbloom_accounts.js');
    const m = setPasswordEmail({ company: 'Favor <Farm>', link: 'https://hr.example/verify?token=a&type=recovery' });
    expect(m.subject).toBe('Set your password for Favor <Farm> on Figbloom HR');
    expect(m.subject).not.toMatch(/reset/i);
    expect(m.html).toContain('Favor &lt;Farm&gt;');
    expect(m.html).toContain('https://hr.example/verify?token=a&amp;type=recovery');
    expect(m.text).toContain('https://hr.example/verify?token=a&type=recovery');
    // a missed or expired link is never a dead end
    expect(m.text).toContain('Forgot your password?');
  });

  it('sends a one-time link to /update-password with Resend, or falls back to Supabase\'s email, and never throws', async () => {
    const { sendSetPasswordEmail } = await import('../figbloom_accounts.js');
    const asked: unknown[] = [];
    const sent: Record<string, string>[] = [];
    const db = {
      auth: {
        admin: {
          generateLink: async (a: unknown) => {
            asked.push(a);
            return { data: { properties: { action_link: 'https://db.example/verify?token=x' } }, error: null };
          },
        },
        resetPasswordForEmail: async (email: string) => {
          asked.push(`reset:${email}`);
          return { error: null };
        },
      },
    };
    const site = 'https://hr.example';
    expect(await sendSetPasswordEmail({ db: db as never, email: 'a@b.co', company: 'Acme', site, send: async (m: Record<string, string>) => void sent.push(m) })).toBe('sent');
    expect(asked[0]).toEqual({ type: 'recovery', email: 'a@b.co', options: { redirectTo: 'https://hr.example/update-password' } });
    expect(sent[0]).toMatchObject({ to: 'a@b.co', subject: 'Set your password for Acme on Figbloom HR' });
    expect(await sendSetPasswordEmail({ db: db as never, email: 'a@b.co', company: null, site })).toBe('sent_by_supabase');
    expect(asked.at(-1)).toBe('reset:a@b.co');
    const failing = async () => {
      throw new Error('resend down');
    };
    expect(await sendSetPasswordEmail({ db: db as never, email: 'a@b.co', company: null, site, send: failing })).toBe('not_sent');
  });
});

describe('telling the Figbloom platform who is in the company (PLATFORM_MEMBERS_ENABLED)', () => {
  beforeEach(() => {
    state.reports = [];
    state.reportFails = false;
    state.removals = [];
    delete process.env.PLATFORM_MEMBERS_ENABLED;
  });
  afterAll(() => {
    delete process.env.PLATFORM_MEMBERS_ENABLED;
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it('off (the default): nothing is reported and nothing is looked up', async () => {
    expect((await call('POST', '/users', 'admin-a', { email: 'off@a.co', password: 'secret1', role: 'STAFF' })).status).toBe(201);
    expect((await call('PATCH', '/users/staff-a', 'admin-a', { role: 'MANAGER' })).status).toBe(200);
    expect((await call('DELETE', '/users/staff-a', 'admin-a')).status).toBe(200);
    await settle();
    expect(state.reports).toEqual([]);
    expect(state.removals).toEqual([]);
  });
  it('adding someone reports them after the add succeeded', async () => {
    process.env.PLATFORM_MEMBERS_ENABLED = 'on';
    expect((await call('POST', '/users', 'admin-a', { email: 'New@A.co', password: 'secret1', role: 'STAFF' })).status).toBe(201);
    await vi.waitFor(() => expect(state.reports).toEqual([{ tenantId: TENANT_A, userId: 'new-new@a.co' }]));
  });
  it('a failed add reports nothing', async () => {
    process.env.PLATFORM_MEMBERS_ENABLED = 'on';
    expect((await call('POST', '/users', 'admin-a', { email: 'bad', password: 'secret1', role: 'STAFF' })).status).toBe(400);
    await settle();
    expect(state.reports).toEqual([]);
  });
  it('a role or status change reports the person', async () => {
    process.env.PLATFORM_MEMBERS_ENABLED = 'on';
    expect((await call('PATCH', '/users/staff-a', 'admin-a', { role: 'ADMIN' })).status).toBe(200);
    await vi.waitFor(() => expect(state.reports).toEqual([{ tenantId: TENANT_A, userId: 'staff-a' }]));
  });
  it('removing someone sends the removal the database kept, after the delete (no lookup before it)', async () => {
    process.env.PLATFORM_MEMBERS_ENABLED = 'on';
    expect((await call('DELETE', '/users/staff-a', 'admin-a')).status).toBe(200);
    await vi.waitFor(() => expect(state.removals).toEqual([{ tenantId: TENANT_A, userId: 'staff-a' }]));
    expect(state.reports).toEqual([]);
  });
  it('a failed removal report never fails the delete', async () => {
    process.env.PLATFORM_MEMBERS_ENABLED = 'on';
    state.reportFails = true;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await call('DELETE', '/users/staff-a', 'admin-a')).status).toBe(200);
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(String(error.mock.calls.at(-1))).toContain('kept for the backfill');
    error.mockRestore();
  });
  it('a platform failure never fails the HR action', async () => {
    process.env.PLATFORM_MEMBERS_ENABLED = 'on';
    state.reportFails = true;
    const res = await call('POST', '/users', 'admin-a', { email: 'still@a.co', password: 'secret1', role: 'STAFF' });
    expect(res.status).toBe(201);
    await vi.waitFor(() => expect(state.reports).toHaveLength(1));
    expect(state.memberships.some((m) => m.user_id === 'new-still@a.co')).toBe(true);
  });
});
