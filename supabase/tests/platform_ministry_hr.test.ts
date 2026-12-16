// @vitest-environment node
//
// Figbloom Ministry + HR (20261216100000_platform_ministry_hr.sql, ERP/MINISTRY_HR_CONTRACT.md sections 3 to 7):
//   platform_upsert_ministry_staff()   a draft employee per ticked missionary or farm worker, mapped with source
//                                      'ministry'; versioned (stale versions change nothing); country only when shared;
//                                      start date only on create; hr.employee.linked queued once for a new person
//   a backfill hint (existing_employee_number) waits for an HR administrator: never linked automatically
//   ministry_link_decide()             confirm (link to the employee) or refuse (a new draft instead)
//   employees_ministry_fields_guard    a signed-in user can't change Ministry's name, job title or shared country
//   tenant isolation                   another company's Ministry person is invisible and untouched
import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { asUser, bootLiveDb } from './db';

const PT = '6b2d3b5f-4c8e-4d2f-8b66-3e9f1f8cad60';
const PT_OTHER = '6b2d3b5f-4c8e-4d2f-8b66-3e9f1f8cad61';
const PT_NONE = '6b2d3b5f-4c8e-4d2f-8b66-3e9f1f8cad62';
const ADMIN = '00000000-0000-0000-0000-00000000f301';
const OTHER_ADMIN = '00000000-0000-0000-0000-00000000f302';
const RUTH = 'b2c3d4e5-0000-4000-8000-000000000001';
const PETER = 'b2c3d4e5-0000-4000-8000-000000000002';
const HINTED = 'b2c3d4e5-0000-4000-8000-000000000003';
const REFUSED = 'b2c3d4e5-0000-4000-8000-000000000004';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the functions' JSON answers
type J = any;

let db: PGlite;
let slm: string;
let other: string;
const rows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
const enable = async (pt: string, name: string) =>
  (await rows<{ tenant_id: string }>(`select tenant_id from platform_enable_hr($1, $2, null, '[]'::jsonb, 'ministry')`, [pt, name]))[0].tenant_id;
const upsert = async (pt: string, person: string, p: Record<string, unknown>) =>
  (await rows<{ employee_number: string; outcome: string }>(
    `select * from platform_upsert_ministry_staff($1, $2, $3::jsonb)`, [pt, person, JSON.stringify(p)]))[0];
const fields = (extra: Record<string, unknown> = {}) => ({
  first: 'Ruth', middle: 'Achieng', last: 'Odhiambo', job_title: 'Missionary', country: 'Tanzania', country_shared: true,
  start_date: '2025-02-01', sign_in_subject: null, version: 1, ...extra,
});
const employee = async (tenant: string, number: string) =>
  (await rows<J>(`select "First Name" f, "Last Name" l, "Job Title" t, "Country" c, "Start Date" s, onboarding_status o
                  from employees where tenant_id = $1 and "Employee Number" = $2`, [tenant, number]))[0];
const linked = async (tenant: string) =>
  (await rows<J>(`select dedupe_key, data from platform_event_outbox where tenant_id = $1 and event_type = 'hr.employee.linked' order by created_at`, [tenant]));

beforeAll(async () => {
  db = await bootLiveDb();
  slm = await enable(PT, 'Seeking the Lost Mission');
  other = await enable(PT_OTHER, 'Other Mission');
  await db.exec(`
    insert into auth.users (id, email) values ('${ADMIN}', 'admin@slm.org'), ('${OTHER_ADMIN}', 'admin@other.org');
    insert into user_profiles (user_id, email, role, tenant_id) values
      ('${ADMIN}', 'admin@slm.org', 'ADMIN', '${slm}'), ('${OTHER_ADMIN}', 'admin@other.org', 'ADMIN', '${other}');
    update tenants set status = 'active' where id in ('${slm}', '${other}');
  `);
}, 120000);

describe('ministry.staff.created / .updated', () => {
  let ruth: string;

  it('a new person is a draft employee, mapped with source ministry, linked back once', async () => {
    const r = await upsert(PT, RUTH, fields());
    expect(r.outcome).toBe('created');
    ruth = r.employee_number;
    expect(await employee(slm, ruth)).toEqual({ f: 'Ruth', l: 'Odhiambo', t: 'Missionary', c: 'Tanzania', s: '2025-02-01', o: 'draft' });
    const m = (await rows<J>(`select source, source_version, country_shared from external_people where tenant_id = $1 and external_id = $2`, [slm, RUTH]))[0];
    expect(m).toEqual({ source: 'ministry', source_version: 1, country_shared: true });
    expect(await linked(slm)).toEqual([{ dedupe_key: `${RUTH}:${ruth}`, data: { external_id: RUTH, employee_number: ruth, source: 'ministry' } }]);
  });

  it('an update brings the draft up to date; the start date is only set on create', async () => {
    expect((await upsert(PT, RUTH, fields({ version: 2, last: 'Mwangi', start_date: '2026-01-01' }))).outcome).toBe('updated');
    expect(await employee(slm, ruth)).toMatchObject({ l: 'Mwangi', s: '2025-02-01' });
    expect(await linked(slm)).toHaveLength(1);
  });

  it('a version not higher than the applied one is stale and changes nothing', async () => {
    expect((await upsert(PT, RUTH, fields({ version: 2, last: 'Older' }))).outcome).toBe('stale');
    expect((await upsert(PT, RUTH, fields({ version: 1, last: 'Older' }))).outcome).toBe('stale');
    expect((await employee(slm, ruth)).l).toBe('Mwangi');
  });

  it('a country Ministry withholds (sensitive) is never set, and a new person gets none (not the Kenya default)', async () => {
    const r = await upsert(PT, PETER, fields({ first: 'Peter', middle: null, last: 'Kamau', job_title: 'Farm worker', country: null, country_shared: false, start_date: null }));
    expect(await employee(slm, r.employee_number)).toMatchObject({ c: null, s: null, t: 'Farm worker' });
    expect((await rows<J>(`select country_shared from external_people where tenant_id = $1 and external_id = $2`, [slm, PETER]))[0].country_shared).toBe(false);
    // later withheld for Ruth too: HR's country stays as it was
    await upsert(PT, RUTH, fields({ version: 3, last: 'Mwangi', country: null, country_shared: false }));
    expect((await employee(slm, ruth)).c).toBe('Tanzania');
  });

  it('no HR company yet: P0002 (the platform tries again)', async () => {
    await expect(upsert(PT_NONE, RUTH, fields())).rejects.toMatchObject({ code: 'P0002' });
  });

  it('a person id that is not a uuid is refused', async () => {
    await expect(upsert(PT, 'person-1', fields())).rejects.toThrow(/uuid/);
  });

  it('the browser roles cannot call it', async () => {
    await expect(asUser(db, ADMIN, () => upsert(PT, RUTH, fields({ version: 9 })))).rejects.toThrow(/permission denied/);
  });
});

describe('the backfill hint: an HR administrator decides', () => {
  it('a hint for an existing employee waits; nothing is created or linked', async () => {
    await db.exec(`insert into employees ("Employee Number", "First Name", "Last Name", tenant_id) values ('SLM-7', 'Grace', 'Old', '${slm}')`);
    const r = await upsert(PT, HINTED, fields({ first: 'Grace', last: 'New', existing_employee_number: 'SLM-7' }));
    expect(r).toEqual({ employee_number: 'SLM-7', outcome: 'awaiting_link' });
    expect(await rows(`select 1 from external_people where tenant_id = $1 and external_id = $2`, [slm, HINTED])).toEqual([]);
    expect((await employee(slm, 'SLM-7')).l).toBe('Old');
  });

  it("another company's administrator sees nothing and can't decide", async () => {
    expect(await asUser(db, OTHER_ADMIN, () => rows(`select * from external_link_requests`))).toEqual([]);
    await expect(asUser(db, OTHER_ADMIN, () => rows(`select ministry_link_decide($1, true)`, [HINTED]))).rejects.toThrow(/waiting/);
  });

  it('confirmed: linked to that employee, who takes Ministry\'s name; Ministry is told', async () => {
    expect(await asUser(db, ADMIN, () => rows(`select * from external_link_requests`))).toHaveLength(1);
    const r = await asUser(db, ADMIN, async () => (await rows<J>(`select ministry_link_decide($1, true) d`, [HINTED]))[0].d);
    expect(r).toEqual({ outcome: 'linked', employee_number: 'SLM-7' });
    expect((await employee(slm, 'SLM-7')).l).toBe('New');
    expect((await linked(slm)).map((e: J) => e.data.employee_number)).toContain('SLM-7');
  });

  it('a hint for an employee already linked to someone from Ministry: a new draft, no waiting', async () => {
    await upsert(PT, REFUSED, fields({ first: 'Sam', last: 'Hint', existing_employee_number: 'SLM-7' }));
    expect(await rows(`select 1 from external_link_requests where external_id = $1`, [REFUSED])).toEqual([]);
    expect((await rows<J>(`select 1 from external_people where tenant_id = $1 and external_id = $2`, [slm, REFUSED]))).toHaveLength(1);
  });

  it('refused: a new draft employee instead of the suggested one', async () => {
    const who = 'b2c3d4e5-0000-4000-8000-000000000005';
    await db.exec(`insert into employees ("Employee Number", "First Name", "Last Name", tenant_id) values ('SLM-8', 'Tom', 'Old', '${slm}')`);
    expect((await upsert(PT, who, fields({ first: 'Tim', last: 'Other', existing_employee_number: 'SLM-8' }))).outcome).toBe('awaiting_link');
    const r = await asUser(db, ADMIN, async () => (await rows<J>(`select ministry_link_decide($1, false) d`, [who]))[0].d);
    expect(r.outcome).toBe('created');
    expect(r.employee_number).not.toBe('SLM-8');
    expect((await employee(slm, 'SLM-8')).l).toBe('Old');
  });
});

describe("Ministry's fields stay Ministry's", () => {
  it('a signed-in user cannot change the name, job title or shared country; other fields are fine', async () => {
    // an earlier test withheld Ruth's country (version 3); Ministry shares it again
    expect((await upsert(PT, RUTH, fields({ version: 4, last: 'Mwangi' }))).outcome).toBe('updated');
    const n = (await rows<J>(`select employee_number from external_people where tenant_id = $1 and external_id = $2`, [slm, RUTH]))[0].employee_number;
    await expect(asUser(db, ADMIN, () => db.query(`update employees set "Last Name" = 'X' where tenant_id = $1 and "Employee Number" = $2`, [slm, n])))
      .rejects.toThrow(/changed in Ministry/);
    await expect(asUser(db, ADMIN, () => db.query(`update employees set "Country" = 'Kenya' where tenant_id = $1 and "Employee Number" = $2`, [slm, n])))
      .rejects.toThrow(/changed in Ministry/);
    await asUser(db, ADMIN, () => db.query(`update employees set "Work Email" = 'ruth@slm.org' where tenant_id = $1 and "Employee Number" = $2`, [slm, n]));
  });

  it('a withheld country can be entered by HR', async () => {
    const n = (await rows<J>(`select employee_number from external_people where tenant_id = $1 and external_id = $2`, [slm, PETER]))[0].employee_number;
    await asUser(db, ADMIN, () => db.query(`update employees set "Country" = 'Kenya' where tenant_id = $1 and "Employee Number" = $2`, [slm, n]));
    expect((await employee(slm, n)).c).toBe('Kenya');
  });
});
