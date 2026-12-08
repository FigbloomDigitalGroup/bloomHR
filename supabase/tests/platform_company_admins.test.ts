// @vitest-environment node
//
// Company Admins from the platform (20261208100000_platform_company_admins.sql): platform_member_changed().
//   is_admin true makes a linked login ADMIN, remembered as the platform's; an HR-given ADMIN is left as HR's
//   is_admin false takes back only the platform's ADMIN, to the role before; never the last active ADMIN
//   no login yet: one ADMIN invitation; the login made from it is the platform's; is_admin false drops an unsent one
//   a role change in HR makes the role HR's; running anything twice changes nothing more
import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { bootLiveDb } from './db';

const PT = '7c3e1d20-5b6a-4f7e-9c11-0a1b2c3d4f01';
const PT_NONE = '7c3e1d20-5b6a-4f7e-9c11-0a1b2c3d4f99';
const OWNER = '00000000-0000-4000-8000-0000000000a1';
const STAFFER = '00000000-0000-4000-8000-0000000000a2';
const HR_ADMIN = '00000000-0000-4000-8000-0000000000a3';
const INVITED = '00000000-0000-4000-8000-0000000000a4';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the function's JSON answer
type J = any;
let db: PGlite;
let tenant: string;

const changed = async (sub: string | null, email: string | null, isAdmin: boolean, pt = PT) =>
  (await db.query<{ r: J }>(`select platform_member_changed($1, $2, $3, $4) r`, [pt, sub, email, isAdmin])).rows[0].r.outcome;
const member = async (user: string) =>
  (await db.query<J>(`select role, admin_from_platform, platform_prior_role from memberships where tenant_id = $1 and user_id = $2`, [tenant, user])).rows[0];
const login = async (id: string, email: string, role: string | null, sub: string | null) => {
  await db.query(`insert into auth.users (id, email) values ($1, $2)`, [id, email]);
  if (role) await db.query(`insert into memberships (user_id, tenant_id, role) values ($1, $2, $3)`, [id, tenant, role]);
  if (sub) await db.query(`insert into identity_links (user_id, pool, sub) values ($1, 'customers', $2)`, [id, sub]);
};

beforeAll(async () => {
  db = await bootLiveDb();
  tenant = (await db.query<{ tenant_id: string }>(`select tenant_id from platform_enable_hr($1, 'Admins Co Ltd', null, '[]'::jsonb, 'console')`, [PT])).rows[0].tenant_id;
  await login(STAFFER, 'staff@admins.example', 'HR', 'sub-staff');
  await login(HR_ADMIN, 'boss@admins.example', 'ADMIN', 'sub-boss');
  await login(OWNER, 'owner@admins.example', 'STAFF', 'sub-owner');
}, 180000);

describe('platform_member_changed()', () => {
  it('ignores a company HR does not have', async () => {
    expect(await changed('sub-staff', null, true, PT_NONE)).toBe('no_company');
  });
  it('makes a company Admin ADMIN, remembering the role before; again changes nothing', async () => {
    expect(await changed('sub-staff', 'staff@admins.example', true)).toBe('promoted');
    expect(await member(STAFFER)).toEqual({ role: 'ADMIN', admin_from_platform: true, platform_prior_role: 'HR' });
    expect(await changed('sub-staff', 'staff@admins.example', true)).toBe('already_admin');
    expect(await member(STAFFER)).toEqual({ role: 'ADMIN', admin_from_platform: true, platform_prior_role: 'HR' });
  });
  it('is_admin false gives back the role before; again changes nothing', async () => {
    expect(await changed('sub-staff', 'staff@admins.example', false)).toBe('demoted');
    expect(await member(STAFFER)).toEqual({ role: 'HR', admin_from_platform: false, platform_prior_role: null });
    expect(await changed('sub-staff', 'staff@admins.example', false)).toBe('unchanged');
  });
  it('an ADMIN given in HR stays when the company says is_admin false', async () => {
    expect(await changed('sub-boss', null, true)).toBe('already_admin');
    expect(await changed('sub-boss', null, false)).toBe('unchanged');
    expect(await member(HR_ADMIN)).toMatchObject({ role: 'ADMIN', admin_from_platform: false });
  });
  it('never takes back the last active ADMIN', async () => {
    await changed('sub-owner', null, true);
    await db.query(`update memberships set account_status = 'SUSPENDED' where user_id = $1 and tenant_id = $2`, [HR_ADMIN, tenant]);
    expect(await changed('sub-owner', null, false)).toBe('kept_last_admin');
    expect(await member(OWNER)).toMatchObject({ role: 'ADMIN', admin_from_platform: true });
    await db.query(`update memberships set account_status = 'ACTIVE' where user_id = $1 and tenant_id = $2`, [HR_ADMIN, tenant]);
    expect(await changed('sub-owner', null, false)).toBe('demoted');
    expect(await member(OWNER)).toMatchObject({ role: 'STAFF', admin_from_platform: false });
  });
  it('a role change made in HR makes the role HR\'s own', async () => {
    await changed('sub-owner', null, true);
    await db.query(`update memberships set role = 'HR' where user_id = $1 and tenant_id = $2`, [OWNER, tenant]);
    await db.query(`update memberships set role = 'ADMIN' where user_id = $1 and tenant_id = $2`, [OWNER, tenant]);
    expect(await member(OWNER)).toEqual({ role: 'ADMIN', admin_from_platform: false, platform_prior_role: null });
    expect(await changed('sub-owner', null, false)).toBe('unchanged');
    expect((await member(OWNER)).role).toBe('ADMIN');
  });
  it('someone with no HR login is invited once as ADMIN; the login made from it is the platform\'s', async () => {
    expect(await changed('sub-new', 'New@Admins.example', true)).toBe('invited');
    expect(await changed('sub-new', 'new@admins.example', true)).toBe('already_invited');
    const q = (await db.query<J>(`select role, via_platform, company_admin from invite_queue where tenant_id = $1 and email = 'new@admins.example'`, [tenant])).rows;
    expect(q).toEqual([{ role: 'ADMIN', via_platform: true, company_admin: true }]);
    await login(INVITED, 'new@admins.example', 'ADMIN', 'sub-new');
    expect(await member(INVITED)).toEqual({ role: 'ADMIN', admin_from_platform: true, platform_prior_role: 'STAFF' });
    expect(await changed('sub-new', 'new@admins.example', false)).toBe('demoted');
    expect((await member(INVITED)).role).toBe('STAFF');
  });
  it('is_admin false drops an unsent company-admin invitation', async () => {
    expect(await changed('sub-later', 'later@admins.example', true)).toBe('invited');
    expect(await changed('sub-later', 'later@admins.example', false)).toBe('no_login');
    const q = (await db.query<J>(`select status, company_admin from invite_queue where tenant_id = $1 and email = 'later@admins.example'`, [tenant])).rows;
    expect(q).toEqual([{ status: 'skipped', company_admin: false }]);
  });
  it('a login with the same address but another Figbloom account is never matched by email', async () => {
    expect(await changed('sub-stranger', 'boss@admins.example', true)).toBe('not_linked');
    expect(await member(HR_ADMIN)).toMatchObject({ role: 'ADMIN', admin_from_platform: false });
  });
  it('only the server may call it', async () => {
    const grants = (await db.query<{ ok: boolean }>(`select has_function_privilege('authenticated', 'platform_member_changed(uuid, text, text, boolean)', 'execute') ok`)).rows[0];
    expect(grants.ok).toBe(false);
  });
});
