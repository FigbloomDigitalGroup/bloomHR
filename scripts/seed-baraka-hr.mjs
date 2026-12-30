// Baraka Group (Demo): fills one empty Figbloom HR company with 36 fictional staff and a 2026 history.
//
// Only HR company e85757e0-82b7-4729-95c2-8e0e503950a4 (platform tenant afa78504-ccf3-4331-b17a-f9f38f5f5640), and only
// while its name is exactly "Baraka Group (Demo)". The same way of working as seed-kijani-hr.mjs: this script never
// connects to a database. It prints a read-only snapshot query, plans from the snapshot, works the payslips out with
// HR's own payroll engine, and writes one SQL file that is a single transaction, checks everything again and stops,
// changing nothing, if anything is not as planned.
//
//   node scripts/seed-baraka-hr.mjs --snapshot-sql > snapshot.sql
//   psql -X -At -v ON_ERROR_STOP=1 -f snapshot.sql > snapshot.json
//   node scripts/seed-baraka-hr.mjs --snapshot snapshot.json                              (dry run: prints the plan)
//   node scripts/seed-baraka-hr.mjs --snapshot snapshot.json --apply --trial --out trial.sql   (rolls back at the end)
//   node scripts/seed-baraka-hr.mjs --snapshot snapshot.json --apply --out seed.sql
//   node scripts/seed-baraka-hr.mjs --reset [--trial] --out reset.sql                     (needs no snapshot)
//   psql -X -v ON_ERROR_STOP=1 -f <file>.sql
//
// What it writes: 3 branches (the head office is HR's own default branch), 10 departments, job titles, 36 approved
// employees with managers, pay and made-up numbers (all starting 99), payroll January-November 2026 paid and December
// a draft, leave balances, leave taken and waiting, attendance from 23 November to 28 December, two loan requests, two
// salary advance requests, an open (not public) vacancy with applicants, and a few assets.
//
// What it must never do is reach anyone:
//   - no "Work Email", no phone number and no "Date of Birth" is ever set, and everyone's notification emails are off,
//     so no employee email, SMS or birthday SMS has anywhere to go. The @baraka-demo.invalid address is only in
//     "Personal Email", which nothing sends to;
//   - the company's admin (a real login) is emailed HR alerts by claim_hr_alert_emails(): the notifications the seed
//     causes are deleted in the same transaction, and the daily jobs are left nothing to alert about: no contract or
//     probation end date, no recent sick leave without a document, and absences dismissed for the year after the seed;
//   - no external_people link is made (leave platform events need one), and the asset events that HR queues are
//     deleted in the same transaction, before the sender can see them.
//
// Every seeded row has an id made from its name (same id every time), which is how --reset finds them again.
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlanError, loadPayrollEngine, readSnapshot, toSalaryHistory } from './seed-kijani-hr.mjs';

export { PlanError, loadPayrollEngine };

export const HR_TENANT = 'e85757e0-82b7-4729-95c2-8e0e503950a4';
export const PLATFORM_TENANT = 'afa78504-ccf3-4331-b17a-f9f38f5f5640';
export const COMPANY = 'Baraka Group (Demo)';
export const SEED_TAG = 'seed-baraka-hr';
export const SEED_NOTE = `Baraka Group demo payroll (${SEED_TAG})`;
export const EMAIL_DOMAIN = 'baraka-demo.invalid';
const YEAR = 2026;
const ATTENDANCE_FROM = '2026-11-23';
const ATTENDANCE_TO = '2026-12-28';
const QUIET_FROM = '2026-12-29'; // attendance stops being filled in here
const QUIET_TO = '2027-12-29'; // at most 366 days (leave_absence_dismissals' own check)
const PERIODS = Array.from({ length: 12 }, (_, i) => `${YEAR}-${String(i + 1).padStart(2, '0')}`);

// ---------------------------------------------------------------------------------------------
// 1. the snapshot, read-only
// ---------------------------------------------------------------------------------------------
export const SNAPSHOT_SQL = `-- ${SEED_TAG} snapshot: read-only. Run with: psql -X -At -v ON_ERROR_STOP=1 -f snapshot.sql > snapshot.json
begin transaction read only;
select jsonb_build_object(
  'kind', '${SEED_TAG}/snapshot',
  'taken_at', now(),
  'tenant_id', '${HR_TENANT}',
  'tenant', (select jsonb_build_object('id', t.id, 'name', t.name, 'status', t.status, 'platform_tenant_id', t.platform_tenant_id)
             from public.tenants t where t.id = '${HR_TENANT}'),
  'company_country', public.company_country('${HR_TENANT}'),
  'employees', (select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'number', e."Employee Number",
                  'name', concat_ws(' ', e."First Name", e."Last Name")) order by e."Employee Number"), '[]'::jsonb)
                from public.employees e where e.tenant_id = '${HR_TENANT}'),
  'rates', (select jsonb_object_agg(p, public.statutory_rates_for('${HR_TENANT}', public.pay_period_last_day(p), 'Kenya'))
            from (select to_char(make_date(${YEAR}, m, 1), 'YYYY-MM') p from generate_series(1, 12) m) q),
  'runs', (select coalesce(jsonb_agg(jsonb_build_object('period', r.pay_period, 'status', r.status) order by r.pay_period), '[]'::jsonb)
           from public.payroll_runs r where r.tenant_id = '${HR_TENANT}'),
  'settings', (select jsonb_build_object('leave_daily_rate_basis', s.leave_daily_rate_basis, 'deduction_cap', s.deduction_cap)
               from public.company_payroll_settings s where s.tenant_id = '${HR_TENANT}'),
  'pay_items', (select count(*) from public.company_pay_items i where i.tenant_id = '${HR_TENANT}' and i.active),
  'leave_types', (select coalesce(jsonb_agg(lt.name order by lt.name), '[]'::jsonb) from public.leave_types lt where lt.tenant_id = '${HR_TENANT}'),
  'banks', (select coalesce(jsonb_agg(jsonb_build_object('code', b.code, 'name', b.name,
                    'branch', (select jsonb_build_object('code', x.branch_code, 'name', x.name) from public.bank_branches x
                               where x.bank_code = b.code order by x.branch_code limit 1)) order by b.code), '[]'::jsonb)
            from public.banks b where b.code in ('01', '03', '07', '11', '68', '70') and coalesce(b.open, true))
)::text;
rollback;
`;

// ---------------------------------------------------------------------------------------------
// 2. the company
// ---------------------------------------------------------------------------------------------
/** HQ is the company's default branch (HR's own row): only its empty address is filled in. */
export const BRANCHES = {
  HQ: { name: null, city: 'Nairobi', address: 'Baraka House, Ngong Road', latitude: -1.3, longitude: 36.78 },
  LIM: { name: 'Limuru Dairy', city: 'Limuru', address: 'Limuru', latitude: -1.11, longitude: 36.64 },
  WST: { name: 'Westlands Farm Shop', city: 'Nairobi', address: 'Westlands', latitude: -1.265, longitude: 36.805 },
  KRN: { name: 'Karen Farm Shop', city: 'Nairobi', address: 'Karen', latitude: -1.32, longitude: 36.705 },
};
const M = 'Daniel Mutua', OPS = 'Peter Njoroge', FIN = 'Esther Njoki', HR = 'Lucy Wambui', SALES = 'Samuel Kiptoo';
const DAIRY = 'David Koech', FLEET = 'Stephen Musyoka', PROP = 'Monica Wangari';
const W = 'Grace Wanjiru', K = 'Nancy Jepkosgei';
export const DEPARTMENTS = {
  Management: M, Finance: FIN, People: HR, Sales: SALES, Operations: OPS, Dairy: DAIRY, Retail: SALES, Transport: FLEET,
  Property: PROP, Foundation: 'Rebecca Naliaka',
};
// name, job, branch, department, gross a month, joined, manager, gender
export const STAFF = [
  [M, 'Managing Director', 'HQ', 'Management', 420000, '2019-01-07', null, 'Male'],
  [FIN, 'Finance Manager', 'HQ', 'Finance', 260000, '2019-03-04', M, 'Female'],
  ['Brian Otieno', 'Accountant', 'HQ', 'Finance', 120000, '2021-02-01', FIN, 'Male'],
  ['Faith Chebet', 'Accounts Assistant', 'HQ', 'Finance', 65000, '2023-05-02', FIN, 'Female'],
  [HR, 'HR Manager', 'HQ', 'People', 190000, '2020-01-06', M, 'Female'],
  ['Kevin Mwangi', 'HR Officer', 'HQ', 'People', 80000, '2022-08-01', HR, 'Male'],
  [SALES, 'Head of Sales', 'HQ', 'Sales', 230000, '2019-06-03', M, 'Male'],
  ['Mercy Atieno', 'Sales Executive', 'HQ', 'Sales', 90000, '2022-03-01', SALES, 'Female'],
  ['James Kariuki', 'Sales Executive', 'HQ', 'Sales', 85000, '2023-01-09', SALES, 'Male'],
  [OPS, 'Operations Manager', 'LIM', 'Operations', 220000, '2019-04-01', M, 'Male'],
  ['Alice Wairimu', 'Procurement Officer', 'LIM', 'Operations', 95000, '2021-07-05', OPS, 'Female'],
  ['John Maina', 'Store Keeper', 'LIM', 'Operations', 55000, '2020-10-01', OPS, 'Male'],
  [DAIRY, 'Dairy Plant Supervisor', 'LIM', 'Dairy', 110000, '2020-02-03', OPS, 'Male'],
  ['Ruth Nyambura', 'Quality Technician', 'LIM', 'Dairy', 75000, '2022-01-10', DAIRY, 'Female'],
  ['Joseph Kimani', 'Plant Operator', 'LIM', 'Dairy', 48000, '2021-03-01', DAIRY, 'Male'],
  ['Agnes Moraa', 'Plant Operator', 'LIM', 'Dairy', 46000, '2022-06-01', DAIRY, 'Female'],
  ['Paul Wekesa', 'Plant Operator', 'LIM', 'Dairy', 46000, '2022-06-01', DAIRY, 'Male'],
  ['Jane Akinyi', 'Packaging Assistant', 'LIM', 'Dairy', 36000, '2023-02-01', DAIRY, 'Female'],
  ['Moses Barasa', 'Packaging Assistant', 'LIM', 'Dairy', 36000, '2026-06-01', DAIRY, 'Male'],
  ['Irene Cherono', 'Packaging Assistant', 'LIM', 'Dairy', 35000, '2024-04-02', DAIRY, 'Female'],
  [W, 'Shop Supervisor', 'WST', 'Retail', 68000, '2021-09-01', SALES, 'Female'],
  ['Dennis Ochieng', 'Cashier', 'WST', 'Retail', 42000, '2023-03-01', W, 'Male'],
  ['Caroline Muthoni', 'Cashier', 'WST', 'Retail', 42000, '2023-07-03', W, 'Female'],
  ['Victor Kamau', 'Shop Assistant', 'WST', 'Retail', 34000, '2024-02-01', W, 'Male'],
  [K, 'Shop Supervisor', 'KRN', 'Retail', 66000, '2022-05-02', SALES, 'Female'],
  ['Collins Omondi', 'Cashier', 'KRN', 'Retail', 41000, '2023-09-01', K, 'Male'],
  ['Lilian Nduta', 'Cashier', 'KRN', 'Retail', 41000, '2026-04-01', K, 'Female'],
  ['Edwin Kibet', 'Shop Assistant', 'KRN', 'Retail', 33000, '2025-03-03', K, 'Male'],
  [FLEET, 'Fleet Supervisor', 'LIM', 'Transport', 105000, '2020-08-03', OPS, 'Male'],
  ['George Onyango', 'Driver', 'LIM', 'Transport', 52000, '2020-09-01', FLEET, 'Male'],
  ['Patrick Gitau', 'Driver', 'LIM', 'Transport', 52000, '2021-04-01', FLEET, 'Male'],
  ['Hassan Abdi', 'Driver', 'LIM', 'Transport', 50000, '2022-11-01', FLEET, 'Male'],
  ['Simon Rotich', 'Driver', 'LIM', 'Transport', 50000, '2026-08-01', FLEET, 'Male'],
  [PROP, 'Property Manager', 'HQ', 'Property', 135000, '2021-01-11', M, 'Female'],
  ['Philip Okello', 'Caretaker', 'HQ', 'Property', 38000, '2022-02-01', PROP, 'Male'],
  ['Rebecca Naliaka', 'Foundation Coordinator', 'HQ', 'Foundation', 98000, '2022-09-01', M, 'Female'],
];

const ANNUAL = 'Annual Leave', SICK = 'Sick Leave', STUDY = 'Study/Exam Leave', FAMILY = 'Compassionate Leave (immediate family)';
// who, leave type, first day, last day, status, reason, asked on (sick leave only well before the 90 days
// leave_documents_overdue_for() looks back: it has no doctor's report attached)
const LEAVE_EXTRA = [
  ['Agnes Moraa', SICK, '2026-03-17', '2026-03-18', 'Approved', 'Unwell, resting at home', '2026-03-17'],
  ['Collins Omondi', SICK, '2026-06-09', '2026-06-10', 'Approved', 'Malaria treatment', '2026-06-09'],
  ['Philip Okello', SICK, '2026-06-22', '2026-06-24', 'Approved', 'Back pain, bed rest', '2026-06-22'],
  ['Brian Otieno', SICK, '2026-09-01', '2026-09-01', 'Approved', 'Dental treatment', '2026-09-01'],
  ['George Onyango', FAMILY, '2026-06-15', '2026-06-19', 'Approved', 'Bereavement in the family', '2026-06-14'],
  ['Brian Otieno', STUDY, '2026-12-07', '2026-12-09', 'Approved', 'CPA examinations', '2026-11-16'],
  ['James Kariuki', ANNUAL, '2026-12-21', '2026-12-24', 'Rejected', 'Travel upcountry', '2026-12-08'],
  [W, ANNUAL, '2027-01-18', '2027-01-22', 'pending', 'Family visit after the holiday season', '2026-12-22'],
  ['Dennis Ochieng', ANNUAL, '2027-01-11', '2027-01-13', 'pending', 'School reporting for my children', '2026-12-21'],
  ['Ruth Nyambura', ANNUAL, '2027-01-25', '2027-01-29', 'pending', 'Rest', '2026-12-23'],
  ['Faith Chebet', STUDY, '2027-01-27', '2027-01-29', 'pending', 'Revision for CPA papers', '2026-12-28'],
];
// at home over Christmas: annual leave 21-31 December
const CHRISTMAS = ['Rebecca Naliaka', 'Kevin Mwangi', 'Mercy Atieno', 'Alice Wairimu', 'Irene Cherono'];

const LOANS = [
  { who: 'Joseph Kimani', principal: 60000, months: 12, reason: 'School fees for January' },
  { who: 'Mercy Atieno', principal: 150000, months: 12, reason: 'Plot deposit' },
];
const ADVANCES = [
  { who: 'Paul Wekesa', amount: 10000, reason: 'Rent deposit', asked: '2026-12-21T09:20:00+03:00' },
  { who: 'Lilian Nduta', amount: 8000, reason: 'Travel home for the holidays', asked: '2026-12-22T11:05:00+03:00' },
];
const VACANCY = {
  job_title: 'Quality Technician', department: 'Dairy', location: 'Limuru Dairy', job_type: 'Full-time', job_level: 'Mid level',
  description: 'Tests incoming milk and finished products at the Limuru dairy plant, and keeps the quality records the plant is inspected on.',
  requirements: 'Diploma in Food Science, Dairy Technology or similar\nAt least 2 years in a food or dairy laboratory\nKnowledge of KEBS and HACCP requirements',
  responsibilities: 'Test milk at reception and on the line\nSample and release finished batches\nCalibrate the laboratory instruments\nKeep batch and temperature records',
  salary_range: 'KES 65,000 - 80,000 gross per month', benefits: '21 days annual leave, staff products at cost',
  deadline: '2027-01-15', posted: '2026-12-07T09:00:00+03:00',
};
// first, last, stage, status, applied, experience, expected
const APPLICANTS = [
  ['Beatrice', 'Wangui', 'Interview', 'under_review', '2026-12-08', '4 years in a milk processing laboratory', '78,000'],
  ['Felix', 'Mutiso', 'Screening', 'under_review', '2026-12-09', '3 years in beverage quality control', '75,000'],
  ['Sharon', 'Jeptoo', 'Screening', 'under_review', '2026-12-11', '2 years as a laboratory assistant', '68,000'],
  ['Martin', 'Odhiambo', 'Applied', 'pending', '2026-12-15', '5 years in food safety', '85,000'],
  ['Pauline', 'Njeri', 'Applied', 'pending', '2026-12-18', '1 year internship in a dairy cooperative', '60,000'],
  ['Isaac', 'Lagat', 'Applied', 'pending', '2026-12-23', '3 years in a county milk testing centre', '70,000'],
  ['Tom', 'Wafula', 'Rejected', 'rejected', '2026-12-08', 'No laboratory experience', '90,000'],
];
// tag, name, category, brand, model, status, condition, branch, who has it, bought, value
const ASSETS = [
  ['BRK-IT-001', 'Laptop', 'computer', 'Dell', 'Latitude 5440', 'active', 'good', 'HQ', FIN, '2024-02-12', 135000],
  ['BRK-IT-002', 'Laptop', 'computer', 'Lenovo', 'ThinkPad E14', 'active', 'good', 'HQ', HR, '2024-02-12', 118000],
  ['BRK-IT-003', 'Laptop', 'computer', 'HP', 'ProBook 450', 'active', 'fair', 'HQ', 'Brian Otieno', '2022-06-20', 98000],
  ['BRK-IT-004', 'Shop tablet', 'computer', 'Samsung', 'Galaxy Tab A9', 'active', 'good', 'WST', W, '2025-03-10', 32000],
  ['BRK-IT-005', 'Shop tablet', 'computer', 'Samsung', 'Galaxy Tab A9', 'active', 'good', 'KRN', K, '2025-03-10', 32000],
  ['BRK-IT-006', 'Work phone', 'phone', 'Samsung', 'Galaxy A25', 'active', 'good', 'LIM', FLEET, '2025-05-05', 36000],
  ['BRK-IT-007', 'Network switch', 'network', 'TP-Link', '24-port', 'active', 'good', 'HQ', null, '2023-08-14', 28000],
  ['BRK-QA-001', 'Milk analyser', 'tool', 'Lactoscan', 'SP', 'active', 'good', 'LIM', 'Ruth Nyambura', '2023-01-25', 265000],
  ['BRK-QA-002', 'pH meter', 'tool', 'Hanna', 'HI98107', 'maintenance', 'fair', 'LIM', null, '2022-04-11', 14500],
];

// ---------------------------------------------------------------------------------------------
// 3. the plan
// ---------------------------------------------------------------------------------------------
const digest = (label) => createHash('sha256').update(`${SEED_TAG}:${label}`).digest();
const pick = (label, n) => digest(label).readUInt32BE(0) % n;
/** A row's id from its name: the same every run, so --reset needs no list. */
export const idFor = (kind, key) => {
  const h = digest(`id:${kind}:${key}`).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (day, n) => iso(new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000));
const weekday = (day) => new Date(`${day}T00:00:00Z`).getUTCDay();
const lastDay = (period) => iso(new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5)), 0)));
/** Pay day: the 27th, or the Friday before when that is a weekend. */
export const payDay = (period) => {
  const day = `${period}-27`;
  return addDays(day, weekday(day) === 6 ? -1 : weekday(day) === 0 ? -2 : 0);
};
/** A made-up number starting 99, unique by the person's place in the list. */
const number99 = (label, i, digits) => `99${String(pick(label, 10 ** Math.min(6, digits - 4))).padStart(digits - 4, '0')}${String(i + 1).padStart(2, '0')}`;

/** HR's default rates before October 2026 leave a third of everyone's pay untaxed as a per diem (per_diem_rate 0.33,
 *  ended by migration 20261028100000). Baraka pays none, so its months are worked out, and recorded, without it. */
export const withoutPerDiem = (rates) => ({ ...rates, per_diem_rate: 0 });

/** Annual leave through the year: a week early in the year for everyone, a few days later on for most. */
function annualLeave(name, i, joined) {
  if (joined >= '2026') return [];
  const out = [];
  // Mondays: 12 from 2 February, 10 from 6 July to September
  const first = addDays('2026-02-02', 7 * (i % 12));
  out.push([name, ANNUAL, first, addDays(first, i % 3 === 0 ? 4 : 3), 'Approved', ['Rest', 'Family matters', 'Travel upcountry'][i % 3], addDays(first, -14)]);
  if (i % 4 !== 3) {
    const second = addDays('2026-07-06', 7 * ((i * 3) % 10));
    out.push([name, ANNUAL, second, addDays(second, 2 + (i % 3)), 'Approved', ['Children home from school', 'Rest', 'Personal errands'][i % 3], addDays(second, -10)]);
  }
  if (CHRISTMAS.includes(name)) out.push([name, ANNUAL, '2026-12-21', '2026-12-31', 'Approved', 'Christmas with family', '2026-11-30']);
  return out;
}

export function buildPlan(snapshot) {
  if (snapshot?.kind !== `${SEED_TAG}/snapshot`) throw new PlanError(`This is not a ${SEED_TAG} snapshot (run --snapshot-sql first)`);
  if (snapshot.tenant_id !== HR_TENANT) throw new PlanError(`This seeder only works on HR company ${HR_TENANT}`);
  const t = snapshot.tenant;
  if (!t) throw new PlanError(`HR company ${HR_TENANT} does not exist in this database`);
  if (t.name !== COMPANY) throw new PlanError(`HR company ${HR_TENANT} is called "${t.name}", not "${COMPANY}": refusing`);
  if (t.platform_tenant_id !== PLATFORM_TENANT) throw new PlanError(`HR company ${HR_TENANT} is linked to platform tenant ${t.platform_tenant_id}, not ${PLATFORM_TENANT}`);
  if (t.status !== 'active') throw new PlanError(`HR company ${HR_TENANT} is ${t.status}, not active`);
  if (snapshot.company_country !== 'Kenya') throw new PlanError(`The company's country is ${snapshot.company_country}, not Kenya`);
  const ids = new Set(STAFF.map(([name]) => idFor('employee', name)));
  if ((snapshot.employees ?? []).some((e) => ids.has(e.id))) throw new PlanError('Already seeded: use --reset first to seed again');
  const names = new Set(STAFF.map(([name]) => name.toLowerCase()));
  const clash = (snapshot.employees ?? []).filter((e) => names.has(String(e.name).toLowerCase()));
  if (clash.length) throw new PlanError(`Already in the company, but not from this seeder: ${clash.map((e) => `${e.number} ${e.name}`).join(', ')}`);
  if ((snapshot.runs ?? []).length) throw new PlanError(`The company already has payroll: ${snapshot.runs.map((r) => `${r.period} (${r.status})`).join(', ')}`);
  if (snapshot.pay_items > 0) throw new PlanError('The company has standard pay items, which the payslips here would leave out');

  const banks = (snapshot.banks ?? []).filter((b) => b?.code);
  if (!banks.length) throw new PlanError('No Kenyan banks in this database');

  const employees = STAFF.map(([name, title, branch, department, gross, joined, manager, gender], i) => {
    const [first, last] = name.split(' ');
    const house = Math.round((gross * 0.15) / 500) * 500;
    const travel = Math.round((gross * 0.05) / 500) * 500;
    const bank = banks[pick(`bank:${name}`, banks.length)];
    return {
      id: idFor('employee', name), name, first, last, title, branch, department, gross, gender,
      basic: gross - house - travel, house, travel, start_date: joined,
      manager_id: manager ? idFor('employee', manager) : null, manager,
      email: `${first}.${last}@${EMAIL_DOMAIN}`.toLowerCase(),
      id_number: number99('id', i, 8),
      tax_pin: `A${number99('pin', i, 9)}${'ABCDEFGHJKLMNPQRTUVWXYZ'[pick(`pin:${name}`, 23)]}`,
      shif: `CR${number99('shif', i, 12)}`,
      nssf: number99('nssf', i, 9),
      account: number99('account', i, 13),
      bank: bank.name, bank_code: bank.code, bank_branch: bank.branch?.name ?? null, branch_code: bank.branch?.code ?? null,
      notice_days: gross >= 100000 ? 60 : 30,
    };
  });

  const leave = [...STAFF.flatMap(([name, , , , , joined], i) => annualLeave(name, i, joined)), ...LEAVE_EXTRA]
    .map(([name, type, start, end, status, reason, asked]) => ({
      id: idFor('leave', `${name}:${type}:${start}`), employee_id: idFor('employee', name), name, type, start, end, status, reason,
      asked: `${asked}T10:15:00+03:00`,
    }));
  for (const a of leave) {
    const other = leave.find((b) => b !== a && b.name === a.name && a.start <= b.end && b.start <= a.end);
    if (other) throw new PlanError(`${a.name}'s leave from ${a.start} overlaps the one from ${other.start}`);
  }

  // minutes from the start and the end of the working day; the SQL keeps the days each person really works
  const attendance = [];
  for (const x of employees) {
    for (let day = ATTENDANCE_FROM; day <= ATTENDANCE_TO; day = addDays(day, 1)) {
      const late = pick(`late:${x.name}:${day}`, 100) < 5;
      attendance.push([x.id, day, late ? 35 + pick(`by:${x.name}:${day}`, 30) : -20 + pick(`in:${x.name}:${day}`, 26), pick(`out:${x.name}:${day}`, 35) - 3]);
    }
  }

  const months = PERIODS.map((period) => {
    const rates = withoutPerDiem(snapshot.rates?.[period]);
    if (!rates.paye_bands) throw new PlanError(`No Kenyan statutory rates for ${period}`);
    const paid = payDay(period);
    const draft = period === PERIODS.at(-1);
    return {
      id: idFor('payroll', period), period, rates, status: draft ? 'draft' : 'paid',
      created_at: `${addDays(paid, -5)}T09:00:00+03:00`,
      approved_at: draft ? null : `${addDays(paid, -2)}T15:30:00+03:00`,
      paid_at: draft ? null : `${paid}T10:00:00+03:00`,
      employees: employees.filter((x) => x.start_date <= lastDay(period)).map((x) => x.id),
    };
  });

  return {
    taken_at: snapshot.taken_at, settings: snapshot.settings ?? {}, others: snapshot.employees?.length ?? 0,
    makesLeaveTypes: !(snapshot.leave_types ?? []).length,
    branches: Object.entries(BRANCHES).filter(([, b]) => b.name).map(([code, b]) => ({ id: idFor('branch', code), code, ...b })),
    head_office: BRANCHES.HQ,
    departments: Object.entries(DEPARTMENTS).map(([name, head]) => ({ id: idFor('department', name), name, head_id: idFor('employee', head) })),
    titles: [...new Map(STAFF.map(([, title, , department]) => [title, department]))].map(([name, department]) => ({ id: idFor('title', name), name, department })),
    employees, leave, attendance, months,
    loans: LOANS.map((l) => ({ id: idFor('loan', l.who), employee_id: idFor('employee', l.who), ...l })),
    advances: ADVANCES.map((a) => ({ id: idFor('advance', a.who), employee_id: idFor('employee', a.who), ...a })),
    vacancy: { id: idFor('posting', VACANCY.job_title), ...VACANCY },
    applicants: APPLICANTS.map(([first, last, stage, status, applied, experience, expected]) => ({
      id: idFor('applicant', `${first} ${last}`), first, last, stage, status, applied: `${applied}T08:40:00+03:00`, experience, expected,
      email: `${first}.${last}@${EMAIL_DOMAIN}`.toLowerCase(),
    })),
    assets: ASSETS.map(([tag, name, category, brand, model, status, condition, branch, who, bought, value]) => ({
      id: idFor('asset', tag), tag, name, category, brand, model, status, condition, branch, employee_id: who ? idFor('employee', who) : null, bought, value,
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// 4. payslips, by HR's own payroll engine
// ---------------------------------------------------------------------------------------------
/** The employee row as the payroll page reads it once the seed has run. HR numbers people itself, so until the SQL runs
 *  the row id stands in for the number (and the SQL puts the number in). */
export const employeeRowFor = (x, office) => ({
  id: x.id, 'Employee Number': x.id, 'First Name': x.first, 'Middle Name': null, 'Last Name': x.last, 'Job Title': x.title,
  'Job Group': null, 'Job Level': x.department, Office: office ?? null, 'ID Number': x.id_number, 'Mobile Number': null,
  'Tax PIN': x.tax_pin, 'SHIF Number': x.shif, 'NSSF Number': x.nssf, 'Basic Salary': x.basic, house_allowance: x.house,
  travel_allowance: x.travel, other_cash_allowances: 0, payment_method: 'Bank Transfer', Bank: x.bank, 'Account Number': x.account,
  Country: 'Kenya', worker_kind: 'employee', pay_basis: 'salary', pay_frequency: 'monthly', kra_employee_type: 'Primary Employee',
  kra_residency: 'Resident', onboarding_status: 'approved',
});

/** What the payroll page hands the engine for a month with nothing but salaries in it. */
export const payrollContext = (period, rates, settings = {}) => ({
  period, rates, overrideStatutoryChecks: false, voluntaryByEmployee: new Map(), payrollLoans: [], earningsByEmployee: new Map(),
  leaveByEmployee: new Map(), leaveBasis: settings.leave_daily_rate_basis || 'basic_30', absenceByEmployee: new Map(),
  leavePayouts: new Map(), overtimeMonth: undefined, advanceFor: () => 0, workByEmployee: new Map(),
  deductionCap: settings.deduction_cap !== false, lstPaidThisYear: new Map(), lstCollection: 'instalments',
});

export function computePayslips(plan, engine) {
  const byId = new Map(plan.employees.map((x) => [x.id, x]));
  return plan.months.map((m) => {
    const rows = m.employees.map((id) => employeeRowFor(byId.get(id)));
    const ctx = payrollContext(m.period, m.rates, plan.settings);
    const { records, notCalculated, heldBack } = engine.calculateRun(rows, [], (country) => (country === 'Kenya' ? ctx : null));
    if (notCalculated.length || heldBack.length || records.length !== rows.length) {
      throw new PlanError(`The payroll engine left people out of ${m.period}: ${JSON.stringify({ notCalculated, heldBack }).slice(0, 500)}`);
    }
    for (const r of records) {
      const x = byId.get(r.employee_id);
      if (Math.abs(Number(r.gross_pay) - x.gross) > 0.005) throw new PlanError(`${x.name}'s gross for ${m.period} came out as ${r.gross_pay}, not ${x.gross}`);
    }
    return { period: m.period, payslips: records.map((r) => ({ ...toSalaryHistory(r), tenant_id: HR_TENANT, created_at: m.created_at })) };
  });
}

// ---------------------------------------------------------------------------------------------
// 5. the SQL
// ---------------------------------------------------------------------------------------------
const guard = `
  perform pg_advisory_xact_lock(hashtextextended('${SEED_TAG}', 0));
  select * into v_company from public.tenants where id = k_tenant;
  if v_company.id is null then
    raise exception '${SEED_TAG}: HR company % not found; nothing done', k_tenant;
  end if;
  if v_company.name is distinct from '${COMPANY}' then
    raise exception '${SEED_TAG}: HR company % is called "%", not "${COMPANY}"; nothing done', k_tenant, v_company.name;
  end if;
  if v_company.platform_tenant_id is distinct from '${PLATFORM_TENANT}'::uuid then
    raise exception '${SEED_TAG}: HR company % is linked to platform tenant %; nothing done', k_tenant, v_company.platform_tenant_id;
  end if;`;

/** Everything that waits to be sent, counted for the company: seeding and resetting must leave every one as it was. */
const queues = `jsonb_build_object(
    'platform_event_outbox', (select count(*) from public.platform_event_outbox where tenant_id = k_tenant),
    'leave_platform_events', (select count(*) from public.leave_platform_events where tenant_id = k_tenant),
    'external_people', (select count(*) from public.external_people where tenant_id = k_tenant),
    'invite_queue', (select count(*) from public.invite_queue where tenant_id = k_tenant),
    'invitations', (select count(*) from public.invitations where tenant_id = k_tenant),
    'payroll_payments', (select count(*) from public.payroll_payments where tenant_id = k_tenant),
    'payment_requests', (select count(*) from public.payment_requests where tenant_id = k_tenant),
    'mpesa_transactions', (select count(*) from public.mpesa_transactions where tenant_id = k_tenant),
    'payslip_emails', (select count(*) from public.payslip_emails where tenant_id = k_tenant),
    'bulk_email_recipients', (select count(*) from public.bulk_email_recipients where tenant_id = k_tenant),
    'notification_email_deliveries', (select count(*) from public.notification_email_deliveries where tenant_id = k_tenant),
    'sms_logs', (select count(*) from public.sms_logs where tenant_id = k_tenant))`;

const quote = (value) => {
  const json = JSON.stringify(value);
  if (json.includes('$baraka_json$')) throw new PlanError('The data contains the SQL quote tag');
  return `$baraka_json$${json}$baraka_json$::jsonb`;
};
const ending = (trial) => (trial ? '-- TRIAL: nothing is kept\nrollback;' : 'commit;');

export function buildSql(plan, payroll, { trial = false } = {}) {
  const data = {
    ...plan,
    months: plan.months.map(({ employees, ...m }) => ({ ...m, payslips: payroll.find((p) => p.period === m.period).payslips })),
  };
  const colList = Object.keys(payroll[0].payslips[0]).filter((c) => c !== 'run_id').map((c) => `"${c}"`).join(', ');
  return `-- ${SEED_TAG}: ${COMPANY} staff and 2026 history for HR company ${HR_TENANT}.
-- From the snapshot taken ${plan.taken_at}. ${trial ? 'TRIAL: rolls back at the end.' : 'Commits at the end.'}
-- Run with: psql -X -v ON_ERROR_STOP=1 -f <this file>. It stops, changing nothing, if anything is not as planned.
begin;
do $baraka$
declare
  k_tenant constant uuid := '${HR_TENANT}';
  v constant jsonb := ${quote(data)};
  v_company public.tenants;
  v_emp public.employees;
  vx jsonb;
  vm jsonb;
  v_id uuid;
  v_hq uuid;
  v_run uuid;
  v_type record;
  v_days numeric;
  v_balance uuid;
  v_rows integer;
  v_queues jsonb;
  v_notifications_before bigint;
  n_attendance integer; n_balances integer := 0; n_payslips integer := 0; n_notifications integer; n_events integer;
begin${guard}
  if v_company.status <> 'active' then
    raise exception '${SEED_TAG}: HR company % is %; nothing done', k_tenant, v_company.status;
  end if;
  if exists (select 1 from public.employees e join jsonb_array_elements(v -> 'employees') x on e.id = (x ->> 'id')::uuid) then
    raise exception '${SEED_TAG}: already seeded (reset first to seed again); nothing done';
  end if;
  if exists (select 1 from public.employees e join jsonb_array_elements(v -> 'employees') x
             on lower(btrim(concat_ws(' ', e."First Name", e."Last Name"))) = lower(x ->> 'name') where e.tenant_id = k_tenant) then
    raise exception '${SEED_TAG}: someone with a seeded name is already in the company; nothing done';
  end if;
  if exists (select 1 from public.payroll_runs r where r.tenant_id = k_tenant) then
    raise exception '${SEED_TAG}: the company already has payroll; nothing done';
  end if;
  if exists (select 1 from public.company_pay_items i where i.tenant_id = k_tenant and i.active) then
    raise exception '${SEED_TAG}: the company has standard pay items; nothing done';
  end if;
  for vm in select value from jsonb_array_elements(v -> 'months') loop
    if public.statutory_rates_for(k_tenant, public.pay_period_last_day(vm ->> 'period'), 'Kenya') || '{"per_diem_rate": 0}' is distinct from vm -> 'rates' then
      raise exception '${SEED_TAG}: the statutory rates for % changed since the snapshot; take a new one. Nothing done', vm ->> 'period';
    end if;
  end loop;
  v_queues := ${queues};
  select coalesce(max(id), 0) into v_notifications_before from public.hr_notifications;

  -- 1. branches (HR's own default branch is the head office), departments, job titles
  v_hq := public.ensure_default_branch(k_tenant);
  if (select b.country from public.branches b where b.id = v_hq) <> 'Kenya' then
    raise exception '${SEED_TAG}: the default branch is not in Kenya; nothing done';
  end if;
  update public.branches b set city = v #>> '{head_office,city}', address = v #>> '{head_office,address}',
    latitude = (v #>> '{head_office,latitude}')::float8, longitude = (v #>> '{head_office,longitude}')::float8
  where b.id = v_hq and b.city is null and b.address is null and b.latitude is null;
  insert into public.branches (id, tenant_id, name, country, city, address, latitude, longitude, is_default)
  select (x ->> 'id')::uuid, k_tenant, x ->> 'name', 'Kenya', x ->> 'city', x ->> 'address', (x ->> 'latitude')::float8, (x ->> 'longitude')::float8, false
  from jsonb_array_elements(v -> 'branches') x;
  insert into public.departments (id, tenant_id, name)
  select (x ->> 'id')::uuid, k_tenant, x ->> 'name' from jsonb_array_elements(v -> 'departments') x
  on conflict (tenant_id, lower(btrim(name))) do nothing;
  insert into public.job_titles (id, tenant_id, name, department_id)
  select (x ->> 'id')::uuid, k_tenant, x ->> 'name',
         (select d.id from public.departments d where d.tenant_id = k_tenant and lower(btrim(d.name)) = lower(x ->> 'department'))
  from jsonb_array_elements(v -> 'titles') x
  where not exists (select 1 from public.job_titles j where j.tenant_id = k_tenant and public.job_title_key(j.name) = public.job_title_key(x ->> 'name'));

  -- 2. the employees (HR gives them their employee and payroll numbers), managers first
  for vx in select value from jsonb_array_elements(v -> 'employees') loop
    insert into public.employees (id, tenant_id, "First Name", "Last Name", "Personal Email", "Gender", "Job Title", department_id, branch_id,
      "Employee Type", "Start Date", "Contract Start Date", notice_days, "Basic Salary", house_allowance, travel_allowance,
      "Type of Identification", "ID Number", "Tax PIN", "SHIF Number", "NSSF Number", kra_employee_type, kra_residency,
      payment_method, "Bank", bank_code, "Bank Branch", branch_code, "Account Number", account_number_name,
      "Country", nationality, "Status", worker_kind, pay_basis, pay_frequency,
      onboarding_status, onboarding_submitted_at, onboarding_reviewed_at)
    values ((vx ->> 'id')::uuid, k_tenant, vx ->> 'first', vx ->> 'last', vx ->> 'email', vx ->> 'gender', vx ->> 'title',
      (select d.id from public.departments d where d.tenant_id = k_tenant and lower(btrim(d.name)) = lower(vx ->> 'department')),
      coalesce((select (b ->> 'id')::uuid from jsonb_array_elements(v -> 'branches') b where b ->> 'code' = vx ->> 'branch'), v_hq),
      'Permanent', vx ->> 'start_date', vx ->> 'start_date', (vx ->> 'notice_days')::integer, (vx ->> 'basic')::numeric,
      (vx ->> 'house')::numeric, (vx ->> 'travel')::numeric,
      'National ID', vx ->> 'id_number', vx ->> 'tax_pin', vx ->> 'shif', vx ->> 'nssf', 'Primary Employee', 'Resident',
      'Bank Transfer', vx ->> 'bank', vx ->> 'bank_code', vx ->> 'bank_branch', vx ->> 'branch_code', vx ->> 'account', vx ->> 'name',
      'Kenya', 'Kenyan', 'Active', 'employee', 'salary', 'monthly',
      'approved', (vx ->> 'start_date')::date - 7, (vx ->> 'start_date')::date - 5);

    -- the payslips were worked out from exactly this: stop if a trigger made it anything else
    select * into v_emp from public.employees where id = (vx ->> 'id')::uuid;
    if v_emp."Basic Salary" is distinct from (vx ->> 'basic')::numeric or v_emp.house_allowance is distinct from (vx ->> 'house')::numeric
       or v_emp.travel_allowance is distinct from (vx ->> 'travel')::numeric or coalesce(v_emp.other_cash_allowances, 0) <> 0
       or v_emp."Tax PIN" is distinct from vx ->> 'tax_pin' or v_emp."NSSF Number" is distinct from vx ->> 'nssf'
       or v_emp."SHIF Number" is distinct from vx ->> 'shif' or v_emp.onboarding_status <> 'approved'
       or v_emp."Job Level" is distinct from vx ->> 'department' or coalesce(btrim(v_emp."Employee Number"), '') = ''
       or v_emp."Work Email" is not null or v_emp."Date of Birth" is not null
       or coalesce(v_emp."Mobile Number", v_emp."Work Mobile", v_emp."Personal Mobile") is not null then
      raise exception '${SEED_TAG}: % did not end up as planned; nothing done', vx ->> 'name';
    end if;
    insert into public.notification_preferences (employee_id, tenant_id, email, email_level, event_emails, birthday_emails)
    values (v_emp.id, k_tenant, false, 'off', false, false)
    on conflict (employee_id) do update set email = false, email_level = 'off', event_emails = false, birthday_emails = false, updated_at = now();
    insert into public.employee_onboarding_reviews (tenant_id, employee_id, action, comment, actor, created_at)
    values (k_tenant, v_emp.id, 'approved', 'Records completed from the staff files', null, (vx ->> 'start_date')::date - 5);
  end loop;
  -- the manager is who approves their leave; HR reads the approver by name
  update public.employees e set reports_to_id = (x ->> 'manager_id')::uuid, "Leave Approver" = x ->> 'manager'
  from jsonb_array_elements(v -> 'employees') x where e.id = (x ->> 'id')::uuid and x ->> 'manager_id' is not null;
  update public.departments d set head_employee_id = (x ->> 'head_id')::uuid
  from jsonb_array_elements(v -> 'departments') x where d.id = (x ->> 'id')::uuid;

  -- 3. leave: the year's balances by HR's own rules, then the applications (approved ones take their days from them)
  if not exists (select 1 from public.leave_types lt where lt.tenant_id = k_tenant) then
    perform public.seed_default_leave_types(k_tenant);
  end if;
  for vx in select value from jsonb_array_elements(v -> 'employees') loop
    select * into v_emp from public.employees where id = (vx ->> 'id')::uuid;
    for v_type in
      select lt.id, cp.accrual_method, cp.days_allotted from public.leave_types lt
      join public.current_leave_policies cp on cp.leave_type_id = lt.id
      where lt.tenant_id = k_tenant and coalesce(lt.is_deductible, true) and cp.accrual_method in ('monthly_cumulative', 'annual')
    loop
      v_days := public.leave_seed_days(k_tenant, v_emp."Employee Number", v_type.accrual_method,
                  public.leave_entitlement(k_tenant, v_emp."Employee Number", v_type.id, v_type.days_allotted), ${YEAR});
      insert into public.leave_balances (tenant_id, employee_number, leave_type_id, year, month, accrued_days, used_days, carried_over_days, last_accrual_date)
      values (k_tenant, v_emp."Employee Number", v_type.id, ${YEAR}, 0, v_days, 0, 0, current_date)
      returning id into v_balance;
      insert into public.leave_balance_adjustments
        (tenant_id, leave_balance_id, change_type, delta_days, used_days_before, used_days_after, accrued_days_before, accrued_days_after, reason)
      values (k_tenant, v_balance, case when v_type.accrual_method = 'annual' then 'annual_reset' else 'monthly_accrual' end,
              v_days, 0, 0, 0, v_days, format('Year ${YEAR}: %s days by the leave policy', v_days));
      n_balances := n_balances + 1;
    end loop;
  end loop;
  for vx in select value from jsonb_array_elements(v -> 'leave') loop
    if not exists (select 1 from public.leave_types lt where lt.tenant_id = k_tenant and lt.name = vx ->> 'type') then
      raise exception '${SEED_TAG}: the company has no leave type called %; nothing done', vx ->> 'type';
    end if;
    select * into v_emp from public.employees where id = (vx ->> 'employee_id')::uuid;
    insert into public.leave_application (id, tenant_id, "Employee Number", name, "Office Branch", "Application Type", "Leave Type", type,
                                          "Start Date", "End Date", status, reason, time_added)
    values ((vx ->> 'id')::uuid, k_tenant, v_emp."Employee Number", vx ->> 'name', v_emp."Branch", 'Normal', vx ->> 'type', 'Full Day',
            vx ->> 'start', vx ->> 'end', vx ->> 'status', vx ->> 'reason', (vx ->> 'asked')::timestamptz);
    if not exists (select 1 from public.leave_application a where a.id = (vx ->> 'id')::uuid and a.days > 0) then
      raise exception '${SEED_TAG}: %''s leave from % has no working days; nothing done', vx ->> 'name', vx ->> 'start';
    end if;
  end loop;

  -- 4. attendance on the days each person works, by their own schedule: not on holidays or approved leave
  insert into public.attendance_settings (tenant_id, tracking_from) values (k_tenant, date '${ATTENDANCE_FROM}') on conflict (tenant_id) do nothing;
  insert into public.attendance_logs (tenant_id, employee_number, work_date, login_time, logout_time, source, place, created_at)
  select k_tenant, e."Employee Number", a.day,
         (a.day + s.start_time + make_interval(mins => (a.x ->> 2)::int)) at time zone 'Africa/Nairobi',
         (a.day + s.end_time + make_interval(mins => (a.x ->> 3)::int)) at time zone 'Africa/Nairobi', 'app', 'office',
         (a.day + s.start_time + make_interval(mins => (a.x ->> 2)::int)) at time zone 'Africa/Nairobi'
  from (select x, (x ->> 1)::date as day from jsonb_array_elements(v -> 'attendance') x) a
  join public.employees e on e.id = (a.x ->> 0)::uuid
  cross join lateral public.work_schedule_for(k_tenant, e."Employee Number") s
  where extract(isodow from a.day)::smallint = any (s.work_days) and not public.is_holiday(k_tenant, 'Kenya', a.day)
    and not exists (select 1 from public.leave_application l where l.tenant_id = k_tenant and l."Employee Number" = e."Employee Number"
                    and lower(l.status) = 'approved' and a.day between public.leave_parse_date(l."Start Date") and public.leave_parse_date(l."End Date"));
  get diagnostics n_attendance = row_count;
  -- nobody clocks in after the seed: dismissed in advance, or HR would email the admin "possible absences" every working day
  insert into public.leave_absence_dismissals (id, tenant_id, employee_number, start_date, end_date, reason, dismissed_by)
  select gen_random_uuid(), k_tenant, e."Employee Number", date '${QUIET_FROM}', date '${QUIET_TO}',
         'Demo company: attendance is only filled in up to ${ATTENDANCE_TO}', null
  from public.employees e join jsonb_array_elements(v -> 'employees') x on e.id = (x ->> 'id')::uuid;
  for v_rows in 0..5 loop
    if exists (select 1 from public.possible_absences_for(k_tenant, date '${ATTENDANCE_TO}' + 1 + v_rows * 60) p
               join public.employees e on e.tenant_id = k_tenant and e."Employee Number" = p.employee_number
               join jsonb_array_elements(v -> 'employees') x on e.id = (x ->> 'id')::uuid) then
      raise exception '${SEED_TAG}: HR would report possible absences for seeded staff on %; nothing done', date '${ATTENDANCE_TO}' + 1 + v_rows * 60;
    end if;
  end loop;

  -- 5. loan and salary advance requests, waiting for a decision (nothing is approved, so nothing is to be paid)
  perform set_config('figbloom.payment_record', 'on', true);
  for vx in select value from jsonb_array_elements(v -> 'loans') loop
    insert into public.employee_loans (id, tenant_id, employee_number, principal, months, start_period, status, reason)
    select (vx ->> 'id')::uuid, k_tenant, e."Employee Number", (vx ->> 'principal')::numeric, (vx ->> 'months')::integer, '2027-01', 'requested', vx ->> 'reason'
    from public.employees e where e.id = (vx ->> 'employee_id')::uuid;
  end loop;
  perform set_config('figbloom.payment_record', '', true);
  for vx in select value from jsonb_array_elements(v -> 'advances') loop
    insert into public.salary_advance (id, tenant_id, "Employee Number", "Full Name", "Office Branch", "Basic Salary", "Amount Requested",
                                       "Reason for Advance", status, time_added, last_updated)
    select (vx ->> 'id')::uuid, k_tenant, e."Employee Number", vx ->> 'who', e."Branch", e."Basic Salary"::text, (vx ->> 'amount')::numeric,
           vx ->> 'reason', 'Pending', (vx ->> 'asked')::timestamptz, (vx ->> 'asked')::timestamptz
    from public.employees e where e.id = (vx ->> 'employee_id')::uuid;
  end loop;

  -- 6. an open vacancy, not on the careers page, with applicants along its pipeline
  vx := v -> 'vacancy';
  insert into public.job_postings (id, tenant_id, job_title, department, location, job_type, job_level, description, requirements, responsibilities,
                                   salary_range, benefits, application_deadline, status, posted_by, posted_at, is_public)
  values ((vx ->> 'id')::uuid, k_tenant, vx ->> 'job_title', vx ->> 'department', vx ->> 'location', vx ->> 'job_type', vx ->> 'job_level',
          vx ->> 'description', vx ->> 'requirements', vx ->> 'responsibilities', vx ->> 'salary_range', vx ->> 'benefits',
          (vx ->> 'deadline')::date, 'open', 'HR', (vx ->> 'posted')::timestamptz, false);
  insert into public.job_applications (id, tenant_id, job_posting_id, first_name, last_name, email, status, current_stage_id, position, department,
                                       nationality, work_experience, expected_salary, applied_at, created_at)
  select (x ->> 'id')::uuid, k_tenant, (vx ->> 'id')::uuid, x ->> 'first', x ->> 'last', x ->> 'email', x ->> 'status',
         (select s.id from public.recruitment_stages s where s.tenant_id = k_tenant and s.job_posting_id = (vx ->> 'id')::uuid
          and (lower(s.name) = lower(x ->> 'stage') or (x ->> 'stage' = 'Rejected' and s.kind = 'rejected')) order by s.position limit 1),
         vx ->> 'job_title', vx ->> 'department', 'Kenyan', x ->> 'experience', x ->> 'expected', (x ->> 'applied')::timestamptz, (x ->> 'applied')::timestamptz
  from jsonb_array_elements(v -> 'applicants') x;

  -- 7. assets. HR queues an event about each for Figbloom Operations: deleted here, before the sender can see it
  insert into public.assets (id, tenant_id, asset_tag, asset_name, category, brand, model, status, condition, location, assigned_employee_id,
                             assigned_at, purchase_date, purchase_value)
  select (x ->> 'id')::uuid, k_tenant, x ->> 'tag', x ->> 'name', x ->> 'category', x ->> 'brand', x ->> 'model', x ->> 'status', x ->> 'condition',
         coalesce((select b ->> 'name' from jsonb_array_elements(v -> 'branches') b where b ->> 'code' = x ->> 'branch'),
                  (select b.name from public.branches b where b.id = v_hq)),
         (x ->> 'employee_id')::uuid, case when x ->> 'employee_id' is not null then (x ->> 'bought')::timestamptz end, (x ->> 'bought')::date, (x ->> 'value')::numeric
  from jsonb_array_elements(v -> 'assets') x;
  delete from public.platform_event_outbox o where o.tenant_id = k_tenant and o.event_type = 'hr.asset.upserted'
    and o.data ->> 'asset_id' in (select x ->> 'id' from jsonb_array_elements(v -> 'assets') x);
  get diagnostics n_events = row_count;

  -- 8. payroll: each run is a draft while its payslips go in; January to November are then recorded as paid on their
  --    dates. The approval effects only run when a run's country is updated, so none of them run here.
  for vm in select value from jsonb_array_elements(v -> 'months') loop
    v_run := (vm ->> 'id')::uuid;
    perform set_config('app.payroll_run_legacy', 'on', true);
    insert into public.payroll_runs (id, tenant_id, pay_period, status, notes, created_by, created_at, updated_at, approved_at, paid_at)
    values (v_run, k_tenant, vm ->> 'period', vm ->> 'status', '${SEED_NOTE}', null, (vm ->> 'created_at')::timestamptz,
            coalesce(vm ->> 'paid_at', vm ->> 'created_at')::timestamptz, (vm ->> 'approved_at')::timestamptz, (vm ->> 'paid_at')::timestamptz);
    insert into public.payroll_run_countries (tenant_id, run_id, country, currency, status, created_at)
    values (k_tenant, v_run, 'Kenya', 'KES', 'draft', (vm ->> 'created_at')::timestamptz);
    insert into public.payroll_run_rates (tenant_id, run_id, country, rates, calculated_by, calculated_at)
    values (k_tenant, v_run, 'Kenya', vm -> 'rates', null, (vm ->> 'created_at')::timestamptz);
    insert into public.salary_history (run_id, ${colList})
    select v_run, ${colList}
    from jsonb_populate_recordset(null::public.salary_history, (
      select jsonb_agg(p || jsonb_build_object('employee_id', e."Employee Number"))
      from jsonb_array_elements(vm -> 'payslips') p join public.employees e on e.id = (p ->> 'employee_id')::uuid));
    get diagnostics v_rows = row_count; n_payslips := n_payslips + v_rows;
    if v_rows <> jsonb_array_length(vm -> 'payslips')
       or exists (select 1 from public.salary_history h where h.run_id = v_run and (h.tenant_id <> k_tenant or h.country <> 'Kenya' or h.currency <> 'KES')) then
      raise exception '${SEED_TAG}: the payslips for % did not go in as planned; nothing done', vm ->> 'period';
    end if;
    if vm ->> 'status' = 'paid' then
      delete from public.payroll_run_countries c where c.run_id = v_run;
      insert into public.payroll_run_countries (tenant_id, run_id, country, currency, status, approved_at, paid_at, created_at, updated_at)
      values (k_tenant, v_run, 'Kenya', 'KES', 'paid', (vm ->> 'approved_at')::timestamptz, (vm ->> 'paid_at')::timestamptz,
              (vm ->> 'created_at')::timestamptz, (vm ->> 'paid_at')::timestamptz);
    end if;
    perform set_config('app.payroll_run_legacy', '', true);
    if (select r.status from public.payroll_runs r where r.id = v_run) is distinct from vm ->> 'status' then
      raise exception '${SEED_TAG}: payroll for % did not end up %; nothing done', vm ->> 'period', vm ->> 'status';
    end if;
  end loop;

  -- 9. nobody told, nothing queued
  delete from public.hr_notifications where tenant_id = k_tenant and id > v_notifications_before;
  get diagnostics n_notifications = row_count;
  if ${queues} is distinct from v_queues then
    raise exception '${SEED_TAG}: seeding queued something to send (before %, after %); nothing done', v_queues, ${queues};
  end if;

  raise notice '${SEED_TAG}: % employees, % payslips, % leave balances, % leave applications, % attendance days',
    jsonb_array_length(v -> 'employees'), n_payslips, n_balances, jsonb_array_length(v -> 'leave'), n_attendance;
  raise notice '${SEED_TAG}: removed before anyone could see them: % notifications, % asset events', n_notifications, n_events;
  raise notice '${SEED_TAG}: Grace Wanjiru is employee %', (select e."Employee Number" from public.employees e where e.id = '${idFor('employee', W)}');
end
$baraka$;
${ending(trial)}
`;
}

/** Removes what the seed made. What demo users did about seeded staff goes with the staff; the audit log stays. */
export function buildResetSql({ trial = false } = {}) {
  const ids = (kind, keys) => keys.map((k) => idFor(kind, k));
  const data = {
    employees: ids('employee', STAFF.map((s) => s[0])),
    runs: ids('payroll', PERIODS),
    assets: ids('asset', ASSETS.map((a) => a[0])),
    postings: [idFor('posting', VACANCY.job_title)],
    departments: ids('department', Object.keys(DEPARTMENTS)),
    titles: ids('title', [...new Set(STAFF.map((s) => s[1]))]),
    branches: ids('branch', Object.keys(BRANCHES).filter((c) => BRANCHES[c].name)),
  };
  const list = (key) => `(select x::uuid from jsonb_array_elements_text(v -> '${key}') x)`;
  return `-- ${SEED_TAG} reset: removes the seeded staff, payroll and records from HR company ${HR_TENANT}. ${trial ? 'TRIAL: rolls back.' : 'Commits.'}
-- Run with: psql -X -v ON_ERROR_STOP=1 -f <this file>
begin;
do $baraka$
declare
  k_tenant constant uuid := '${HR_TENANT}';
  v constant jsonb := ${quote(data)};
  v_company public.tenants;
  v_numbers text[];
  v_notifications_before bigint;
  v_other text;
  v_run uuid;
  t record;
begin${guard}
  select array_agg(e."Employee Number") into v_numbers from public.employees e where e.tenant_id = k_tenant and e.id in ${list('employees')};
  if v_numbers is null then
    raise exception '${SEED_TAG}: nothing seeded here; nothing done';
  end if;
  -- work done since that the seed can't take away with it
  select string_agg(distinct h.pay_period, ', ') into v_other from public.salary_history h
  where h.tenant_id = k_tenant and h.employee_id = any (v_numbers) and (h.run_id is null or h.run_id not in ${list('runs')});
  if v_other is not null then
    raise exception '${SEED_TAG}: payroll run since the seed includes seeded staff (%); delete it in HR first. Nothing done', v_other;
  end if;
  if exists (select 1 from public.payroll_payments p where p.run_id in ${list('runs')}) then
    raise exception '${SEED_TAG}: payments were recorded on a seeded payroll month; remove them first. Nothing done';
  end if;
  select string_agg(e."Employee Number", ', ') into v_other from public.employees e
  where e.tenant_id = k_tenant and e.id not in ${list('employees')} and (e.branch_id in ${list('branches')} or e.department_id in ${list('departments')});
  if v_other is not null then
    raise exception '${SEED_TAG}: employees added since (%) are in a seeded branch or department; move them first. Nothing done', v_other;
  end if;
  select coalesce(max(id), 0) into v_notifications_before from public.hr_notifications;

  -- payroll: back to a draft without the approval effects, then its payslips, then the run
  for v_run in select r.id from public.payroll_runs r where r.tenant_id = k_tenant and r.id in ${list('runs')} loop
    perform set_config('app.payroll_run_legacy', 'on', true);
    delete from public.payroll_run_countries c where c.run_id = v_run;
    perform set_config('app.payroll_run_legacy', '', true);
    insert into public.payroll_run_countries (tenant_id, run_id, country, currency, status) values (k_tenant, v_run, 'Kenya', 'KES', 'draft');
    delete from public.salary_history h where h.run_id = v_run;
    delete from public.payroll_runs r where r.id = v_run;
  end loop;

  delete from public.assets a where a.tenant_id = k_tenant and a.id in ${list('assets')};
  delete from public.job_postings j where j.tenant_id = k_tenant and j.id in ${list('postings')};
  delete from public.leave_application a where a.tenant_id = k_tenant and a."Employee Number" = any (v_numbers);
  delete from public.employee_loans l where l.tenant_id = k_tenant and l.employee_number = any (v_numbers);
  delete from public.salary_advance l where l.tenant_id = k_tenant and l."Employee Number" = any (v_numbers);
  delete from public.approval_requests r where r.tenant_id = k_tenant and r.requester_employee_number = any (v_numbers);
  -- whatever else HR keeps by employee number (balances, attendance, statuses, notifications ...), except the audit log
  for t in
    select c.table_name, c.column_name from information_schema.columns c
    join information_schema.tables b on b.table_schema = c.table_schema and b.table_name = c.table_name and b.table_type = 'BASE TABLE'
    where c.table_schema = 'public' and c.column_name in ('employee_number', 'Employee Number') and c.data_type = 'text'
      and c.table_name not in ('employees', 'audit_log')
      and exists (select 1 from information_schema.columns x where x.table_schema = 'public' and x.table_name = c.table_name and x.column_name = 'tenant_id')
    order by c.table_name
  loop
    execute format('delete from public.%I where tenant_id = $1 and %I = any ($2)', t.table_name, t.column_name) using k_tenant, v_numbers;
  end loop;
  delete from public.employees e where e.tenant_id = k_tenant and e.id in ${list('employees')};

  delete from public.job_titles j where j.tenant_id = k_tenant and j.id in ${list('titles')}
    and not exists (select 1 from public.employees e where e.job_title_id = j.id);
  delete from public.departments d where d.tenant_id = k_tenant and d.id in ${list('departments')};
  delete from public.branches b where b.tenant_id = k_tenant and b.id in ${list('branches')};
  update public.branches b set city = null, address = null, latitude = null, longitude = null
  where b.tenant_id = k_tenant and b.is_default and b.address = '${BRANCHES.HQ.address}';
  if not exists (select 1 from public.employees e where e.tenant_id = k_tenant) then
    delete from public.attendance_settings s where s.tenant_id = k_tenant and s.tracking_from = date '${ATTENDANCE_FROM}';
  end if;

  delete from public.hr_notifications where tenant_id = k_tenant and id > v_notifications_before;
  delete from public.platform_event_outbox o where o.tenant_id = k_tenant and o.created_at >= now() and o.event_type in ('hr.asset.deleted', 'hr.asset.upserted')
    and o.data ->> 'asset_id' in (select jsonb_array_elements_text(v -> 'assets'));
  if exists (select 1 from public.platform_event_outbox o where o.tenant_id = k_tenant and o.created_at >= now()) then
    raise exception '${SEED_TAG}: resetting queued a platform event; nothing done';
  end if;
  raise notice '${SEED_TAG}: removed % seeded employees and their records', cardinality(v_numbers);
end
$baraka$;
${ending(trial)}
`;
}

// ---------------------------------------------------------------------------------------------
// 6. the report and the command line
// ---------------------------------------------------------------------------------------------
const money = (n) => Math.round(n).toLocaleString('en-KE');
const total = (rows, key) => rows.reduce((s, x) => s + Number(x[key] || 0), 0);
export function formatReport(plan, payroll) {
  const count = (status) => plan.leave.filter((l) => l.status.toLowerCase() === status).length;
  const line = (label, rows) => `  ${label}: ${String(rows.length).padStart(3)} payslips  gross ${money(total(rows, 'gross_pay'))}  PAYE ${money(total(rows, 'paye_tax'))}`
    + `  SHIF ${money(total(rows, 'nhif_deduction'))}  NSSF ${money(total(rows, 'nssf_deduction'))}  housing levy ${money(total(rows, 'housing_levy'))}  net ${money(total(rows, 'net_pay'))}`;
  return [
    `${SEED_TAG}: ${COMPANY}, HR company ${HR_TENANT}, snapshot ${plan.taken_at}`,
    `  employees ${plan.employees.length} (${plan.others} already there, left alone), branches ${plan.branches.length} + the head office, departments ${plan.departments.length}, job titles ${plan.titles.length}`,
    `  leave applications ${plan.leave.length}: ${count('approved')} approved, ${count('pending')} waiting, ${count('rejected')} rejected${plan.makesLeaveTypes ? " (HR's standard leave types are added first)" : ''}`,
    `  attendance ${ATTENDANCE_FROM} to ${ATTENDANCE_TO} on each person's working days; none after that`,
    `  loan requests ${plan.loans.length}, salary advance requests ${plan.advances.length}, vacancy 1 with ${plan.applicants.length} applicants, assets ${plan.assets.length}`,
    '  payroll (KES):',
    ...payroll.map((p) => line(`  ${p.period} ${plan.months.find((m) => m.period === p.period).status.padEnd(5)}`, p.payslips)),
    line(`  ${YEAR}  total`, payroll.flatMap((p) => p.payslips)),
  ].join('\n');
}

const USAGE = `Usage:
  node scripts/seed-baraka-hr.mjs --snapshot-sql                                     print the read-only snapshot query
  node scripts/seed-baraka-hr.mjs --snapshot <file.json> [--dry-run]                 print what would be done
  node scripts/seed-baraka-hr.mjs --snapshot <file.json> --apply [--trial] --out <file.sql>
  node scripts/seed-baraka-hr.mjs --reset [--trial] --out <file.sql>`;

export function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (argv[i + 1] === undefined) throw new PlanError(`${a} needs a value\n${USAGE}`);
      return argv[++i];
    };
    if (a === '--snapshot-sql') args.snapshotSql = true;
    else if (a === '--snapshot') args.snapshot = next();
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--apply') args.apply = true;
    else if (a === '--reset') args.reset = true;
    else if (a === '--trial') args.trial = true;
    else if (a === '--out') args.out = next();
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new PlanError(`Unknown option ${a}\n${USAGE}`);
  }
  if ((args.apply || args.reset) && !args.out) throw new PlanError(`Give --out <file.sql>\n${USAGE}`);
  if (args.apply && (args.reset || args.dryRun)) throw new PlanError(`Choose one of --dry-run, --apply and --reset\n${USAGE}`);
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return void console.log(USAGE);
  if (args.snapshotSql) return void process.stdout.write(SNAPSHOT_SQL);
  const write = (sql) => {
    writeFileSync(args.out, sql);
    console.log(`\nWrote ${args.out}${args.trial ? ' (TRIAL: it rolls back)' : ''}. Run it with: psql -X -v ON_ERROR_STOP=1 -f ${args.out}`);
  };
  if (args.reset) return write(buildResetSql({ trial: args.trial }));
  if (!args.snapshot) throw new PlanError(USAGE);
  const plan = buildPlan(readSnapshot(args.snapshot));
  const payroll = computePayslips(plan, await loadPayrollEngine());
  console.log(formatReport(plan, payroll));
  if (!args.apply) return void console.log('\nDry run: nothing written.');
  write(buildSql(plan, payroll, { trial: args.trial }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof PlanError ? `${SEED_TAG}: ${err.message}` : err);
    process.exit(1);
  });
}
