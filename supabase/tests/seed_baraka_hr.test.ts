// @vitest-environment node
//
// scripts/seed-baraka-hr.mjs against a fresh HR database: the Baraka company set up the way the Figbloom platform does
// it (platform_enable_hr), with its admin signed in, then snapshot -> plan -> SQL -> applied -> daily jobs -> reset.
import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { asUser, bootDb } from './db';
// @ts-expect-error -- a plain .mjs script without types
import * as seed from '../../scripts/seed-baraka-hr.mjs';

const T = seed.HR_TENANT as string;
const P = seed.PLATFORM_TENANT as string;
const OTHER = '00000000-0000-0000-0000-0000000000b2';
const ADMIN = '00000000-0000-0000-0000-00000000ad01';
const STAFF_LOGIN = '00000000-0000-0000-0000-00000000ad02';

let db: PGlite;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
const rows = async <R = Row>(sql: string) => (await db.query<R>(sql)).rows;
const one = async <R = Row>(sql: string) => (await rows<R>(sql))[0];
const count = async (sql: string) => Number((await one<{ n: number }>(`select count(*)::int as n from (${sql}) q`)).n);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let engine: any;

const snapshot = async () => {
  const r = (await db.exec(seed.SNAPSHOT_SQL)).find((x) => x.rows.length && x.fields.length === 1);
  return JSON.parse(Object.values(r!.rows[0])[0] as string);
};
const build = async (trial = false) => {
  const plan = seed.buildPlan(await snapshot());
  const payroll = seed.computePayslips(plan, engine);
  return { plan, payroll, sql: seed.buildSql(plan, payroll, { trial }) as string };
};
const fails = async (sql: string) => {
  try {
    await db.exec(sql);
    return '';
  } catch (e) {
    await db.exec('rollback').catch(() => undefined);
    return (e as Error).message;
  }
};
/** How many rows of every table belong to the company (the audit log and HR's own number counters aside). */
const footprint = async () => {
  const tables = await rows<{ t: string }>(`select c.table_name t from information_schema.columns c
    join information_schema.tables b using (table_schema, table_name) where c.table_schema = 'public' and c.column_name = 'tenant_id'
    and b.table_type = 'BASE TABLE' and c.table_name not in ('audit_log', 'employee_number_counters', 'payroll_number_counters') order by 1`);
  const out: Record<string, number> = {};
  for (const { t } of tables) {
    const n = await count(`select 1 from public."${t}" where tenant_id = '${T}'`);
    if (n) out[t] = n;
  }
  return out;
};
let before: Record<string, number>;
let sql: string;

beforeAll(async () => {
  db = await bootDb();
  engine = await seed.loadPayrollEngine();
  await db.exec(`
    insert into platform_settings (id, asset_events_enabled) values (true, true) on conflict (id) do update set asset_events_enabled = true;
    insert into tenants (id, name, slug, plan, status) values ('${OTHER}', 'Other Company', 'other-co', 'trial', 'active');
    -- what platform_enable_hr() makes, under the company's real id
    insert into tenants (id, name, slug, plan, status, platform_tenant_id, platform_source)
    values ('${T}', '${seed.COMPANY}', 'baraka-demo', 'trial', 'active', '${P}', 'console');
    insert into role_permissions (tenant_id, role_name, permissions)
    select '${T}', role_name, permissions from role_permissions where tenant_id = '00000000-0000-0000-0000-000000000001' on conflict do nothing;
    select seed_default_leave_types('${T}'); select platform_leave_chain('${T}');
  `);
  await db.exec(`
    insert into auth.users (id, email) values ('${ADMIN}', 'mikesuperadmin@figbloom.org'), ('${STAFF_LOGIN}', 'staff.login@example.invalid');
    insert into user_profiles (user_id, email, role, tenant_id, full_name) values ('${ADMIN}', 'mikesuperadmin@figbloom.org', 'ADMIN', '${T}', 'Admin');
    insert into memberships (user_id, tenant_id, role, account_status) values ('${ADMIN}', '${T}', 'ADMIN', 'ACTIVE') on conflict do nothing;
  `);
  await db.query(`select ensure_default_branch('${T}')`);
  before = await footprint();
}, 240000);

describe('seed-baraka-hr', () => {
  it('refuses the wrong company, name, platform link and a company with payroll', async () => {
    const snap = await snapshot();
    expect(() => seed.buildPlan({ ...snap, tenant_id: OTHER })).toThrow(/only works on/);
    expect(() => seed.buildPlan({ ...snap, tenant: { ...snap.tenant, name: 'Baraka Group' } })).toThrow(/refusing/);
    expect(() => seed.buildPlan({ ...snap, tenant: { ...snap.tenant, platform_tenant_id: OTHER } })).toThrow(/platform tenant/);
    expect(() => seed.buildPlan({ ...snap, runs: [{ period: '2026-01', status: 'paid' }] })).toThrow(/already has payroll/);
    ({ sql } = await build());
    await db.exec(`update tenants set name = 'Baraka Group' where id = '${T}'`);
    expect(await fails(sql)).toMatch(/is called/);
    expect(await fails(seed.buildResetSql())).toMatch(/is called/);
    await db.exec(`update tenants set name = '${seed.COMPANY}' where id = '${T}'`);
    expect(await fails(seed.buildResetSql())).toMatch(/nothing seeded/);
    expect(await footprint()).toEqual(before);
  });

  it('a trial changes nothing', async () => {
    const { plan, payroll, sql: trial } = await build(true);
    console.log(seed.formatReport(plan, payroll));
    await db.exec(trial);
    expect(await footprint()).toEqual(before);
  });

  it('creates the staff and the history, telling nobody', async () => {
    const other = await count(`select 1 from hr_notifications where tenant_id = '${OTHER}'`);
    await db.exec(sql);
    const after = await footprint();
    console.log('rows made:', Object.fromEntries(Object.entries(after).filter(([k, n]) => n !== before[k]).map(([k, n]) => [k, n - (before[k] ?? 0)])));
    expect(await count(`select 1 from employees where tenant_id = '${T}' and onboarding_status = 'approved' and "Work Email" is null
      and "Date of Birth" is null and coalesce("Mobile Number", "Work Mobile", "Personal Mobile") is null and "Tax PIN" like 'A99%'
      and "ID Number" like '99%' and "Account Number" like '99%' and "Personal Email" like '%@baraka-demo.invalid'`)).toBe(36);
    expect(await count(`select 1 from employees where tenant_id = '${T}' and reports_to_id is null`)).toBe(1);
    expect((await rows(`select status, count(*)::int n from payroll_runs where tenant_id = '${T}' group by 1 order by 1`))).toEqual([{ status: 'draft', n: 1 }, { status: 'paid', n: 11 }]);
    expect(await count(`select 1 from approval_requests where tenant_id = '${T}' and status = 'pending'`)).toBe(8);
    expect(await count(`select 1 from leave_balances where tenant_id = '${T}' and remaining_days < 0`)).toBe(0);
    for (const t of ['hr_notifications', 'platform_event_outbox', 'invite_queue', 'invitations', 'payroll_payments', 'payment_requests', 'payslip_emails',
      'notification_email_deliveries', 'external_people', 'sms_logs']) expect([t, after[t]]).toEqual([t, before[t]]);
    expect(await count(`select 1 from hr_notifications where tenant_id = '${OTHER}'`)).toBe(other);
    expect(await one(`select role, account_status from memberships where user_id = '${ADMIN}'`)).toEqual({ role: 'ADMIN', account_status: 'ACTIVE' });
  });

  it('saved the payslips the payroll page would work out from the saved employees', async () => {
    const employees = await rows(`select * from employees where tenant_id = '${T}'`);
    for (const e of employees) for (const k of ['Basic Salary', 'house_allowance', 'travel_allowance', 'other_cash_allowances']) e[k] = e[k] == null ? null : Number(e[k]);
    expect(await one(`select payroll_country_rates_stale(id, 'Kenya') s from payroll_runs where tenant_id = '${T}' and pay_period = '2026-12'`)).toEqual({ s: false });
    for (const period of ['2026-01', '2026-07', '2026-12']) {
      const { r: rates } = await one<{ r: Row }>(`select statutory_rates_for('${T}', pay_period_last_day('${period}'), 'Kenya') r`);
      const { records } = engine.calculateRun(employees.filter((e) => e['Start Date'] <= `${period}-31`), [], () => seed.payrollContext(period, seed.withoutPerDiem(rates)));
      const saved = await rows(`select * from salary_history where tenant_id = '${T}' and pay_period = '${period}'`);
      expect(saved).toHaveLength(records.length);
      for (const r of records) {
        const s = saved.find((x) => x.employee_id === r.employee_id)!;
        for (const k of ['gross_pay', 'paye_tax', 'nhif_deduction', 'nssf_deduction', 'housing_levy', 'total_deductions', 'net_pay']) {
          expect([r.employee_id, period, k, Number(s[k])]).toEqual([r.employee_id, period, k, Number(r[k])]);
        }
      }
    }
  });

  it('attendance is present or late on every counted day', async () => {
    const days = await rows(`select status, count(*)::int n from attendance_days_for('${T}', '2026-11-23', '2026-12-28') group by 1 order by 1`);
    console.log('attendance:', days);
    expect(days.find((d) => d.status === 'absent')).toBeUndefined();
  });

  it('refuses a second run', async () => {
    expect(await fails(sql)).toMatch(/already seeded/);
    const snap = await snapshot();
    expect(() => seed.buildPlan(snap)).toThrow(/Already seeded/);
  });

  it('the daily jobs afterwards email neither the staff nor the admin', async () => {
    const jobs = ['run_onboarding_followup_reminders()', 'create_company_digests()', 'notify_possible_absences_all()', 'run_leave_year_end_reminders()',
      'notify_overdue_leave_documents_all()', 'sync_employee_contributions_all()', 'kpi_refresh_measures()', 'apply_due_job_group_rates()', 'run_leave_daily()',
      'run_task_templates(current_date)', 'expire_job_offers()', 'end_due_exit_access()'];
    for (const day of ['2026-12-30', '2027-01-04', '2027-01-15', '2027-02-10', '2027-06-01', '2027-11-30']) {
      jobs.push(`possible_absences_notify('${T}', date '${day}')`, `onboarding_followup_reminders_for('${T}', date '${day}')`);
      expect([day, await count(`select 1 from leave_documents_overdue_for('${T}', date '${day}')`)]).toEqual([day, 0]);
    }
    const failed: string[] = [];
    for (const job of jobs) await db.query(`select public.${job}`).catch((e: Error) => failed.push(`${job}: ${e.message}`));
    expect(failed).toEqual([]);
    console.log('notifications the jobs made:', await rows(`select notification_type, count(*)::int n from hr_notifications where tenant_id = '${T}' group by 1`));
    const emails = await rows(`select * from claim_notification_emails(interval '0 seconds', 1000)`);
    expect(emails.filter((x) => x.to_email)).toEqual([]);
    expect(await rows(`select * from claim_hr_alert_emails(interval '0 seconds', 1000)`)).toEqual([]);
    expect(await count(`select 1 from platform_event_outbox where tenant_id = '${T}'`)).toBe(before.platform_event_outbox ?? 0);
  });

  it('Grace becomes a login by her work email alone', async () => {
    const grace = await one(`select "Employee Number" n from employees where tenant_id = '${T}' and "First Name" = 'Grace'`);
    await db.exec(`insert into user_profiles (user_id, email, role, tenant_id, full_name) values ('${STAFF_LOGIN}', 'staff.login@example.invalid', 'STAFF', '${T}', 'Grace Wanjiru');
      insert into memberships (user_id, tenant_id, role, account_status) values ('${STAFF_LOGIN}', '${T}', 'STAFF', 'ACTIVE') on conflict do nothing;`);
    const mine = () => asUser(db, STAFF_LOGIN, async () => (await one<{ n: string | null }>('select current_employee_number() n')).n);
    expect(await mine()).toBeNull();
    await db.exec(`update employees set "Work Email" = 'staff.login@example.invalid' where tenant_id = '${T}' and "First Name" = 'Grace'`);
    expect(await mine()).toBe(grace.n);
    await db.exec(`update employees set "Work Email" = null where tenant_id = '${T}' and "First Name" = 'Grace';
      delete from memberships where user_id = '${STAFF_LOGIN}'; delete from user_profiles where user_id = '${STAFF_LOGIN}';`);
  });

  it('a reset removes everything it made', async () => {
    await db.exec(seed.buildResetSql({ trial: true }));
    expect(await count(`select 1 from employees where tenant_id = '${T}'`)).toBe(36);
    await db.exec(seed.buildResetSql());
    const left = await footprint();
    console.log('left after the reset:', Object.fromEntries(Object.entries(left).filter(([k, n]) => n !== before[k])));
    expect(left.employees).toBeUndefined();
    expect(left.payroll_runs).toBeUndefined();
    expect(left.platform_event_outbox).toBe(before.platform_event_outbox);
    // and it can be seeded again
    await db.exec((await build(true)).sql);
  });
});
