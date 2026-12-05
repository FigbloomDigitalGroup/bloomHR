// @vitest-environment node
//
// Registering HR's own companies on the platform (scripts/register-hr-companies-on-platform.mjs): a dry run by
// default; a company that looks like one the platform has (same KRA PIN, or the same name ignoring case and spacing)
// is NEEDS DECISION and never registered; --apply registers only the clean ones (organisation, then tenant), keeps the
// platform tenant and reports the people; --link links instead; safe to run again; prints no PINs or people.
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-key';

type Row = Record<string, unknown>;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const LINKED = id(1);
const CLEAN = id(2);
const SAME_PIN = id(3);
const SAME_NAME = id(4);
const TWIN_A = id(5);
const TWIN_B = id(6);
const REJECTED = id(7);
const PT_LINKED = id(101);
const PT_NEW = id(102);
const PT_OTHER = id(103);

let script: typeof import('../scripts/register-hr-companies-on-platform.mjs');
let members: typeof import('../platform_members.js');
let PlatformError: new (status: number, code: string, message: string) => Error;

let companies: Row[] = [];
const store = {
  companies: async () => companies.map((c) => ({ ...c })),
  setPlatformTenant: async (hr: string, pt: string) => {
    const c = companies.find((x) => x.id === hr)!;
    if (c.platform_tenant_id && c.platform_tenant_id !== pt) throw new Error('already on another platform tenant');
    c.platform_tenant_id = pt;
  },
};
const memberStore = {
  company: async (hr: string) => companies.find((c) => c.id === hr) ?? null,
  membersOf: async (hr: string) => (hr === CLEAN ? [{ user_id: 'u-1', tenant_id: CLEAN, role: 'ADMIN', account_status: 'ACTIVE' }] : []),
  subsOf: async () => new Map([['u-1', 'sub-1']]),
};
let calls: { method: string; path: string; body: unknown }[] = [];
let linkAnswer: () => unknown = () => ({});
const platform = {
  call: async (method: string, path: string, body: unknown) => {
    calls.push({ method, path, body });
    if (path === `/tenants/${PT_LINKED}/profile`) return { profile: { legal_name: 'Kiruti Farms Limited', display_name: 'Kiruti', tax_pin: 'P051234567X' } };
    if (path.startsWith('/products/hr/tenants/') && path.endsWith('/members')) return { matched: true };
    if (path.startsWith('/products/hr/tenants/')) return { tenant_id: PT_NEW };
    if (path.endsWith('/links/hr')) {
      const a = linkAnswer();
      if (a instanceof Error) throw a;
      return a;
    }
    return {};
  },
};
const lines: string[] = [];
const run = (opts: Row = {}) =>
  script.run({ apply: false, links: [], store, platform, members, memberStore, log: (l: string) => lines.push(l), ...opts } as never);

beforeAll(async () => {
  script = await import('../scripts/register-hr-companies-on-platform.mjs');
  members = await import('../platform_members.js');
  PlatformError = (await import('../platform_client.js')).PlatformError as never;
});
beforeEach(() => {
  companies = [
    { id: LINKED, name: 'Kiruti Farms', slug: 'kiruti', status: 'active', platform_tenant_id: PT_LINKED, kra_pin: 'P051234567X' },
    { id: CLEAN, name: 'Baraka Bakers', slug: 'baraka-bakers', status: 'active', created_at: '2026-10-01T08:00:00Z', platform_tenant_id: null, kra_pin: 'A000000001Z' },
    { id: SAME_PIN, name: 'Totally Different Ltd', slug: 'td', status: 'active', platform_tenant_id: null, kra_pin: ' p051234567x ' },
    { id: SAME_NAME, name: 'KIRUTI  farms limited', slug: 'kfl', status: 'active', platform_tenant_id: null, kra_pin: null },
    { id: TWIN_A, name: 'Twin Traders', slug: 'twin-a', status: 'active', platform_tenant_id: null, kra_pin: null },
    { id: TWIN_B, name: 'twin traders', slug: 'twin-b', status: 'pending', platform_tenant_id: null, kra_pin: null },
    { id: REJECTED, name: 'Spam Co', slug: 'spam', status: 'rejected', platform_tenant_id: null, kra_pin: null },
    { id: '00000000-0000-0000-0000-000000000001', name: 'Figbloom HR', slug: 'default', plan: 'internal', status: 'active', platform_tenant_id: null, kra_pin: null },
    { id: id(8), name: 'Figbloom Demo', slug: 'demo-internal', plan: 'internal', status: 'active', platform_tenant_id: null, kra_pin: null },
  ];
  calls = [];
  linkAnswer = () => ({});
  lines.length = 0;
});

describe('register-hr-companies-on-platform', () => {
  it('reads its options', () => {
    expect(script.parseArgs([])).toMatchObject({ apply: false, links: [], error: null });
    expect(script.parseArgs(['--apply', '--link', `${SAME_PIN}=${PT_OTHER}`])).toMatchObject({ apply: true, links: [{ hr: SAME_PIN, platform: PT_OTHER }], error: null });
    expect(script.parseArgs(['--link', 'x=y']).error).toMatch(/two UUIDs/);
    expect(script.parseArgs(['--force']).error).toMatch(/unknown option/);
    expect(script.parseArgs(['--only', CLEAN, '--only', TWIN_A]).only).toEqual([CLEAN, TWIN_A]);
    expect(script.parseArgs(['--only', 'nope']).error).toMatch(/UUID/);
  });
  it('a dry run lists every company with no platform tenant, sends nothing that writes', async () => {
    const t = await run();
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    expect(t).toMatchObject({ unlinked: 6, clean: 1, needs_decision: 4, skipped: 1, registered: 0, failed: 0 });
    const out = lines.join(' | ');
    expect(out).toContain(`clean           ${CLEAN} "Baraka Bakers" (active): would be registered`);
    expect(out).toContain(`skipped         ${REJECTED}`);
  });
  it('same KRA PIN or same name (case and spacing ignored) as a platform company, or as each other: NEEDS DECISION', async () => {
    const t = script.classify(companies as never, await script.knownPlatformCompanies(companies as never, platform as never, () => {}));
    const state = Object.fromEntries(t.map((s: Row) => [(s.company as Row).id, s.state]));
    expect(state).toEqual({ [CLEAN]: 'clean', [SAME_PIN]: 'needs_decision', [SAME_NAME]: 'needs_decision', [TWIN_A]: 'needs_decision', [TWIN_B]: 'needs_decision', [REJECTED]: 'skipped' });
    const why = Object.fromEntries(t.map((s: Row) => [(s.company as Row).id, (s.why as string[]).join('; ')]));
    expect(why[SAME_PIN]).toContain(`platform tenant ${PT_LINKED} (HR company ${LINKED}): same KRA PIN`);
    expect(why[SAME_NAME]).toContain('same name');
    expect(why[TWIN_A]).toContain(`HR company ${TWIN_B}`);
  });
  it('--apply registers only the clean ones: organisation, then tenant; keeps the platform tenant; reports the people', async () => {
    const t = await run({ apply: true });
    const writes = calls.filter((c) => c.method !== 'GET');
    expect(writes).toEqual([
      { method: 'PUT', path: `/products/hr/organizations/${CLEAN}`, body: { name: 'Baraka Bakers', created_at: '2026-10-01T08:00:00.000Z', status: 'active', backfill: true } },
      { method: 'PUT', path: `/products/hr/tenants/${CLEAN}`, body: { name: 'Baraka Bakers', organization_local_id: CLEAN, slug: 'baraka-bakers', created_at: '2026-10-01T08:00:00.000Z' } },
      { method: 'PUT', path: `/products/hr/tenants/${CLEAN}/members`, body: { sub: 'sub-1', status: 'active', is_admin: true } },
    ]);
    expect(companies.find((c) => c.id === CLEAN)!.platform_tenant_id).toBe(PT_NEW);
    expect(companies.filter((c) => c.id !== CLEAN && c.id !== LINKED).every((c) => !c.platform_tenant_id)).toBe(true);
    expect(t).toMatchObject({ registered: 1, failed: 0 });
  });
  it('--only registers just the clean companies named; the others are left untouched', async () => {
    const t = await run({ apply: true, only: [TWIN_A] });
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(companies.find((c) => c.id === CLEAN)!.platform_tenant_id).toBeNull();
    expect(t).toMatchObject({ registered: 0, left: 1, failed: 0 });
    expect(lines.join(' | ')).toContain('not in --only, left');
    lines.length = 0; calls = [];
    const t2 = await run({ apply: true, only: [CLEAN] });
    expect(calls.filter((c) => c.path === `/products/hr/organizations/${CLEAN}`)).toHaveLength(1);
    expect(t2).toMatchObject({ registered: 1, left: 0 });
  });
  it('safe to run again: a registered company is not in the list any more', async () => {
    await run({ apply: true });
    calls = [];
    const t = await run({ apply: true });
    expect(calls.filter((c) => c.path.startsWith('/products/hr/organizations/'))).toEqual([]);
    expect(t).toMatchObject({ unlinked: 5, registered: 0 });
  });
  it('--link links a NEEDS DECISION company to the platform company Mike chose, and reports its people', async () => {
    const t = await run({ apply: true, links: [{ hr: SAME_PIN, platform: PT_OTHER }] });
    expect(calls).toContainEqual({ method: 'PUT', path: `/tenants/${PT_OTHER}/links/hr`, body: { local_tenant_id: SAME_PIN, local_slug: 'td' } });
    expect(companies.find((c) => c.id === SAME_PIN)!.platform_tenant_id).toBe(PT_OTHER);
    expect(t).toMatchObject({ linked: 1, failed: 0 });
  });
  it('--link to a platform company without HR: kept in HR, finished by switching HR on in the console', async () => {
    linkAnswer = () => new PlatformError(403, 'forbidden', 'This account does not have hr');
    const t = await run({ apply: true, links: [{ hr: SAME_PIN, platform: PT_OTHER }] });
    expect(companies.find((c) => c.id === SAME_PIN)!.platform_tenant_id).toBe(PT_OTHER);
    expect(t).toMatchObject({ linked: 0, waiting_for_console: 1, failed: 0 });
    expect(lines.join(' | ')).toContain('Switch HR on for it in the console');
  });
  it('--link never moves a company already on another platform tenant', async () => {
    const t = await run({ apply: true, links: [{ hr: LINKED, platform: PT_OTHER }] });
    expect(companies.find((c) => c.id === LINKED)!.platform_tenant_id).toBe(PT_LINKED);
    expect(t.failed).toBe(1);
  });
  it('a platform failure is counted (exit 1) and the rest carry on', async () => {
    const failing = { ...platform, call: async (m: string, p: string, b: unknown) => {
      if (p.startsWith('/products/hr/organizations/')) throw new PlatformError(503, 'platform_unavailable', 'down');
      return platform.call(m, p, b);
    } };
    const t = await script.run({ apply: true, links: [], store, platform: failing, members, memberStore, log: (l: string) => lines.push(l) } as never);
    expect(t).toMatchObject({ registered: 0, failed: 1 });
    expect(companies.find((c) => c.id === CLEAN)!.platform_tenant_id).toBeNull();
  });
  it("never lists or registers HR's internal companies (plan internal, the default company)", async () => {
    await run({ apply: true });
    const out = lines.join(' | ');
    expect(out).not.toContain('00000000-0000-0000-0000-000000000001');
    expect(out).not.toContain('Figbloom Demo');
    expect(calls.some((c) => c.path.includes('000000000001') || c.path.includes(id(8)))).toBe(false);
  });
  it('prints IDs, names and counts only: no KRA PINs, subs or emails', async () => {
    await run({ apply: true });
    const out = lines.join(' | ');
    expect(out).not.toMatch(/P051234567X|A000000001Z|sub-1|@/i);
  });
});
