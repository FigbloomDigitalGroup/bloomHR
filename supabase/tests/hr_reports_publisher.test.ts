// @vitest-environment node
//
// HR's figures for the ERP portal's Reports page (migration 20261217100000_hr_reports_publisher.sql):
// hr_report_month() counts the employees on a day (not contractors or casuals, not before they start, not from the day
// they leave), and the payroll cost of a month's approved payslips only (gross pay plus the employer's costs per
// country, in the company's currency, other currencies left out and counted), per company. Only the server may call
// it, and only the server may read or write what was sent (hr_report_observations).
import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { asUser, bootLiveDb } from './db';

const A = '00000000-0000-0000-0000-000000000001';
const B = '00000000-0000-0000-0000-00000000b002';
const USER = '00000000-0000-0000-0000-00000000b0a1';
const RUN = '00000000-0000-0000-0000-0000000a0001';
const RUN_DRAFT = '00000000-0000-0000-0000-0000000a0002';
const RUN_B = '00000000-0000-0000-0000-0000000a0003';

let db: PGlite;
type Figures = { headcount: number; currency: string; paid_people: number; payroll_cost: string; payslips: number; other_currency_people: number };
const month = async (tenant: string, m: string, asAt: string) =>
  (await db.query<Figures>(`select * from hr_report_month('${tenant}', '${m}', '${asAt}')`)).rows[0];

beforeAll(async () => {
  db = await bootLiveDb();
  // the rows are put in as they are (the payroll triggers would work the figures out themselves)
  await db.exec(`
    insert into tenants (id, name, slug) values ('${B}', 'Other Co', 'other-co');
    insert into auth.users (id, email) values ('${USER}', 'u@a.co');
    insert into user_profiles (user_id, email, role, tenant_id) values ('${USER}', 'u@a.co', 'ADMIN', '${A}');
    set session_replication_role = replica;
    insert into employees ("Payroll Number", "Employee Number", "First Name", "Start Date", "Termination Date", "Status", worker_kind, created_at, tenant_id) values
      ('E1', 'E1', 'a', '2026-01-10', null, 'Active', 'employee', '2026-01-01', '${A}'),
      ('E2', 'E2', 'b', '2026-11-15', null, 'Active', 'employee', '2026-01-01', '${A}'),       -- starts mid November
      ('E3', 'E3', 'c', '2025-05-01', '2026-11-20', 'Active', 'employee', '2026-01-01', '${A}'), -- leaves on 20 November
      ('E4', 'E4', 'd', '2025-05-01', null, 'Terminated', 'employee', '2026-01-01', '${A}'),    -- left, day not known
      ('E5', 'E5', 'e', null, null, 'Active', 'employee', '2026-10-05', '${A}'),                -- no start date: added 5 October
      ('E6', 'E6', 'f', '2024-01-01', null, 'Active', 'employee', '2026-01-01', '${A}'),
      ('E7', 'E7', 'g', '2024-01-01', null, 'Active', 'employee', '2026-01-01', '${A}'),
      ('E8', 'E8', 'h', 'not a date', '', 'Probation', 'employee', '2026-01-01', '${A}'),        -- unreadable start: added in January
      ('X1', 'X1', 'x', '2024-01-01', null, 'Active', 'employee', '2026-01-01', '${B}');
    update employees set worker_kind = 'contractor', wht_category = 'contractual' where "Employee Number" = 'E6';
    update employees set worker_kind = 'casual', daily_rate = 500 where "Employee Number" = 'E7';
    insert into payroll_runs (id, tenant_id, pay_period, status) values
      ('${RUN}', '${A}', '2026-11', 'approved'), ('${RUN_DRAFT}', '${A}', '2026-10', 'draft'), ('${RUN_B}', '${B}', '2026-11', 'paid');
    insert into payroll_run_countries (tenant_id, run_id, country, currency, status) values
      ('${A}', '${RUN}', 'Kenya', 'KES', 'approved'), ('${A}', '${RUN}', 'Tanzania', 'TZS', 'approved'),
      ('${A}', '${RUN}', 'Uganda', 'UGX', 'draft'), ('${A}', '${RUN_DRAFT}', 'Kenya', 'KES', 'draft'),
      ('${B}', '${RUN_B}', 'Kenya', 'KES', 'paid');
    -- Kenya, approved: gross 100000 + NSSF 4320 (employer matches at 6%/6%) + housing levy 1500 (1.5%/1.5%) + NITA 50
    insert into salary_history (employee_id, pay_period, run_id, country, currency, gross_pay, nssf_deduction, housing_levy, nita_levy, tenant_id) values
      ('E1', '2026-11', '${RUN}', 'Kenya', 'KES', 100000, 4320, 1500, 50, '${A}'),
      ('E3', '2026-11', '${RUN}', 'Kenya', 'KES', 50000, 3000, 750, 50, '${A}'),
      ('E5', '2026-11', '${RUN}', 'Kenya', 'KES', 0, 0, 0, 0, '${A}'),
      -- a contractor on the run: gross only
      ('E6', '2026-11', '${RUN}', 'Kenya', 'KES', 20000, 0, 0, 0, '${A}'),
      -- Tanzania, approved, in TZS: not the company's currency, left out
      ('T1', '2026-11', '${RUN}', 'Tanzania', 'TZS', 900000, 0, 0, 0, '${A}'),
      -- Uganda, still a draft: not counted at all
      ('U1', '2026-11', '${RUN}', 'Uganda', 'UGX', 800000, 0, 0, 0, '${A}'),
      -- October is a draft run
      ('E1', '2026-10', '${RUN_DRAFT}', 'Kenya', 'KES', 100000, 4320, 1500, 50, '${A}'),
      ('X1', '2026-11', '${RUN_B}', 'Kenya', 'KES', 70000, 4200, 1050, 50, '${B}');
    -- a Kenyan paid in USD at 130: counts in KES
    insert into salary_history (employee_id, pay_period, run_id, country, currency, gross_pay, nssf_deduction, housing_levy, nita_levy, fx_rate, local_currency, local_amounts, tenant_id)
    values ('E8', '2026-11', '${RUN}', 'Kenya', 'USD', 1000, 60, 15, 0.38, 130, 'KES', '{}', '${A}');
    update salary_history set employer_nssf = 90000, sdl_levy = 31500, wcf_levy = 4500 where employee_id = 'T1';
    set session_replication_role = origin;
  `);
}, 120000);

describe('headcount', () => {
  it('counts employees who had started and not left on the day', async () => {
    // 31 October: E1, E3, E5, E8 (E2 not started, E4 left on an unknown day, E6/E7 aren't employees)
    expect((await month(A, '2026-10-01', '2026-10-31')).headcount).toBe(4);
    // 30 November: E1, E2, E5, E8 (E3 left on the 20th)
    expect((await month(A, '2026-11-01', '2026-11-30')).headcount).toBe(4);
    // 19 November: E3 still there (and E2 since the 15th)
    expect((await month(A, '2026-11-01', '2026-11-19')).headcount).toBe(5);
    // 20 November: on the day they leave they are gone
    expect((await month(A, '2026-11-01', '2026-11-20')).headcount).toBe(4);
  });

  it('starts the day of the start date, and uses the day they were added without one', async () => {
    expect((await month(A, '2026-11-01', '2026-11-14')).headcount).toBe(4); // E1, E3, E5, E8
    expect((await month(A, '2026-11-01', '2026-11-15')).headcount).toBe(5); // + E2
    expect((await month(A, '2026-10-01', '2026-10-04')).headcount).toBe(3); // E5 added on the 5th
    expect((await month(A, '2025-12-01', '2025-12-31')).headcount).toBe(1); // E3 only (E8 and E1 came in 2026)
  });

  it("is per company", async () => {
    expect((await month(B, '2026-11-01', '2026-11-30')).headcount).toBe(1);
  });
});

describe('payroll cost', () => {
  it('adds gross pay and the employer costs of approved payslips, in the company currency', async () => {
    const f = await month(A, '2026-11-01', '2026-11-30');
    const kenya = 100000 + 4320 + 1500 + 50 + (50000 + 3000 + 750 + 50) + 0 + 20000;
    const usd = (1000 + 60 + 15 + 0.38) * 130;
    expect(Number(f.payroll_cost)).toBeCloseTo(kenya + usd, 2);
    expect(f.currency).toBe('KES');
    // E1, E3, E8 and the contractor E6; E5 had no pay
    expect(f.paid_people).toBe(4);
    expect(f.payslips).toBe(5);
    // the Tanzanian payslip is in TZS: left out and counted; the Ugandan one is a draft: not counted anywhere
    expect(f.other_currency_people).toBe(1);
  });

  it('never counts a draft run', async () => {
    const f = await month(A, '2026-10-01', '2026-10-31');
    expect(Number(f.payroll_cost)).toBe(0);
    expect(f.paid_people).toBe(0);
    expect(f.payslips).toBe(0);
  });

  it("works out Kenya's employer share at the company's own rates", async () => {
    await db.exec(`set session_replication_role = replica;
      insert into statutory_rates (tenant_id, code, value, effective_from, country) values ('${B}', 'nssf_employer_rate', 0.12, '2026-01-01', 'Kenya');
      set session_replication_role = origin;`);
    const f = await month(B, '2026-11-01', '2026-11-30');
    // employee NSSF 4200 at 6%, employer at 12%: 8400
    expect(Number(f.payroll_cost)).toBe(70000 + 8400 + 1050 + 50);
    expect(f.paid_people).toBe(1);
  });

  it("uses the company's currency, and counts pay in another one as left out", async () => {
    await db.exec(`insert into company_profile (tenant_id, company_name, base_currency) values ('${B}', 'Other Co', 'TZS')
                   on conflict (tenant_id) do update set base_currency = 'TZS'`);
    const f = await month(B, '2026-11-01', '2026-11-30');
    expect(f.currency).toBe('TZS');
    expect(Number(f.payroll_cost)).toBe(0);
    expect(f.paid_people).toBe(0);
    expect(f.other_currency_people).toBe(1);
  });
});

describe('who may use it', () => {
  it('only the server', async () => {
    await expect(asUser(db, USER, () => db.query(`select * from hr_report_month('${A}', '2026-11-01', '2026-11-30')`))).rejects.toThrow(/permission denied/);
    await expect(asUser(db, USER, () => db.query(`select * from hr_report_observations`))).rejects.toThrow(/permission denied/);
  });

  it('keeps one revision n per series, except refused ones', async () => {
    const key = 'a'.repeat(64);
    const ins = (id: string, status = 'sent') =>
      db.exec(`insert into hr_report_observations (observation_id, tenant_id, platform_tenant_id, series_key, metric_key, period_from, revision, fingerprint, document, status)
               values ('${id}', '${A}', '${B}', '${key}', 'hr.people.headcount', '2026-11-01', 1, '[]', '{}', '${status}')`);
    await ins('00000000-0000-4000-8000-000000000001', 'refused');
    await ins('00000000-0000-4000-8000-000000000002');
    await expect(ins('00000000-0000-4000-8000-000000000003')).rejects.toThrow(/duplicate key/);
  });
});
