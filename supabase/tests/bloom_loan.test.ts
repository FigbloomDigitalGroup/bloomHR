// @vitest-environment node
//
// Bloom Loan (20261218200000): a company whose loans Bloom Loan decides and pays out. HR keeps the application, the
// signatures and payroll; no HR approval chain, nobody in HR approves or pays out; Bloom Loan is told through the
// outbox and decides through the bloom_loan_* functions the server calls with the company's API key.
import { readFileSync } from 'node:fs';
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
const outbox = async (id: string) =>
  (await rows<{ event_type: string; data: Record<string, any> }>(`select event_type, data from bloom_loan_outbox where loan_id = '${id}' order by created_at, event_type`));
const decide = async (id: string, body: Record<string, unknown>) =>
  (await rows<{ r: Record<string, any> }>(`select bloom_loan_decide('${A}', '${id}', '${JSON.stringify(body)}'::jsonb) as r`))[0].r;
const ask = async (amount: number) =>
  (await read<{ id: string }>(S1, `insert into employee_loans (employee_number, principal, months, reason, status)
     values ('E1', ${amount}, 3, 'school fees', 'requested') returning id`))[0].id;

let loan: string;

beforeAll(async () => {
  db = await bootLiveDb();
  await db.exec(`
    insert into auth.users (id, email) values ('${HR}', 'hr@a.co'), ('${S1}', 's1@a.co'), ('${S2}', 's2@a.co');
    insert into user_profiles (user_id, email, role, tenant_id) values
      ('${HR}', 'hr@a.co', 'HR', '${A}'), ('${S1}', 's1@a.co', 'STAFF', '${A}'), ('${S2}', 's2@a.co', 'STAFF', '${A}');
    insert into role_permissions (role_name, permissions, tenant_id) values
      ('HR', array['employees', 'loans', 'settings'], '${A}'), ('STAFF', array['dashboard'], '${A}');
    insert into employees ("Employee Number", "First Name", "Last Name", "Work Email", "Basic Salary", onboarding_status, tenant_id) values
      ('H1', 'Hana', 'Hr', 'hr@a.co', 100000, 'approved', '${A}'),
      ('E1', 'Esther', 'One', 's1@a.co', 60000, 'approved', '${A}'),
      ('E2', 'Eric', 'Two', 's2@a.co', 50000, 'approved', '${A}');
  `);
  await as(HR, `insert into loan_settings (annual_rate, interest_method, min_months, max_months, require_signed_form, decided_by)
                values (12, 'reducing_balance', 1, 12, true, 'bloom_loan')`);
}, 120000);

describe('a Bloom Loan company', () => {
  it('starts no HR approval chain, and tells Bloom Loan once the borrower and guarantor have signed', async () => {
    loan = await ask(12000);
    expect((await loanRow(loan)).decision_source).toBe('bloom_loan');
    expect(await rows(`select 1 from approval_requests where kind = 'loan' and record_id = '${loan}'`)).toHaveLength(0);
    expect(await outbox(loan)).toHaveLength(0);
    await as(S1, `select loan_set_guarantor('${loan}', 'E2')`);
    await as(S2, `select loan_guarantor_sign('${loan}', '${SIG}', 'Colleague', '0711 000 000', 'Lavington')`);
    expect(await outbox(loan)).toHaveLength(0);
    await as(S1, `select loan_form_sign_borrower('${loan}', '${SIG}')`);
    const sent = await outbox(loan);
    expect(sent.map((e) => e.event_type)).toEqual(['loan.requested']);
    expect(sent[0].data).toMatchObject({
      loan_id: loan, kind: 'new', company: { id: A }, staff: { employee_number: 'E1', name: expect.stringMatching(/Esther/) },
      request: { amount: 12000, months: 3 }, guarantor: { employee_number: 'E2', status: 'signed' },
    });
    expect(sent[0].data.reference).toMatch(/^LN-[0-9A-F]{8}$/);
  });

  it('HR can’t approve, reject or pay out a loan Bloom Loan decides', async () => {
    await expect(as(HR, `update employee_loans set status = 'approved' where id = '${loan}'`)).rejects.toThrow(/Bloom Loan decides/);
    await expect(as(HR, `update employee_loans set status = 'rejected', decision_comment = 'no' where id = '${loan}'`)).rejects.toThrow(/Bloom Loan decides/);
    await expect(as(HR, `update employee_loans set decision_source = 'hr' where id = '${loan}'`)).rejects.toThrow(/can.t change/);
  });

  it('Bloom Loan approves with its own amount, rate and months: the schedule is built from them', async () => {
    await expect(decide(loan, { decision: 'approved', approved_amount: 0, rate: 10, months: 3 })).rejects.toThrow(/approved_amount/);
    const r = await decide(loan, { decision: 'approved', approved_amount: 10000, rate: 0, months: 2, reason: 'ok', bloom_loan_id: 'BL-77' });
    expect(r).toMatchObject({ status: 'approved', bloom_loan_id: 'BL-77' });
    const l = await loanRow(loan);
    expect(l).toMatchObject({ status: 'approved', months: 2, decided_by_email: 'Bloom Loan', external_ref: 'BL-77' });
    expect(Number(l.principal)).toBe(10000);
    expect(Number(l.annual_rate)).toBe(0);
    expect(Number(l.monthly_instalment)).toBe(5000);
    expect(await rows(`select instalment_no from employee_loan_instalments where loan_id = '${loan}'`)).toHaveLength(2);
    // nothing for HR's finance to pay
    expect(await rows(`select 1 from payment_requests where source = 'loan' and source_id = '${loan}'`)).toHaveLength(0);
    // the same decision again answers as it is; the other is refused
    expect((await decide(loan, { decision: 'approved', approved_amount: 10000, rate: 0, months: 2 })).already).toBe(true);
    await expect(decide(loan, { decision: 'rejected', reason: 'changed our mind' })).rejects.toThrow(/approved and can.t be rejected/);
  });

  it('pays out once HR accepts the signed form; payroll deductions are reported, and the end', async () => {
    await expect(db.exec(`select bloom_loan_disbursed('${A}', '${loan}', '{"disbursement_ref": "MP-1"}')`)).rejects.toThrow(/accepted by HR/);
    await as(HR, `select loan_form_review('${loan}', true, null, '${SIG}', 'Hana Hr', 'HR')`);
    await db.exec(`select bloom_loan_disbursed('${A}', '${loan}', '{"disbursement_ref": "MP-1", "disbursed_at": "2026-12-01T10:00:00Z"}')`);
    expect(await loanRow(loan)).toMatchObject({ status: 'disbursed', disbursement_ref: 'MP-1', disbursed_by_email: 'Bloom Loan' });
    const period = (await rows<{ period: string }>(`select period from employee_loan_instalments where loan_id = '${loan}' order by instalment_no`)).map((p) => p.period);
    for (const p of period) {
      await db.exec(`insert into employee_loan_repayments (tenant_id, loan_id, pay_period, amount) values ('${A}', '${loan}', '${p}', 5000);
                     select refresh_loan_statuses('${A}');`);
    }
    const types = (await outbox(loan)).map((e) => e.event_type);
    expect(types.filter((t) => t === 'loan.repayment_recorded')).toHaveLength(2);
    expect(types).toContain('loan.form_accepted');
    expect(types).toContain('loan.settled');
    const settled = (await outbox(loan)).find((e) => e.event_type === 'loan.settled')!;
    expect(settled.data).toMatchObject({ how: 'repaid', loan: { balances: { outstanding: 0 } } });
  });

  it('a rejection needs a reason; a cancelled request tells Bloom Loan only if it was told of it', async () => {
    const other = await ask(8000);
    await expect(decide(other, { decision: 'rejected' })).rejects.toThrow(/reason/);
    await decide(other, { decision: 'rejected', reason: 'Too soon' });
    expect(await loanRow(other)).toMatchObject({ status: 'rejected', decision_comment: 'Too soon', decided_by_email: 'Bloom Loan' });
    const third = await ask(8000);
    await as(S1, `update employee_loans set status = 'cancelled' where id = '${third}'`);
    expect(await outbox(third)).toHaveLength(0);
  });

  it('the outbox retries with backoff and gives up on a permanent refusal', async () => {
    const [e] = await rows<{ id: string; attempts: number }>(`select * from claim_bloom_loan_events(1)`);
    expect(e.attempts).toBe(1);
    expect((await rows<{ r: string }>(`select finish_bloom_loan_event('${e.id}', false, 'HTTP 503', true, 503) as r`))[0].r).toBe('pending');
    const [o] = await rows<{ next_attempt_at: string; status: string }>(`select * from bloom_loan_outbox where id = '${e.id}'`);
    expect(new Date(o.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 30_000);
    await db.exec(`update bloom_loan_outbox set next_attempt_at = now() where id = '${e.id}'`);
    const again = (await rows<{ id: string }>(`select * from claim_bloom_loan_events(100)`)).find((x) => x.id === e.id)!;
    expect(again).toBeTruthy();
    expect((await rows<{ r: string }>(`select finish_bloom_loan_event('${e.id}', false, 'HTTP 400', false, 400) as r`))[0].r).toBe('failed');
    await as(HR, `select bloom_loan_retry_event('${e.id}')`);
    expect((await rows<{ status: string }>(`select status from bloom_loan_outbox where id = '${e.id}'`))[0].status).toBe('pending');
    // staff see none of it
    expect(await read(S1, `select * from bloom_loan_outbox`)).toHaveLength(0);
    expect((await read(HR, `select * from bloom_loan_outbox`)).length).toBeGreaterThan(0);
  });

  it('API keys: made by an administrator, shown once, kept as a hash, revocable', async () => {
    await expect(as(S1, `select bloom_loan_api_key_create('mine')`)).rejects.toThrow(/Only an administrator/);
    const k = (await read<{ k: { key: string; key_prefix: string; scopes: string[] } }>(HR, `select bloom_loan_api_key_create('Bloom Loan prod') as k`))[0].k;
    expect(k.key).toMatch(/^blk_[0-9a-f]{12}_[0-9a-f]{64}$/);
    expect(k.scopes).toEqual(['loans:decide', 'loans:read']);
    const [found] = await rows<{ key_hash: string; tenant_id: string; revoked: boolean }>(`select * from bloom_loan_api_key_find('${k.key_prefix}')`);
    expect(found).toMatchObject({ tenant_id: A, revoked: false });
    expect(found.key_hash).not.toContain(k.key.slice(17));
    expect(await read(HR, `select * from bloom_loan_api_keys`).catch(() => 'refused')).toBe('refused');
    const [listed] = await read<{ id: string; name: string }>(HR, `select * from bloom_loan_api_key_list()`);
    expect(listed.name).toBe('Bloom Loan prod');
    await as(HR, `select bloom_loan_api_key_revoke('${listed.id}')`);
    expect((await rows<{ revoked: boolean }>(`select revoked from bloom_loan_api_key_find('${k.key_prefix}')`))[0].revoked).toBe(true);
  });

  it('staff history: loans, balances and whether a repeat is open', async () => {
    const r = (await rows<{ r: Record<string, any> }>(`select bloom_loan_staff_loans('${A}', 'E1') as r`))[0].r;
    expect(r.employee).toMatchObject({ employee_number: 'E1' });
    expect(r.loans.length).toBeGreaterThanOrEqual(3);
    expect(r.repeat).toMatchObject({ loan_id: loan, repaid_percent: 100, eligible: true });
    await expect(db.exec(`select bloom_loan_staff_loans('${A}', 'NOPE')`)).rejects.toThrow(/No such employee/);
    await expect(db.exec(`select bloom_loan_get('${A}', gen_random_uuid())`)).rejects.toThrow(/No such loan/);
  });
});

describe('who decides', () => {
  it('is changed only by an administrator', async () => {
    await db.exec(`update role_permissions set permissions = array['employees', 'loans'] where role_name = 'HR' and tenant_id = '${A}'`);
    await expect(as(HR, `update loan_settings set decided_by = 'hr'`)).rejects.toThrow(/Only an administrator/);
    await as(HR, `update loan_settings set annual_rate = 13`);
    await db.exec(`update role_permissions set permissions = array['employees', 'loans', 'settings'] where role_name = 'HR' and tenant_id = '${A}'`);
  });
});

describe('an HR company', () => {
  it('is untouched: its loans are not Bloom Loan’s and Bloom Loan can’t decide them', async () => {
    await as(HR, `update loan_settings set decided_by = 'hr'`);
    const id = await ask(5000);
    expect((await loanRow(id)).decision_source).toBe('hr');
    expect(await rows(`select 1 from approval_requests where kind = 'loan' and record_id = '${id}'`)).toHaveLength(1);
    await expect(decide(id, { decision: 'approved', approved_amount: 5000, rate: 0, months: 3 })).rejects.toThrow(/decided in HR/);
    expect(await outbox(id)).toHaveLength(0);
  });
});

describe('the migration', () => {
  it('is safe to run again', async () => {
    const sql = readFileSync(new URL('../migrations/20261218200000_bloom_loan.sql', import.meta.url), 'utf8');
    await db.exec(sql);
    expect((await rows(`select 1 from bloom_loan_outbox`)).length).toBeGreaterThan(0);
  });
});
