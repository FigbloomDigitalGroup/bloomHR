// @vitest-environment node
//
// Repeat loans and top-ups (20261218100000): a staff member whose loan was paid out applies again; a top-up opens once
// the company's share of the current loan is repaid and clears its balance first; one approver decides; the same
// guarantor confirms in one tap; approving closes the earlier loan, and cancelling before payout reopens it.
import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { asUser, bootLiveDb } from './db';

const A = '00000000-0000-0000-0000-000000000001';
const HR = '00000000-0000-0000-0000-00000000f001';
const S1 = '00000000-0000-0000-0000-00000000f002';
const S2 = '00000000-0000-0000-0000-00000000f003';
const SIG = 'data:image/png;base64,iVBORw0KGgo=';

let db: PGlite;
const rows = async <T = Record<string, unknown>>(sql: string) => (await db.query<T>(sql)).rows;
const as = (user: string, sql: string) => asUser(db, user, () => db.exec(sql));
const read = <T = Record<string, unknown>>(user: string, sql: string) => asUser(db, user, () => rows<T>(sql));
const loanRow = async (id: string) => (await rows<Record<string, unknown>>(`select * from employee_loans where id = '${id}'`))[0];
const repay = (id: string, period: string, amount: number) =>
  db.exec(`insert into employee_loan_repayments (tenant_id, loan_id, pay_period, amount) values ('${A}', '${id}', '${period}', ${amount});
           select refresh_loan_statuses('${A}');`);
const askTopUp = async (amount: number, of: string) =>
  (await read<{ id: string }>(S1, `insert into employee_loans (employee_number, principal, months, reason, status, repeat_of_loan_id)
     values ('E1', ${amount}, 3, 'school fees again', 'requested', '${of}') returning id`))[0].id;

let first: string;
let topUp: string;

beforeAll(async () => {
  db = await bootLiveDb();
  await db.exec(`
    insert into auth.users (id, email) values ('${HR}', 'hr@a.co'), ('${S1}', 's1@a.co'), ('${S2}', 's2@a.co');
    insert into user_profiles (user_id, email, role, tenant_id) values
      ('${HR}', 'hr@a.co', 'HR', '${A}'), ('${S1}', 's1@a.co', 'STAFF', '${A}'), ('${S2}', 's2@a.co', 'STAFF', '${A}');
    insert into role_permissions (role_name, permissions, tenant_id) values
      ('HR', array['employees', 'loans'], '${A}'), ('STAFF', array['dashboard'], '${A}');
    insert into employees ("Employee Number", "First Name", "Last Name", "Work Email", "Basic Salary", onboarding_status, tenant_id) values
      ('H1', 'Hana', 'Hr', 'hr@a.co', 100000, 'approved', '${A}'),
      ('E1', 'Esther', 'One', 's1@a.co', 60000, 'approved', '${A}'),
      ('E2', 'Eric', 'Two', 's2@a.co', 50000, 'approved', '${A}');
  `);
  await as(HR, `insert into loan_settings (annual_rate, interest_method, min_months, max_months, require_signed_form) values (0, 'reducing_balance', 1, 12, false)`);
  // Esther's first loan: 12,000 over 3 months, approved, guaranteed by Eric and paid out
  first = (await read<{ id: string }>(S1, `insert into employee_loans (employee_number, principal, months, reason, status, residential_address)
    values ('E1', 12000, 3, 'school fees', 'requested', 'Kileleshwa') returning id`))[0].id;
  await as(S1, `select loan_set_guarantor('${first}', 'E2')`);
  await as(S2, `select loan_guarantor_sign('${first}', '${SIG}', 'Colleague', '0711 000 000', 'Lavington')`);
  await as(S1, `select loan_form_set_values('${first}', '{"net_salary": "45000"}')`);
  await as(HR, `select decide_approval(r.id, 'approved', null) from approval_requests r where r.kind = 'loan' and r.record_id = '${first}'`);
  await as(HR, `update employee_loans set status = 'disbursed' where id = '${first}'`);
  await repay(first, '2026-10', 4000);
}, 120000);

describe('a top-up', () => {
  it('opens once the company’s share is repaid (50% by default), saying how much is to go', async () => {
    expect((await loanRow(first)).status).toBe('repaying');
    await expect(askTopUp(20000, first)).rejects.toThrow(/A top-up opens once 50%.*KES 2,000\.00 to go/);
    await as(HR, `update loan_settings set topup_min_repaid_percent = 30`);
    await as(HR, `update loan_settings set topup_min_repaid_percent = 50`);
    await repay(first, '2026-11', 2000);
  });

  it('can’t pay out nothing, and only tops up the employee’s own loan', async () => {
    await expect(askTopUp(6000, first)).rejects.toThrow(/must be more than the KES 6,000\.00 still owed/);
    await expect(
      as(S2, `insert into employee_loans (employee_number, principal, months, reason, status, repeat_of_loan_id) values ('E2', 20000, 3, 'school fees', 'requested', '${first}')`)
    ).rejects.toThrow(/your own earlier loans/);
  });

  it('clears the balance first: the payout is the new amount less what is still owed; the form corrections are copied', async () => {
    // a company chain of two steps: the repeat loan goes to its last one only
    await db.exec(`
      select approval_workflow_create('${A}', 'loan');
      update approval_steps set position = 2 where workflow_id in (select id from approval_workflows where tenant_id = '${A}' and kind = 'loan');
      insert into approval_steps (tenant_id, workflow_id, position, approver_type, approver_role, skip_if_requester)
      select '${A}', w.id, 1, 'role', 'ADMIN', true from approval_workflows w where w.tenant_id = '${A}' and w.kind = 'loan';
    `);
    expect(await rows(`select 1 from approval_steps s join approval_workflows w on w.id = s.workflow_id where w.tenant_id = '${A}' and w.kind = 'loan'`)).toHaveLength(2);
    topUp = await askTopUp(20000, first);
    expect(Number((await loanRow(topUp)).settled_amount)).toBe(6000);
    expect((await rows<{ values: unknown }>(`select "values" from employee_loan_form_values where loan_id = '${topUp}'`))[0].values).toEqual({ net_salary: '45000' });
    const chain = (await rows<{ steps: { approver_type: string; approver_module: string | null }[] }>(`select steps from approval_requests where record_id = '${topUp}'`))[0];
    expect(chain.steps).toHaveLength(1);
    expect(chain.steps[0]).toMatchObject({ approver_type: 'module', approver_module: 'loans' });
    // a second top-up of the same loan
    await expect(askTopUp(30000, first)).rejects.toThrow(/already have a loan request waiting|already has a repeat loan/);
  });

  it('the same guarantor confirms in one tap, with what they gave last time', async () => {
    await as(S1, `select loan_set_guarantor('${topUp}', 'E2')`);
    expect(await read(S2, `select previous_loan_id, relationship from loan_guarantor_again(array['${topUp}'::uuid])`)).toEqual([
      { previous_loan_id: first, relationship: 'Colleague' },
    ]);
    expect(await read(S1, `select * from loan_guarantor_again(array['${topUp}'::uuid])`)).toHaveLength(0);
    await as(S2, `select loan_guarantor_sign_again('${topUp}', '${SIG}')`);
    expect((await rows(`select status, relationship, alternative_phone, residential_address from employee_loan_guarantors where loan_id = '${topUp}'`))[0]).toEqual({
      status: 'signed', relationship: 'Colleague', alternative_phone: '0711 000 000', residential_address: 'Lavington',
    });
  });

  it('one approval settles the earlier loan: closed, payroll stops, and finance pays the rest', async () => {
    await repay(first, '2026-12', 1000);
    await as(HR, `select decide_approval(r.id, 'approved', null) from approval_requests r where r.kind = 'loan' and r.record_id = '${topUp}'`);
    const t = await loanRow(topUp);
    expect(t.status).toBe('approved');
    expect(Number(t.settled_amount)).toBe(5000);
    expect(await loanRow(first)).toMatchObject({ status: 'completed', settled_by_loan_id: topUp });
    expect(Number((await rows<{ amount: string }>(`select amount from payment_requests where source = 'loan' and source_id = '${topUp}'`))[0].amount)).toBe(15000);
    // a payroll month approved later leaves it settled
    await db.exec(`select refresh_loan_statuses('${A}')`);
    expect((await loanRow(first)).status).toBe('completed');
    const notes = await rows<{ title: string }>(`select title from hr_notifications where employee_number = 'E1' and notification_type = 'loan_repaid'`);
    expect(notes.map((n) => n.title)).toContain('Loan settled by your top-up');
    // nobody rewrites what it settled
    await as(HR, `update employee_loans set settled_by_loan_id = null where id = '${first}'`);
    expect((await loanRow(first)).settled_by_loan_id).toBe(topUp);
  });

  it('cancelled before payout, the earlier loan is reopened as it was', async () => {
    await as(HR, `update employee_loans set status = 'cancelled' where id = '${topUp}'`);
    expect(await loanRow(first)).toMatchObject({ status: 'repaying', settled_by_loan_id: null });
  });
});

describe('a repeat of a repaid loan', () => {
  it('settles nothing and pays out the whole amount', async () => {
    await repay(first, '2027-01', 5000);
    expect((await loanRow(first)).status).toBe('completed');
    const id = await askTopUp(15000, first);
    expect(Number((await loanRow(id)).settled_amount)).toBe(0);
  });

  it('is refused when the company turns repeat loans off', async () => {
    await as(S1, `update employee_loans set status = 'cancelled' where status = 'requested' and employee_number = 'E1'`);
    await as(HR, `update loan_settings set repeat_loans = false`);
    await expect(askTopUp(15000, first)).rejects.toThrow(/turned off/);
  });
});
