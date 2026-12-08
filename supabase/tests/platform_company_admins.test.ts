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
const PT2 = '7c3e1d20-5b6a-4f7e-9c11-0a1b2c3d4f02';
const PT_NONE = '7c3e1d20-5b6a-4f7e-9c11-0a1b2c3d4f99';
const OWNER = '00000000-0000-4000-8000-0000000000a1';
const STAFFER = '00000000-0000-4000-8000-0000000000a2';
const HR_ADMIN = '00000000-0000-4000-8000-0000000000a3';
const INVITED = '00000000-0000-4000-8000-0000000000a4';
const SUSPENDED_USER = '00000000-0000-4000-8000-0000000000a5';
const UNSENT_USER = '00000000-0000-4000-8000-0000000000a6';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the function's JSON answer
type J = any;
let db: PGlite;
let tenant: string;

// each event a second after the one before, unless a test says when
let clock = Date.parse('2026-12-08T09:00:00.000Z');
const changed = async (sub: string | null, email: string | null, isAdmin: boolean, pt = PT, at?: string) =>
  (await db.query<{ r: J }>(`select platform_member_changed($1, $2, $3, $4, $5) r`,
    [pt, sub, email, isAdmin, at ?? new Date((clock += 1000)).toISOString()])).rows[0].r.outcome;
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
  it('someone with no HR login is invited once as ADMIN; the login made from a claimed invite is the platform\'s', async () => {
    expect(await changed('sub-new', 'New@Admins.example', true)).toBe('invited');
    expect(await changed('sub-new', 'new@admins.example', true)).toBe('already_invited');
    const q = (await db.query<J>(`select role, via_platform, company_admin from invite_queue where tenant_id = $1 and email = 'new@admins.example'`, [tenant])).rows;
    expect(q).toEqual([{ role: 'ADMIN', via_platform: true, company_admin: true }]);
    await db.query(`select * from claim_invitations(100)`);
    expect(await changed('sub-new', 'new@admins.example', true)).toBe('already_invited');
    // the invitation is accepted (accept_invitation / invite_routes.js mark it before the membership is made)
    await db.query(`update invitations set status = 'accepted', accepted_at = now() where tenant_id = $1 and email = 'new@admins.example' and status = 'pending'`, [tenant]);
    await login(INVITED, 'new@admins.example', 'ADMIN', 'sub-new');
    expect(await member(INVITED)).toEqual({ role: 'ADMIN', admin_from_platform: true, platform_prior_role: 'STAFF' });
    expect(await changed('sub-new', 'new@admins.example', false)).toBe('demoted');
    expect((await member(INVITED)).role).toBe('STAFF');
  });
  it('an unsent (queued) company-admin invite does not mark a directly-inserted ADMIN membership', async () => {
    expect(await changed('sub-unsent', 'unsent@admins.example', true)).toBe('invited');
    await login(UNSENT_USER, 'unsent@admins.example', 'ADMIN', 'sub-unsent');
    expect(await member(UNSENT_USER)).toEqual({ role: 'ADMIN', admin_from_platform: false, platform_prior_role: null });
    // clean up so later last-admin counts aren't affected
    await db.query(`delete from memberships where tenant_id = $1 and user_id = $2`, [tenant, UNSENT_USER]);
  });
  it('is_admin false drops an unsent company-admin invitation', async () => {
    expect(await changed('sub-later', 'later@admins.example', true)).toBe('invited');
    expect(await changed('sub-later', 'later@admins.example', false)).toBe('no_login');
    const q = (await db.query<J>(`select status, company_admin from invite_queue where tenant_id = $1 and email = 'later@admins.example'`, [tenant])).rows;
    expect(q).toEqual([{ status: 'skipped', company_admin: false }]);
  });
  it('is_admin false revokes an already-claimed pending ADMIN invitation and clears company_admin', async () => {
    expect(await changed('sub-rev', 'revoked@admins.example', true)).toBe('invited');
    const claimed = (await db.query<J>(`select id, email, role from claim_invitations(100) where email = 'revoked@admins.example'`)).rows;
    expect(claimed).toHaveLength(1);
    const invBefore = (await db.query<J>(
      `select i.status from invitations i join invite_queue q on q.invitation_id = i.id where q.id = $1`, [claimed[0].id],
    )).rows;
    expect(invBefore).toEqual([{ status: 'pending' }]);

    expect(await changed('sub-rev', 'revoked@admins.example', false)).toBe('no_login');

    const invAfter = (await db.query<J>(
      `select i.status from invitations i join invite_queue q on q.invitation_id = i.id where q.id = $1`, [claimed[0].id],
    )).rows;
    expect(invAfter).toEqual([{ status: 'revoked' }]);
    const qAfter = (await db.query<J>(`select company_admin from invite_queue where id = $1`, [claimed[0].id])).rows;
    expect(qAfter).toEqual([{ company_admin: false }]);
  });
  it('upgrades an existing queued STAFF invite in place without unique violation, and supersedes a sending STAFF invite cleanly', async () => {
    // 1. Existing queued STAFF invite -> upgraded in place
    await db.query(
      `insert into invite_queue (tenant_id, batch_id, email, role, requested_by, via_platform, company_admin)
       values ($1, gen_random_uuid(), 'StaffInvite@Admins.example', 'STAFF', $2, false, false)`,
      [tenant, STAFFER],
    );
    expect(await changed('sub-staff-inv', 'staffinvite@admins.example', true)).toBe('invited');
    const upgraded = (await db.query<J>(
      `select role, company_role_id, requested_by, via_platform, company_admin, status
       from invite_queue where tenant_id = $1 and lower(email) = 'staffinvite@admins.example'`, [tenant],
    )).rows;
    expect(upgraded).toEqual([
      { role: 'ADMIN', company_role_id: null, requested_by: null, via_platform: true, company_admin: true, status: 'queued' },
    ]);
    // claim_invitations succeeds because requested_by is null and via_platform is true
    const claimedUpgraded = (await db.query<J>(
      `select email, role from claim_invitations(100) where email = 'staffinvite@admins.example'`,
    )).rows;
    expect(claimedUpgraded).toEqual([{ email: 'staffinvite@admins.example', role: 'ADMIN' }]);

    // 2. Existing sending STAFF invite -> old invitation revoked, old queue row skipped, new ADMIN row queued
    await db.query(
      `insert into invite_queue (tenant_id, batch_id, email, role, requested_by, via_platform, company_admin)
       values ($1, gen_random_uuid(), 'sending-staff@admins.example', 'STAFF', $2, false, false)`,
      [tenant, HR_ADMIN],
    );
    const claimedStaff = (await db.query<J>(
      `select id, email, role from claim_invitations(100) where email = 'sending-staff@admins.example'`,
    )).rows;
    expect(claimedStaff).toHaveLength(1);
    expect(await changed('sub-sending-staff', 'sending-staff@admins.example', true)).toBe('invited');
    const oldInv = (await db.query<J>(
      `select i.status from invitations i join invite_queue q on q.invitation_id = i.id where q.id = $1`, [claimedStaff[0].id],
    )).rows;
    expect(oldInv).toEqual([{ status: 'revoked' }]);
    const rows = (await db.query<J>(
      `select role, status, via_platform, company_admin from invite_queue
       where tenant_id = $1 and lower(email) = 'sending-staff@admins.example' order by id`, [tenant],
    )).rows;
    expect(rows).toEqual([
      { role: 'STAFF', status: 'skipped', via_platform: false, company_admin: false },
      { role: 'ADMIN', status: 'queued', via_platform: true, company_admin: true },
    ]);

    // 3. Existing queued HR-created ADMIN invite -> already_invited (no 23505)
    await db.query(
      `insert into invite_queue (tenant_id, batch_id, email, role, requested_by, via_platform, company_admin)
       values ($1, gen_random_uuid(), 'hr-admin-inv@admins.example', 'ADMIN', $2, false, false)`,
      [tenant, HR_ADMIN],
    );
    expect(await changed('sub-hr-admin-inv', 'hr-admin-inv@admins.example', true)).toBe('already_invited');
  });
  it('does not promote suspended or deactivated memberships', async () => {
    await login(SUSPENDED_USER, 'suspended@admins.example', 'STAFF', 'sub-suspended');
    await db.query(`update memberships set account_status = 'SUSPENDED' where tenant_id = $1 and user_id = $2`, [tenant, SUSPENDED_USER]);
    expect(await changed('sub-suspended', 'suspended@admins.example', true)).toBe('not_active');
    expect(await member(SUSPENDED_USER)).toEqual({ role: 'STAFF', admin_from_platform: false, platform_prior_role: null });
    await db.query(`update memberships set account_status = 'DEACTIVATED' where tenant_id = $1 and user_id = $2`, [tenant, SUSPENDED_USER]);
    expect(await changed('sub-suspended', 'suspended@admins.example', true)).toBe('not_active');
    expect(await member(SUSPENDED_USER)).toEqual({ role: 'STAFF', admin_from_platform: false, platform_prior_role: null });
  });
  it('assigning a custom ADMIN company role in HR clears admin_from_platform', async () => {
    await changed('sub-staff', 'staff@admins.example', true);
    expect(await member(STAFFER)).toMatchObject({ role: 'ADMIN', admin_from_platform: true });
    const roleId = (await db.query<{ id: string }>(
      `insert into company_roles (tenant_id, name, base_role, role_key)
       values ($1, 'Custom Admin', 'ADMIN', 'custom_admin') returning id`,
      [tenant],
    )).rows[0].id;
    await db.query(`update memberships set company_role_id = $1 where tenant_id = $2 and user_id = $3`, [roleId, tenant, STAFFER]);
    expect(await member(STAFFER)).toEqual({ role: 'ADMIN', admin_from_platform: false, platform_prior_role: null });
    expect(await changed('sub-staff', 'staff@admins.example', false)).toBe('unchanged');
    // restore STAFFER back to HR for clean state
    await db.query(`update memberships set role = 'HR', company_role_id = null where tenant_id = $1 and user_id = $2`, [tenant, STAFFER]);
  });
  it('writes audit_log entries for promoted, demoted, and invited', async () => {
    const actions = (await db.query<{ action_type: string; table_name: string }>(
      `select distinct action_type, table_name from audit_log
       where tenant_id = $1 and action_type like 'PLATFORM_COMPANY_ADMIN_%' order by action_type`, [tenant],
    )).rows;
    expect(actions).toEqual([
      { action_type: 'PLATFORM_COMPANY_ADMIN_DEMOTED', table_name: 'memberships' },
      { action_type: 'PLATFORM_COMPANY_ADMIN_INVITED', table_name: 'invite_queue' },
      { action_type: 'PLATFORM_COMPANY_ADMIN_PROMOTED', table_name: 'memberships' },
    ]);
  });
  it('platform_enable_hr marks switch-on invites with role owner/admin as company_admin = true', async () => {
    const t2 = (await db.query<{ tenant_id: string }>(
      `select tenant_id from platform_enable_hr($1, 'Switch On Co', null, $2::jsonb, 'console')`,
      [PT2, JSON.stringify([
        { email: 'owner@co2.example', role: 'owner' },
        { email: 'admin@co2.example', role: 'Admin' },
        { email: 'head@co2.example', role: 'school_admin' },
        { email: 'plain@co2.example', role: null },
      ])],
    )).rows[0].tenant_id;
    const rows = (await db.query<J>(
      `select email, role, company_admin from invite_queue where tenant_id = $1 order by email`, [t2],
    )).rows;
    expect(rows).toEqual([
      { email: 'admin@co2.example', role: 'ADMIN', company_admin: true },
      { email: 'head@co2.example', role: 'ADMIN', company_admin: false },
      { email: 'owner@co2.example', role: 'ADMIN', company_admin: true },
      { email: 'plain@co2.example', role: 'ADMIN', company_admin: false },
    ]);
  });
  it('a login with the same address but another Figbloom account is never matched by email', async () => {
    expect(await changed('sub-stranger', 'boss@admins.example', true)).toBe('not_linked');
    expect(await member(HR_ADMIN)).toMatchObject({ role: 'ADMIN', admin_from_platform: false });
  });
  it('only the server may call it', async () => {
    const grants = (await db.query<{ ok: boolean }>(`select has_function_privilege('authenticated', 'platform_member_changed(uuid, text, text, boolean, timestamptz)', 'execute') ok`)).rows[0];
    expect(grants.ok).toBe(false);
  });
});

describe('review follow-up (20261208200000)', () => {
  const PT3 = '7c3e1d20-5b6a-4f7e-9c11-0a1b2c3d4f03';
  const A = '00000000-0000-4000-8000-0000000000b1';
  const B = '00000000-0000-4000-8000-0000000000b2';
  const C = '00000000-0000-4000-8000-0000000000b3';
  const D = '00000000-0000-4000-8000-0000000000b4';
  let t3: string;
  const in3 = async (id: string, email: string, role: string, sub: string) => {
    await db.query(`insert into auth.users (id, email) values ($1, $2)`, [id, email]);
    await db.query(`insert into memberships (user_id, tenant_id, role) values ($1, $2, $3)`, [id, t3, role]);
    await db.query(`insert into identity_links (user_id, pool, sub) values ($1, 'customers', $2)`, [id, sub]);
  };
  const role3 = async (id: string) =>
    (await db.query<J>(`select role, account_status, admin_from_platform from memberships where tenant_id = $1 and user_id = $2`, [t3, id])).rows[0];
  const at = (s: number) => new Date(Date.parse('2026-12-09T09:00:00.000Z') + s * 1000).toISOString();

  beforeAll(async () => {
    t3 = (await db.query<{ tenant_id: string }>(`select tenant_id from platform_enable_hr($1, 'Order Co Ltd', null, '[]'::jsonb, 'console')`, [PT3])).rows[0].tenant_id;
    await in3(A, 'a@order.example', 'ADMIN', 'sub-a');
    await in3(B, 'b@order.example', 'STAFF', 'sub-b');
  });

  it('requires occurred_at; the 4-argument version (the server before this change) applies as of now', async () => {
    await expect(db.query(`select platform_member_changed($1, 'sub-b', null, true, null)`, [PT3])).rejects.toThrow(/occurred_at is required/);
    expect((await db.query<{ r: J }>(`select platform_member_changed($1, 'sub-nobody', null, false) r`, [PT3])).rows[0].r.outcome).toBe('no_login');
    const g = (await db.query<{ ok: boolean }>(`select has_function_privilege('authenticated', 'platform_member_changed(uuid, text, text, boolean)', 'execute') ok`)).rows[0];
    expect(g.ok).toBe(false);
  });

  it('drops an older event arriving after a newer one: a promote retried after a newer demote stays demoted', async () => {
    expect(await changed('sub-b', null, true, PT3, at(1))).toBe('promoted');
    expect(await changed('sub-b', null, false, PT3, at(3))).toBe('demoted');
    expect(await changed('sub-b', null, true, PT3, at(1))).toBe('stale');
    expect(await changed('sub-b', null, true, PT3, at(2))).toBe('stale');
    expect(await role3(B)).toMatchObject({ role: 'STAFF', admin_from_platform: false });
    // the same occurred_at again changes nothing; a newer one applies
    expect(await changed('sub-b', null, false, PT3, at(3))).toBe('unchanged');
    expect(await changed('sub-b', null, true, PT3, at(4))).toBe('promoted');
    // someone with no login yet: an older invite never follows a newer "not an admin"
    expect(await changed('sub-x', 'x@order.example', false, PT3, at(6))).toBe('no_login');
    expect(await changed('sub-x', 'x@order.example', true, PT3, at(5))).toBe('stale');
    expect((await db.query(`select 1 from invite_queue where tenant_id = $1 and email = 'x@order.example'`, [t3])).rows).toEqual([]);
  });

  it('HR can never demote the last active ADMIN, in either order with the platform (the same lock)', async () => {
    // A (HR's ADMIN) and B (the platform's) are the two ADMINs. The platform demotes B; then HR demoting A is refused.
    expect(await role3(B)).toMatchObject({ role: 'ADMIN', admin_from_platform: true });
    expect(await changed('sub-b', null, false, PT3, at(10))).toBe('demoted');
    await expect(db.query(`update memberships set role = 'STAFF' where tenant_id = $1 and user_id = $2`, [t3, A]))
      .rejects.toThrow(/at least one active administrator/);
    // the HR upsert admin_routes.js makes is refused the same way
    await expect(db.query(
      `insert into memberships (user_id, tenant_id, role, account_status) values ($1, $2, 'STAFF', 'ACTIVE')
       on conflict (user_id, tenant_id) do update set role = excluded.role, account_status = excluded.account_status`, [A, t3],
    )).rejects.toThrow(/at least one active administrator/);
    expect(await role3(A)).toMatchObject({ role: 'ADMIN', account_status: 'ACTIVE' });

    // the other order: B is the platform's ADMIN again; HR demotes A first, then the platform keeps B
    expect(await changed('sub-b', null, true, PT3, at(11))).toBe('promoted');
    await db.query(`update memberships set role = 'STAFF' where tenant_id = $1 and user_id = $2`, [t3, A]);
    expect(await changed('sub-b', null, false, PT3, at(12))).toBe('kept_last_admin');
    expect(await role3(B)).toMatchObject({ role: 'ADMIN' });
    await db.query(`update memberships set role = 'ADMIN' where tenant_id = $1 and user_id = $2`, [t3, A]);
  });

  it('an ADMIN HR gave is never marked as the platform\'s, even with a company-admin invitation about', async () => {
    // a sent company-admin invitation, then HR invites the same address itself (its link replaces the platform's)
    expect(await changed('sub-c', 'c@order.example', true, PT3, at(20))).toBe('invited');
    await db.query(`select * from claim_invitations(100)`);
    await db.query(`update invitations set status = 'revoked' where tenant_id = $1 and email = 'c@order.example' and status = 'pending'`, [t3]);
    await db.query(
      `insert into invitations (tenant_id, email, role, token_hash, invited_by, created_at) values ($1, 'c@order.example', 'ADMIN', 'hr-token-c', $2, now() + interval '1 second')`,
      [t3, A],
    );
    await db.query(`update invitations set status = 'accepted', accepted_at = now() where tenant_id = $1 and token_hash = 'hr-token-c'`, [t3]);
    await in3(C, 'c@order.example', 'ADMIN', 'sub-c');
    expect(await role3(C)).toMatchObject({ role: 'ADMIN', admin_from_platform: false });

    // a sent, still pending company-admin invitation, and HR adds the person directly as ADMIN
    expect(await changed('sub-d', 'd@order.example', true, PT3, at(21))).toBe('invited');
    await db.query(`select * from claim_invitations(100)`);
    await in3(D, 'd@order.example', 'ADMIN', 'sub-d');
    expect(await role3(D)).toMatchObject({ role: 'ADMIN', admin_from_platform: false });
  });

  it('taking the company level back never skips an invitation HR made itself', async () => {
    // HR queued a MANAGER invitation; the company level upgraded it to ADMIN; then took it back before it was sent
    await db.query(
      `insert into invite_queue (tenant_id, batch_id, email, role, requested_by, via_platform, company_admin)
       values ($1, gen_random_uuid(), 'e@order.example', 'MANAGER', $2, false, false)`, [t3, A],
    );
    expect(await changed('sub-e', 'e@order.example', true, PT3, at(30))).toBe('invited');
    expect(await changed('sub-e', 'e@order.example', false, PT3, at(31))).toBe('no_login');
    const q = (await db.query<J>(
      `select role, status, requested_by, via_platform, company_admin, platform_prior_role from invite_queue where tenant_id = $1 and email = 'e@order.example'`, [t3],
    )).rows;
    expect(q).toEqual([{ role: 'MANAGER', status: 'queued', requested_by: A, via_platform: false, company_admin: false, platform_prior_role: null }]);

    // HR's invitation already being sent: superseded by the company level, and queued again when it is taken back
    await db.query(`update invite_queue set status = 'skipped' where tenant_id = $1 and email = 'e@order.example'`, [t3]);
    await db.query(
      `insert into invite_queue (tenant_id, batch_id, email, role, requested_by, via_platform, company_admin)
       values ($1, gen_random_uuid(), 'f@order.example', 'MANAGER', $2, false, false)`, [t3, A],
    );
    await db.query(`select * from claim_invitations(100)`);
    expect(await changed('sub-f', 'f@order.example', true, PT3, at(32))).toBe('invited');
    await db.query(`select * from claim_invitations(100)`);
    expect(await changed('sub-f', 'f@order.example', false, PT3, at(33))).toBe('no_login');
    const f = (await db.query<J>(
      `select role, status, requested_by, company_admin from invite_queue where tenant_id = $1 and email = 'f@order.example' order by id`, [t3],
    )).rows;
    expect(f).toEqual([
      { role: 'MANAGER', status: 'skipped', requested_by: A, company_admin: false },
      { role: 'ADMIN', status: 'skipped', requested_by: null, company_admin: false },
      { role: 'MANAGER', status: 'queued', requested_by: A, company_admin: false },
    ]);
  });

  it('accepting a company-admin invitation as an existing (suspended) member marks the role as the platform one', async () => {
    const G = '00000000-0000-4000-8000-0000000000b7';
    await db.query(`insert into auth.users (id, email) values ($1, 'g@order.example')`, [G]);
    await db.query(`insert into memberships (user_id, tenant_id, role, account_status) values ($1, $2, 'STAFF', 'SUSPENDED')`, [G, t3]);
    // the platform invites them (no ACTIVE login: a queued company-admin invitation is made by hand, as for a member
    // HR suspended), it is sent, and they accept it while signed in
    await db.query(
      `insert into invite_queue (tenant_id, batch_id, email, role, requested_by, via_platform, company_admin)
       values ($1, gen_random_uuid(), 'g@order.example', 'ADMIN', null, true, true)`, [t3],
    );
    await db.query(`update invite_queue set status = 'queued' where tenant_id = $1 and email = 'g@order.example'`, [t3]);
    await db.query(`delete from memberships where tenant_id = $1 and user_id = $2`, [t3, G]);
    await db.query(`select * from claim_invitations(100)`);
    await db.query(`insert into memberships (user_id, tenant_id, role, account_status) values ($1, $2, 'STAFF', 'SUSPENDED')`, [G, t3]);
    const inv = (await db.query<{ id: string }>(`select id from invitations where tenant_id = $1 and email = 'g@order.example' and status = 'pending'`, [t3])).rows[0];
    await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [G]);
    try {
      await db.query(`select accept_my_invitation($1)`, [inv.id]);
    } finally {
      await db.query(`select set_config('request.jwt.claim.sub', '', false)`);
    }
    expect(await role3(G)).toMatchObject({ role: 'ADMIN', account_status: 'ACTIVE', admin_from_platform: true });
    const q = (await db.query<J>(`select company_admin from invite_queue where tenant_id = $1 and email = 'g@order.example'`, [t3])).rows;
    expect(q).toEqual([{ company_admin: false }]);
  });
});
