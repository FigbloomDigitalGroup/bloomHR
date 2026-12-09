// @vitest-environment node
//
// People who have left drop out of current-staff lists and stop earning leave; each company sets its own sick leave,
// and Figbloom Digital Group is moved to 30 days a year accrued monthly (migration 20261209100000).
import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { asUser, bootDb } from './db';

const FIG = '00000000-0000-0000-0000-0000000f1600';
const OTHER = '00000000-0000-0000-0000-0000000f1601';
const USER = '00000000-0000-0000-0000-0000000f1602';
const MIGRATION = '20261209100000_current_staff_and_sick_leave.sql';

let db: PGlite;
const one = async <T = Record<string, unknown>>(sql: string) => (await db.query<T>(sql)).rows[0];

beforeAll(async () => {
  db = await bootDb({
    file: MIGRATION,
    seed: async (d) => {
      await d.exec(`
        insert into tenants (id, name, slug, plan) values ('${FIG}', 'Figbloom Digital Group', 'fdg-test', 'trial'),
                                                          ('${OTHER}', 'Other Co', 'other-test', 'trial');
        select seed_default_leave_types('${FIG}');
        select seed_default_leave_types('${OTHER}');
        insert into employees ("Employee Number", "First Name", "Last Name", "Start Date", "Status", "Termination Date", tenant_id) values
          ('F1', 'Faith', 'Here', '2020-01-01', 'Active', null, '${FIG}'),
          ('F2', 'Fred', 'Gone', '2020-01-01', 'Active', '2026-03-15', '${FIG}'),
          ('F3', 'Fiona', 'Resigned', '2020-01-01', 'Resigned', null, '${FIG}'),
          ('F4', 'Felix', 'Leaving', '2020-01-01', 'Active', '2999-01-31', '${FIG}');
        -- this leave year's sick leave as granted up front before the change
        insert into leave_balances (tenant_id, employee_number, leave_type_id, year, month, accrued_days, used_days)
        select '${FIG}', 'F1', id, leave_year_of('${FIG}', current_date), 0, 14, 2 from leave_types where tenant_id = '${FIG}' and name = 'Sick Leave';
      `);
    },
  });
  await db.exec(`
    insert into auth.users (id, email) values ('${USER}', 'u@fdg.test');
    insert into user_profiles (user_id, email, role, tenant_id) values ('${USER}', 'u@fdg.test', 'STAFF', '${FIG}');
  `);
}, 120000);

const sickPolicy = (tenant: string) =>
  one<{ days_allotted: string; accrual_method: string; balance_rule: string }>(
    `select p.days_allotted, p.accrual_method, p.balance_rule from current_leave_policies p
     join leave_types t on t.id = p.leave_type_id where t.tenant_id = '${tenant}' and t.name = 'Sick Leave'`);

describe('who still works here', () => {
  it('has left when the status says so or the termination date is today or past', async () => {
    const is = async (status: string | null, ended: string | null) =>
      (await one<{ v: boolean }>(`select employee_is_current(${status ? `'${status}'` : 'null'}, ${ended ? `'${ended}'` : 'null'}) v`)).v;
    expect(await is('Active', null)).toBe(true);
    expect(await is('Active', '2999-01-01')).toBe(true);
    expect(await is(null, 'not a date')).toBe(true);
    expect(await is('Active', '2020-01-01')).toBe(false);
    expect(await is('Active', (await one<{ d: string }>('select current_date::text d')).d)).toBe(false);
    expect(await is('Terminated', null)).toBe(false);
    expect(await is('Dismissed', null)).toBe(false);
  });

  it('the staff portal directory leaves them out; the pickers learn who has left (numbers only)', async () => {
    await asUser(db, USER, async () => {
      const people = (await db.query<{ employee_number: string }>('select employee_number from company_directory()')).rows.map((r) => r.employee_number);
      expect(people.sort()).toEqual(['F1', 'F4']);
      const gone = (await db.query<{ n: string }>('select former_employee_numbers() n')).rows;
      expect(gone.map((r) => r.n).sort()).toEqual(['F2', 'F3']);
    });
  });

  it('leave stops building up the month they leave', async () => {
    // left 15 March 2026: January to March of a calendar leave year
    expect(Number((await one<{ v: string }>(`select leave_year_allowance('${FIG}', 'F2', 24, 2026, 12) v`)).v)).toBe(6);
    expect(Number((await one<{ v: string }>(`select leave_year_allowance('${FIG}', 'F2', 24, 2027, 12) v`)).v)).toBe(0);
    expect(Number((await one<{ v: string }>(`select leave_year_allowance('${FIG}', 'F1', 24, 2026, 12) v`)).v)).toBe(24);
    expect(Number((await one<{ v: string }>(`select leave_year_allowance('${FIG}', 'F4', 24, 2026, 12) v`)).v)).toBe(24);
  });
});

describe('sick leave per company', () => {
  it('moves Figbloom Digital Group to 30 days a year, accrued monthly, all on full pay, usable from the start of the year', async () => {
    expect(await sickPolicy(FIG)).toMatchObject({ accrual_method: 'monthly_cumulative', balance_rule: 'full_year' });
    expect(Number((await one<{ h: string }>(`select p.half_pay_days h from current_leave_policies p join leave_types t on t.id = p.leave_type_id
      where t.tenant_id = '${FIG}' and t.name = 'Sick Leave'`)).h)).toBe(0);
    // full year: the whole 30 can be taken now, whatever has accrued so far
    const free = await one<{ v: string }>(`select leave_available('${FIG}', 'F1', t.id, leave_year_of('${FIG}', current_date), 0) v
      from leave_types t where t.tenant_id = '${FIG}' and t.name = 'Sick Leave'`);
    expect(Number(free.v)).toBe(28);
    expect(Number((await sickPolicy(FIG)).days_allotted)).toBe(30);
  });

  it('re-works this leave year balance to 2.5 days for each month so far (never below what was granted), once', async () => {
    const b = await one<{ accrued_days: string; used_days: string; earned: string }>(
      `select b.accrued_days, b.used_days, greatest(round(30 * leave_months_earned('${FIG}', b.year) / 12.0, 2), 14) earned
       from leave_balances b join leave_types t on t.id = b.leave_type_id
       where b.employee_number = 'F1' and t.name = 'Sick Leave'`);
    expect(Number(b.accrued_days)).toBe(Number(b.earned));
    expect(Number(b.used_days)).toBe(2);
    expect((await db.query(`select 1 from leave_balance_adjustments where tenant_id = '${FIG}' and change_type = 'allowance_change'`)).rows.length).toBeLessThanOrEqual(1);
    if (Number(b.earned) === 14) return; // the days granted already cover it: nothing to record
    const adj = await one<{ reason: string }>(`select reason from leave_balance_adjustments where tenant_id = '${FIG}' and change_type = 'allowance_change'`);
    expect(adj.reason).toBe('Sick leave set to 30 days a year, accrued monthly');
  });

  it('gives Figbloom 15 unpaid sick days, taken only once the paid ones are used up', async () => {
    const t = await one<{ paid: boolean; days: string; method: string; after: string }>(
      `select t.paid, p.days_allotted days, p.accrual_method method, a.name after from leave_types t
       join current_leave_policies p on p.leave_type_id = t.id join leave_types a on a.id = t.use_after_type_id
       where t.tenant_id = '${FIG}' and t.name = 'Unpaid Sick Leave'`);
    expect(t).toMatchObject({ paid: false, method: 'annual', after: 'Sick Leave' });
    expect(Number(t.days)).toBe(15);
    const apply = (emp: string) => db.query(`insert into leave_application ("Employee Number", name, "Leave Type", "Start Date", "End Date", status, tenant_id)
      values ('${emp}', '${emp}', 'Unpaid Sick Leave', current_date::text, current_date::text, 'pending', '${FIG}')`);
    await expect(apply('F1')).rejects.toThrow(/Unpaid Sick Leave can be taken only once Sick Leave is used up: 28 days of it left/);
    // once the paid days are gone it goes through
    await db.exec(`update leave_balances set used_days = 30 from leave_types t
      where t.id = leave_balances.leave_type_id and t.tenant_id = '${FIG}' and t.name = 'Sick Leave' and employee_number = 'F1'`);
    await expect(apply('F1')).resolves.toBeTruthy();
  });

  it('other companies have no unpaid sick days unless they add them', async () => {
    expect((await db.query(`select 1 from leave_types where tenant_id = '${OTHER}' and name = 'Unpaid Sick Leave'`)).rows).toHaveLength(0);
    await db.exec(`select set_company_unpaid_sick_leave('${OTHER}', 5)`);
    expect((await db.query(`select 1 from leave_types where tenant_id = '${OTHER}' and name = 'Unpaid Sick Leave' and not paid`)).rows).toHaveLength(1);
  });

  it('leaves other companies on the 14 days granted up front', async () => {
    expect(await sickPolicy(OTHER)).toMatchObject({ accrual_method: 'annual', balance_rule: 'full_year' });
    expect(Number((await sickPolicy(OTHER)).days_allotted)).toBe(14);
  });

  it('can be set back to granted up front, and refuses anything else', async () => {
    await db.exec(`select set_company_sick_leave('${OTHER}', 21, 'annual')`);
    expect(Number((await sickPolicy(OTHER)).days_allotted)).toBe(21);
    await expect(db.query(`select set_company_sick_leave('${OTHER}', 21, 'weekly')`)).rejects.toThrow(/granted up front/);
    await expect(db.query(`select set_company_sick_leave('${OTHER}', 0, 'annual')`)).rejects.toThrow(/between 1 and 366/);
  });

  it('is not open to signed-in users directly', async () => {
    await asUser(db, USER, async () => {
      await expect(db.query(`select set_company_sick_leave('${FIG}', 5, 'annual')`)).rejects.toThrow(/permission denied/);
    });
  });
});
