// @vitest-environment node
//
// HR set up from the platform's company profile (20261205100000_platform_hr_setup_from_profile.sql,
// ERP/PORTAL_CONTRACT.md 11.3): platform_setup_hr() = platform_enable_hr() + the profile, in one transaction.
//   a new company takes the whole profile (country, currency, financial year, KRA PIN, address, branches)
//   an existing company keeps everything it has; only empty fields are filled; nothing is overwritten
//   values HR's checks refuse are left (and named), never stop the set-up
//   portal, signup and console sources: the plain "Company admin" leave chain, remembered as the source
//   an is_head_office that isn't a JSON boolean never fails the set-up
//   running it twice changes nothing more
//   platform_member_removals: deleting a membership of a linked company keeps the Figbloom account removed from it
import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { bootLiveDb } from './db';

const PT_NEW = '7c3e1d20-5b6a-4f7e-9c11-0a1b2c3d4e01';
const PT_OLD = '7c3e1d20-5b6a-4f7e-9c11-0a1b2c3d4e02';
const PT_PORTAL = '7c3e1d20-5b6a-4f7e-9c11-0a1b2c3d4e03';
const PT_SIGNUP = '7c3e1d20-5b6a-4f7e-9c11-0a1b2c3d4e04';
const PT_BAD = '7c3e1d20-5b6a-4f7e-9c11-0a1b2c3d4e05';
const PT_FLEET = '7c3e1d20-5b6a-4f7e-9c11-0a1b2c3d4e06';
const PT_CONSOLE = '7c3e1d20-5b6a-4f7e-9c11-0a1b2c3d4e07';
const PT_ODD = '7c3e1d20-5b6a-4f7e-9c11-0a1b2c3d4e08';
const PT_GONE = '7c3e1d20-5b6a-4f7e-9c11-0a1b2c3d4e09';
const PT_OWN = '7c3e1d20-5b6a-4f7e-9c11-0a1b2c3d4e11';
const PT_OWN_SCHOOL = '7c3e1d20-5b6a-4f7e-9c11-0a1b2c3d4e12';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the functions' JSON answers
type J = any;

let db: PGlite;
const rows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;

const PROFILE = {
  tenant_id: PT_NEW, version: 3, legal_name: 'Kiruti Farms Limited', display_name: 'Kiruti Farms', country: 'TZ',
  tax_pin: 'P051234567X', registration_no: 'PVT-2019-001', address_line1: 'Plot 12, Mombasa Road', address_line2: null,
  city: 'Dar es Salaam', region: 'Ilala', postal_code: '00100', contact_email: 'Office@Kiruti.example', contact_phone: '+255 700 000000',
  logo_key: null, currency: 'TZS', currency_is_default: true, financial_year_start_month: 7, logo_url: null,
};
const BRANCHES = [
  { id: 'b1', name: 'Dar HQ', code: 'DAR', address_line1: 'Plot 12', address_line2: null, city: 'Dar es Salaam', region: 'Ilala', postal_code: '00100', is_head_office: true, status: 'active', version: 1 },
  { id: 'b2', name: 'Arusha depot', code: null, address_line1: null, address_line2: null, city: 'Arusha', region: null, postal_code: null, is_head_office: false, status: 'active', version: 1 },
  { id: 'b3', name: 'Closed shed', code: null, address_line1: null, address_line2: null, city: null, region: null, postal_code: null, is_head_office: false, status: 'closed', version: 2 },
];

const setup = async (pt: string, name: string, source: string, profile: unknown, branches: unknown, admins: unknown[] = []) =>
  (await rows<{ tenant_id: string; created: boolean; invited: number; profile: J }>(
    `select * from platform_setup_hr($1, $2, null, $3::jsonb, $4, $5::jsonb, $6::jsonb)`,
    [pt, name, JSON.stringify(admins), source, profile === null ? null : JSON.stringify(profile), branches === null ? null : JSON.stringify(branches)]))[0];
const companyProfile = async (tenant: string) =>
  (await rows<J>(`select company_name, registration_no, official_email, official_phone, address_line1, address_line2, city, postal_code,
                         country, base_currency, fiscal_year_start_month from company_profile where tenant_id = $1`, [tenant]))[0];
const pin = async (tenant: string) => (await rows<{ p: string | null }>(`select employer_kra_pin p from company_payroll_settings where tenant_id = $1`, [tenant]))[0]?.p ?? null;
const branches = async (tenant: string) =>
  (await rows<{ name: string; country: string; currency: string; city: string | null; address: string | null; is_default: boolean }>(
    `select name, country, currency, city, address, is_default from branches where tenant_id = $1 order by is_default desc, name`, [tenant]));
const steps = async (tenant: string) =>
  (await rows<{ approver_type: string; approver_role: string | null; label: string | null }>(
    `select s.approver_type, s.approver_role, s.label from approval_steps s join approval_workflows w on w.id = s.workflow_id
     where w.tenant_id = $1 and w.kind = 'leave' order by s.position`, [tenant])).map((s) => [s.approver_type, s.approver_role, s.label]);
const source = async (tenant: string) => (await rows<{ s: string | null }>(`select platform_source s from tenants where id = $1`, [tenant]))[0].s;

beforeAll(async () => {
  db = await bootLiveDb();
  await db.exec(`delete from holidays where source = 'auto'`);
}, 180000);

describe('a company made from the profile', () => {
  let tenant: string;
  it('creates the company, invites the admins and fills the whole profile in', async () => {
    const r = await setup(PT_NEW, 'Kiruti Farms Limited', 'console', PROFILE, BRANCHES, [{ email: 'Owner@Kiruti.example' }]);
    tenant = r.tenant_id;
    expect(r.created).toBe(true);
    expect(r.invited).toBe(1);
    expect(await companyProfile(tenant)).toEqual({
      company_name: 'Kiruti Farms Limited', registration_no: 'PVT-2019-001', official_email: 'office@kiruti.example',
      official_phone: '+255 700 000000', address_line1: 'Plot 12, Mombasa Road', address_line2: null, city: 'Dar es Salaam',
      postal_code: '00100', country: 'Tanzania', base_currency: 'TZS', fiscal_year_start_month: 7,
    });
    expect(await pin(tenant)).toBe('P051234567X');
    expect(r.profile.filled).toEqual(expect.arrayContaining(['registration_no', 'contact_email', 'contact_phone', 'address_line1', 'city',
      'postal_code', 'country', 'currency', 'financial_year_start_month', 'tax_pin']));
    expect(r.profile.left).toEqual(['region', 'display_name']);
    // the head office renames HR's own "Head office" (not an added branch); Arusha is added; the closed shed is not
    expect(r.profile).toMatchObject({ branches_added: 1, head_office_renamed: true });
  });
  it('the head office becomes HR\'s default branch; other active branches are added; closed ones are not', async () => {
    expect(await branches(tenant)).toEqual([
      { name: 'Dar HQ', country: 'Tanzania', currency: 'TZS', city: 'Dar es Salaam', address: 'Plot 12, Ilala, 00100', is_default: true },
      { name: 'Arusha depot', country: 'Tanzania', currency: 'TZS', city: 'Arusha', address: null, is_default: false },
    ]);
  });
  it('running it again changes nothing and adds nothing', async () => {
    const before = [await companyProfile(tenant), await pin(tenant), await branches(tenant)];
    const r = await setup(PT_NEW, 'Kiruti Farms Limited', 'console', PROFILE, BRANCHES, [{ email: 'owner@kiruti.example' }]);
    expect(r).toMatchObject({ tenant_id: tenant, created: false, invited: 0 });
    expect(r.profile.filled).toEqual([]);
    expect(r.profile).toMatchObject({ branches_added: 0, head_office_renamed: false });
    expect([await companyProfile(tenant), await pin(tenant), await branches(tenant)]).toEqual(before);
  });
});

describe('a company that already exists', () => {
  let tenant: string;
  beforeAll(async () => {
    tenant = (await rows<{ tenant_id: string }>(`select tenant_id from platform_enable_hr($1, 'Old Co Ltd', null, '[]'::jsonb, 'fleet')`, [PT_OLD]))[0].tenant_id;
    await db.query(`update company_profile set registration_no = 'OWN-1', city = 'Nakuru', fiscal_year_start_month = 4 where tenant_id = $1`, [tenant]);
    await db.query(`insert into company_payroll_settings (tenant_id, employer_kra_pin) values ($1, 'A000000001B')`, [tenant]);
  });
  it('keeps what the company set and fills only what is empty', async () => {
    const r = await setup(PT_OLD, 'Old Co Ltd', 'console', { ...PROFILE, tenant_id: PT_OLD }, BRANCHES);
    expect(r.created).toBe(false);
    expect(await companyProfile(tenant)).toMatchObject({
      registration_no: 'OWN-1', city: 'Nakuru', fiscal_year_start_month: 4, country: 'Kenya', base_currency: 'KES',
      official_email: 'office@kiruti.example', address_line1: 'Plot 12, Mombasa Road', postal_code: '00100',
    });
    expect(await pin(tenant)).toBe('A000000001B');
    expect(r.profile.left).toEqual(expect.arrayContaining(['registration_no', 'city', 'country', 'currency', 'financial_year_start_month', 'tax_pin']));
  });
  it('adds the branches it lacks, and leaves its own default "Head office" alone', async () => {
    expect((await branches(tenant)).map((b) => [b.name, b.is_default])).toEqual([['Head office', true], ['Arusha depot', false], ['Dar HQ', false]]);
  });
  it('keeps its source and leave chain', async () => {
    expect(await source(tenant)).toBe('fleet');
  });
});

describe('where the switch-on came from', () => {
  it('portal: remembered, with the plain Company admin leave chain (not Schools\')', async () => {
    const r = await setup(PT_PORTAL, 'Portal Requested Ltd', 'portal', { country: 'KE' }, []);
    expect(await source(r.tenant_id)).toBe('portal');
    expect(await steps(r.tenant_id)).toEqual([['leave_approver', null, null], ['role', 'ADMIN', 'Company admin']]);
  });
  it('signup: the same', async () => {
    const r = await setup(PT_SIGNUP, 'Signed Up Ltd', 'signup', null, null);
    expect(await source(r.tenant_id)).toBe('signup');
    expect(await steps(r.tenant_id)).toEqual([['leave_approver', null, null], ['role', 'ADMIN', 'Company admin']]);
  });
  it('console with no product hint: a standalone company too, not Schools (Mike, 2026-12-05)', async () => {
    const r = await setup(PT_CONSOLE, 'Console Co', 'console', null, null);
    expect(await source(r.tenant_id)).toBe('console');
    expect(await steps(r.tenant_id)).toEqual([['leave_approver', null, null], ['role', 'ADMIN', 'Company admin']]);
  });
  it('a company HR made itself and registered (no source yet) switched on from the console: console, never Schools', async () => {
    const OWN = '00000000-0000-0000-0000-00000000f0d1';
    await db.exec(`insert into tenants (id, name, slug, platform_tenant_id) values ('${OWN}', 'Own Registered Ltd', 'own-registered', '${PT_OWN}')`);
    const before = await steps(OWN);
    const r = await setup(PT_OWN, 'Own Registered Ltd', 'console', null, null);
    expect(r).toMatchObject({ tenant_id: OWN, created: false });
    expect(await source(OWN)).toBe('console');
    expect(await steps(OWN)).toEqual(before);
  });
  it('a found company with no source and an explicit Schools event still becomes Schools', async () => {
    const OWN = '00000000-0000-0000-0000-00000000f0d2';
    await db.exec(`insert into tenants (id, name, slug, platform_tenant_id) values ('${OWN}', 'Own School Ltd', 'own-school', '${PT_OWN_SCHOOL}')`);
    await setup(PT_OWN_SCHOOL, 'Own School Ltd', 'schools', null, null);
    expect(await source(OWN)).toBe('schools');
  });
  it('a found company keeps a source it already has', async () => {
    await setup(PT_FLEET, 'Fleet Co', 'fleet', null, null);
    const r = await setup(PT_FLEET, 'Fleet Co', 'console', null, null);
    expect(await source(r.tenant_id)).toBe('fleet');
  });
  it('a product HR maps keeps its own (fleet)', async () => {
    const r = await setup(PT_FLEET, 'Fleet Co', 'fleet', null, null);
    expect(await source(r.tenant_id)).toBe('fleet');
  });
});

describe('values HR does not accept', () => {
  it('are left, named, and never stop the set-up', async () => {
    const r = await setup(PT_BAD, 'Odd Values Ltd', 'console', {
      country: 'FR', tax_pin: 'X12', contact_email: 'not an email', contact_phone: 'call me', registration_no: 'R'.repeat(50),
      city: 'C'.repeat(80), logo_url: 'https://example.invalid/logo.png', financial_year_start_month: 13,
    }, [{ name: '   ', status: 'active' }, 'not a branch']);
    expect(r.created).toBe(true);
    expect(r.profile.filled).toEqual([]);
    expect(r.profile.left).toEqual(expect.arrayContaining(['country', 'tax_pin', 'contact_email', 'contact_phone', 'registration_no', 'city', 'logo_url']));
    expect(await companyProfile(r.tenant_id)).toMatchObject({ country: 'Kenya', base_currency: 'KES', fiscal_year_start_month: 1, official_email: null });
    expect(await pin(r.tenant_id)).toBeNull();
    expect((await branches(r.tenant_id)).map((b) => b.name)).toEqual(['Head office']);
  });
  it('is_head_office that is not a JSON boolean: never an error; only true (or "true") counts', async () => {
    const r = await setup(PT_ODD, 'Odd Branches Ltd', 'portal', null, [
      { name: 'Yes HQ', is_head_office: 'yes', status: 'active' },
      { name: 'One HQ', is_head_office: 1, status: 'active' },
      { name: 'Object HQ', is_head_office: { a: 1 }, status: 'active' },
      { name: 'Text True HQ', is_head_office: 'TRUE', status: 'active' },
    ]);
    expect(r.created).toBe(true);
    expect((await branches(r.tenant_id)).map((b) => [b.name, b.is_default])).toEqual([
      ['Text True HQ', true], ['Object HQ', false], ['One HQ', false], ['Yes HQ', false],
    ]);
  });
  it('only the server may call it', async () => {
    const grants = await rows<{ grantee: string }>(
      `select grantee from information_schema.routine_privileges where routine_name = 'platform_setup_hr' and privilege_type = 'EXECUTE' order by grantee`);
    expect(grants.map((g) => g.grantee)).not.toContain('authenticated');
    expect(grants.map((g) => g.grantee)).not.toContain('anon');
  });
});

describe('platform_member_removals (removals kept for the platform)', () => {
  const U_LINKED = '00000000-0000-0000-0000-00000000f001';
  const U_NOSUB = '00000000-0000-0000-0000-00000000f002';
  const OWN = '00000000-0000-0000-0000-00000000f0c1';
  let linked: string;
  const kept = async () =>
    rows<{ tenant_id: string; user_id: string; sub: string; attempts: number }>(`select tenant_id, user_id, sub, attempts from platform_member_removals order by id`);
  beforeAll(async () => {
    linked = (await setup(PT_GONE, 'Removals Co', 'portal', null, null)).tenant_id;
    await db.exec(`
      insert into auth.users (id, email) values ('${U_LINKED}', 'linked@removals.example'), ('${U_NOSUB}', 'nosub@removals.example');
      insert into identity_links (user_id, pool, sub) values ('${U_LINKED}', 'customers', 'sub-removed');
      insert into tenants (id, name, slug) values ('${OWN}', 'Own Co', 'own-co-removals');
      insert into memberships (user_id, tenant_id, role) values
        ('${U_LINKED}', '${linked}', 'ADMIN'), ('${U_NOSUB}', '${linked}', 'STAFF'), ('${U_LINKED}', '${OWN}', 'STAFF');
    `);
  });
  it('keeps the company and the Figbloom account when a login leaves a linked company', async () => {
    await db.exec(`delete from memberships where user_id = '${U_LINKED}' and tenant_id = '${linked}'`);
    expect(await kept()).toEqual([{ tenant_id: linked, user_id: U_LINKED, sub: 'sub-removed', attempts: 0 }]);
  });
  it('the account is still there after the login itself is deleted', async () => {
    await db.exec(`delete from auth.users where id = '${U_LINKED}'`);
    expect(await kept()).toEqual([{ tenant_id: linked, user_id: U_LINKED, sub: 'sub-removed', attempts: 0 }]);
  });
  it('nothing for a login with no Figbloom account, or a company not linked to the platform', async () => {
    await db.exec(`delete from memberships where user_id = '${U_NOSUB}'`);
    expect(await kept()).toHaveLength(1);
  });
  it('has no foreign key, so it never stops a company or a login from being deleted', async () => {
    const fks = await rows(`select 1 from information_schema.table_constraints where table_name = 'platform_member_removals' and constraint_type = 'FOREIGN KEY'`);
    expect(fks).toHaveLength(0);
  });
  it('only the server sees it', async () => {
    const grants = await rows<{ grantee: string }>(
      `select distinct grantee from information_schema.role_table_grants where table_name = 'platform_member_removals'`);
    expect(grants.map((g) => g.grantee)).not.toContain('authenticated');
    expect(grants.map((g) => g.grantee)).not.toContain('anon');
  });
});
