// @vitest-environment node
//
// The members backfill (scripts/report-platform-members.mjs): a dry run by default that sends nothing, --apply sends,
// --tenant limits it to one company, companies not linked are skipped, running it twice sends the same (idempotent:
// the platform's route is an upsert), and failures are counted so it can be run again.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-key';

type Row = Record<string, unknown>;
const PT = '7a1c2a4e-3b7d-4c1e-9a55-2d8f0e7b9c10';
const HR1 = '11111111-1111-4111-8111-111111111111';
const HR2 = '22222222-2222-4222-8222-222222222222';

let script: typeof import('../scripts/report-platform-members.mjs');
let members: typeof import('../platform_members.js');
let PlatformError: new (status: number, code: string, message: string) => Error;

const companies = new Map<string, Row>([
  [HR1, { id: HR1, name: 'Kiruti Farms', status: 'active', platform_tenant_id: PT }],
  [HR2, { id: HR2, name: 'Own sign-up Ltd', status: 'active', platform_tenant_id: null }],
]);
const memberships = [
  { user_id: 'u-1', tenant_id: HR1, role: 'ADMIN', account_status: 'ACTIVE' },
  { user_id: 'u-2', tenant_id: HR1, role: 'STAFF', account_status: 'SUSPENDED' },
  { user_id: 'u-3', tenant_id: HR1, role: 'STAFF', account_status: 'ACTIVE' },
];
const subs = new Map([['u-1', 'sub-1'], ['u-2', 'sub-2']]);
let removals: { id: number; tenant_id: string; user_id: string; sub: string; attempts: number }[] = [];
const store = {
  pendingRemovals: async ({ tenantId }: { tenantId?: string }) => removals.filter((r) => !tenantId || r.tenant_id === tenantId),
  dropRemoval: async (id: number) => {
    removals = removals.filter((r) => r.id !== id);
  },
  removalFailed: async (r: { id: number }) => {
    removals.find((x) => x.id === r.id)!.attempts += 1;
  },
  subIsMember: async () => false,
  company: async (id: string) => companies.get(id) ?? null,
  linkedCompanies: async () => [...companies.values()].filter((c) => c.platform_tenant_id),
  membersOf: async (t: string) => memberships.filter((m) => m.tenant_id === t),
  subsOf: async (ids: string[]) => new Map(ids.filter((i) => subs.has(i)).map((i) => [i, subs.get(i)!])),
};
let calls: { path: string; body: Row }[] = [];
let failFor: string | null = null;
const platform = {
  call: async (_m: string, path: string, body: Row) => {
    calls.push({ path, body });
    if (body.sub === failFor) throw new PlatformError(502, 'platform_unavailable', 'down');
    return { matched: true };
  },
};
const lines: string[] = [];
const run = (opts: Row) => script.run({ apply: false, tenant: null, store, platform, members, log: (l: string) => lines.push(l), ...opts } as never);

beforeAll(async () => {
  script = await import('../scripts/report-platform-members.mjs');
  members = await import('../platform_members.js');
  PlatformError = (await import('../platform_client.js')).PlatformError as never;
});
beforeEach(() => {
  calls = [];
  failFor = null;
  removals = [];
  lines.length = 0;
});

describe('report-platform-members', () => {
  it('reads its options: dry run by default', () => {
    expect(script.parseArgs([])).toMatchObject({ apply: false, tenant: null, error: null });
    expect(script.parseArgs(['--apply', '--tenant', HR1])).toMatchObject({ apply: true, tenant: HR1, error: null });
    expect(script.parseArgs(['--tenant', 'nope']).error).toMatch(/UUID/);
    expect(script.parseArgs(['--yes']).error).toMatch(/unknown option/);
  });
  it('a dry run sends nothing and says what it would send', async () => {
    const t = await run({});
    expect(calls).toEqual([]);
    expect(t).toMatchObject({ companies: 1, planned: 2, sent: 0 });
    expect(lines.join('\n')).toContain('1 active (1 admin), 1 removed, 1 without a Figbloom account yet');
    expect(lines.join('\n')).not.toMatch(/sub-1|@/);
  });
  it('--apply sends every linked company\'s logins by sub', async () => {
    const t = await run({ apply: true });
    expect(calls).toEqual([
      { path: `/products/hr/tenants/${HR1}/members`, body: { sub: 'sub-1', status: 'active', is_admin: true } },
      { path: `/products/hr/tenants/${HR1}/members`, body: { sub: 'sub-2', status: 'removed', is_admin: false } },
    ]);
    expect(t).toMatchObject({ sent: 2, skipped: 1, failed: 0 });
  });
  it('is idempotent: a second run sends exactly the same', async () => {
    await run({ apply: true });
    const first = calls;
    calls = [];
    await run({ apply: true });
    expect(calls).toEqual(first);
  });
  it('--tenant: one company; a company not linked is skipped; an unknown one stops', async () => {
    await run({ apply: true, tenant: HR2 });
    expect(calls).toEqual([]);
    expect(lines.join('\n')).toContain('not linked to a platform tenant');
    await expect(run({ tenant: '33333333-3333-4333-8333-333333333333' })).rejects.toThrow(/No HR company/);
  });
  it('counts failures so it can be run again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failFor = 'sub-2';
    const t = await run({ apply: true });
    expect(t).toMatchObject({ sent: 1, failed: 1 });
    expect(lines.at(-1)).toContain('run it again');
  });
  it('sends the removals the database kept, and keeps a failed one for the next run', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    removals = [{ id: 7, tenant_id: HR1, user_id: 'u-gone', sub: 'sub-gone', attempts: 0 }];
    const dry = await run({});
    expect(calls).toEqual([]);
    expect(dry.planned).toBe(3);
    const printed = lines.join(' | ');
    expect(printed).toContain('1 removal(s) kept from earlier: login u-gone');
    expect(printed).not.toContain('sub-gone');

    failFor = 'sub-gone';
    const failed = await run({ apply: true });
    expect(failed.failed).toBe(1);
    expect(removals).toEqual([{ id: 7, tenant_id: HR1, user_id: 'u-gone', sub: 'sub-gone', attempts: 1 }]);

    failFor = null;
    calls = [];
    const t = await run({ apply: true });
    expect(calls).toContainEqual({ path: `/products/hr/tenants/${HR1}/members`, body: { sub: 'sub-gone', status: 'removed', is_admin: false } });
    expect(t.failed).toBe(0);
    expect(removals).toEqual([]);
  });
});
