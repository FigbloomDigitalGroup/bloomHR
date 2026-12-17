// @vitest-environment node
//
// HR's figures for the ERP portal's Reports page (hr_reports.js): series_key exactly as contract v2 section 2 (its
// worked example and example fixtures), the months in Nairobi, payroll cost hidden below 5 people paid, the contract v2
// document, revisions (a changed figure is revision n+1 superseding the last, an unchanged one is not sent, a pending
// one is sent again as it is), batches of at most 100, the platform's 400/403/409 answers, the backfill script and the
// nightly route (secret, switch).
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-key';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- observations and fake rows are read deeply in assertions
type Row = Record<string, any>;
let R: typeof import('../hr_reports.js');
let script: typeof import('../scripts/backfill-hr-reports.mjs');
let PlatformError: new (status: number, code: string, message: string, details?: unknown) => Error;

const PT = '7a1c2a4e-3b7d-4c1e-9a55-2d8f0e7b9c10';
const PT2 = '9b2d3c4e-5f60-4718-8a9b-0c1d2e3f4a5b';
const HR1 = '11111111-1111-4111-8111-111111111111';
const HR2 = '22222222-2222-4222-8222-222222222222';
const HR3 = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-12-17T23:00:00Z'); // 02:00 on 18 December in Nairobi

beforeAll(async () => {
  R = await import('../hr_reports.js');
  script = await import('../scripts/backfill-hr-reports.mjs');
  PlatformError = (await import('../platform_client.js')).PlatformError as never;
});

describe('series_key (contract v2 section 2)', () => {
  const example = (over: Row = {}) => ({
    tenant_id: '3f2b8c1e-6a4d-4c0e-9d57-1b2a3c4d5e6f',
    product: 'operations',
    module: 'stock',
    metric: { key: 'ops.stock.days_of_cover', version: 1 },
    scope: { level: 'company', id: 'kenya-hq' },
    period: { from: '2026-11-01', to: '2026-11-30', granularity: 'month' },
    dimensions: { warehouse: 'nairobi', category: 'fuel' },
    ...over,
  });

  it("matches the README's worked example", () => {
    expect(R.canonicalString(example())).toBe(
      '3f2b8c1e-6a4d-4c0e-9d57-1b2a3c4d5e6f|operations|stock|ops.stock.days_of_cover|1|company:kenya-hq|2026-11-01/2026-11-30/month|category=fuel,warehouse=nairobi'
    );
    expect(R.seriesKey(example())).toBe('378be99ac14bb3a8a2d76e0371cf3b6d8cdb593ce0342880208de01a1896a6ea');
  });

  it("matches the example fixtures' keys (examples/v2/valid-*.json)", () => {
    const one = { dimensions: { warehouse: 'nairobi' } };
    expect(R.seriesKey(example(one))).toBe('f0ed508b3029d368c2bcf1b2034167efed0e6c82730bf3601ee7bbd9e83f7a78'); // valid-measured
    expect(R.seriesKey(example({ ...one, metric: { key: 'ops.stock.value_on_hand', version: 1 } }))).toBe(
      'c4c2fb96cbdab151a8934905f763fe093d6b037885cb3eb999a9008237b9daf9' // valid-money
    );
    expect(R.seriesKey(example({ ...one, metric: { key: 'ops.stock.units_on_hand', version: 1 } }))).toBe(
      'cd622b5fec3519f9166ad09f7bef5b252bc93fa559b8f94221d24525d9553a5f' // valid-correction-revision-1/2, valid-withdrawn
    );
  });

  it('lower-cases the tenant, writes "tenant:" at tenant level, ends with "|" without dimensions, escapes free text', () => {
    const o = R.seriesOf(R.METRICS.headcount, PT.toUpperCase(), { from: '2026-11-01', to: '2026-11-30', closed: true });
    expect(R.canonicalString(o)).toBe(`${PT}|hr|people|hr.people.headcount|1|tenant:|2026-11-01/2026-11-30/month|`);
    expect(R.canonicalString(example({ scope: { level: 'site', id: 'a|b,c=d\\e' }, dimensions: {} }))).toContain('|site:a\\|b\\,c\\=d\\\\e|');
  });

  it('is the same for every revision, closed or not', () => {
    const month = { from: '2026-11-01', to: '2026-11-30' };
    expect(R.seriesKey(R.seriesOf(R.METRICS.payrollCost, PT, { ...month, closed: false }))).toBe(
      R.seriesKey(R.seriesOf(R.METRICS.payrollCost, PT, { ...month, closed: true }))
    );
  });
});

describe('the months (Africa/Nairobi)', () => {
  it('sends the previous month and the current one, as at today', () => {
    expect(R.nairobiDate(NOW)).toBe('2026-12-18');
    expect(R.dailyMonths(NOW, 10)).toEqual([
      { from: '2026-11-01', to: '2026-11-30', asAt: '2026-11-30', closed: true },
      { from: '2026-12-01', to: '2026-12-31', asAt: '2026-12-18', closed: false },
    ]);
    // before the close day the previous month is still provisional
    expect(R.dailyMonths(new Date('2027-01-05T00:00:00Z'), 10)[0]).toEqual({ from: '2026-12-01', to: '2026-12-31', asAt: '2026-12-31', closed: false });
    // a leap February
    expect(R.monthOf('2028-03-15', -1)).toEqual({ from: '2028-02-01', to: '2028-02-29' });
  });

  it('backfills the months before those, oldest first, closed, at most 24 in all', () => {
    const m = R.backfillMonths(NOW, 24);
    expect(m).toHaveLength(23);
    expect(m[0]).toEqual({ from: '2024-12-01', to: '2024-12-31', asAt: '2024-12-31', closed: true });
    expect(m[22]).toEqual({ from: '2026-10-01', to: '2026-10-31', asAt: '2026-10-31', closed: true });
    expect(R.backfillMonths(NOW, 99)).toHaveLength(23);
    expect(R.backfillMonths(NOW, 1)).toHaveLength(0);
  });

  it('reads the close day setting', () => {
    expect(R.closeDay({})).toBe(10);
    expect(R.closeDay({ HR_REPORTS_CLOSE_DAY: '5' })).toBe(5);
    expect(R.closeDay({ HR_REPORTS_CLOSE_DAY: '31' })).toBe(10);
  });
});

const figures = (over: Row = {}) => R.tidyFigures({ headcount: 12, currency: 'KES', paid_people: 12, payroll_cost: 1234567.5, payslips: 12, other_currency_people: 0, ...over });

describe('the figures', () => {
  it('hides payroll cost below 5 people paid, never sends it as a value', () => {
    const four = R.figureOf(R.METRICS.payrollCost, figures({ paid_people: 4 }), true);
    expect(four).toMatchObject({ value_state: 'insufficient_data', observations: 4, currency: 'KES' });
    expect(four).not.toHaveProperty('value');
    const one = R.figureOf(R.METRICS.payrollCost, figures({ paid_people: 1 }), false);
    expect(one.value_state).toBe('insufficient_data');
    const five = R.figureOf(R.METRICS.payrollCost, figures({ paid_people: 5 }), true);
    expect(five).toMatchObject({ value_state: 'measured', value: '1234567.50', observations: 5 });
  });

  it('says missing when no payroll was approved, unknown when all pay is in another currency, partial when some is', () => {
    expect(R.figureOf(R.METRICS.payrollCost, figures({ paid_people: 0, payroll_cost: 0 }), false).value_state).toBe('missing');
    expect(R.figureOf(R.METRICS.payrollCost, figures({ paid_people: 0, other_currency_people: 7 }), false).value_state).toBe('unknown');
    const partial = R.figureOf(R.METRICS.payrollCost, figures({ other_currency_people: 2 }), true);
    expect(partial.quality.status).toBe('partial');
    expect(partial.quality.issues.map((i) => i.code)).toEqual(['CURRENCY_MIXED']);
  });

  it('counts headcount, provisional until closed', () => {
    expect(R.figureOf(R.METRICS.headcount, figures(), false)).toMatchObject({ value_state: 'measured', value: '12', observations: 12, quality: { status: 'provisional' } });
    expect(R.figureOf(R.METRICS.headcount, figures({ headcount: 0 }), true)).toMatchObject({ value: '0', quality: { status: 'complete' } });
  });

  it('builds a contract v2 document with totals only', () => {
    const month = { from: '2026-11-01', to: '2026-11-30', asAt: '2026-11-30', closed: true };
    const cost = R.buildObservation({ metric: R.METRICS.payrollCost, platformTenantId: PT, month, figure: R.figureOf(R.METRICS.payrollCost, figures(), true), now: NOW });
    expect(cost).toMatchObject({
      schema: 'figbloom.metric-observation.v2', revision: 1, status: 'active', tenant_id: PT, scope: { level: 'tenant' },
      product: 'hr', module: 'payroll', metric: { key: 'hr.payroll.cost', version: 1 }, calculation_version: '1.0.0',
      period: { from: '2026-11-01', to: '2026-11-30', granularity: 'month', timezone: 'Africa/Nairobi', closed: true },
      observed_at: '2026-12-17T23:00:00Z', computed_at: '2026-12-17T23:00:00Z', value_state: 'measured', value: '1234567.50',
      unit: 'money', currency: 'KES', observations: 12, sensitivity: 'personal', data_quality: { status: 'complete', issues: [] },
      publication: { visibility: 'tenant', retention_days: 730 }, report_group: 'payroll',
    });
    expect(cost.observation_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(cost.series_key).toBe(R.seriesKey(R.seriesOf(R.METRICS.payrollCost, PT, month)));
    expect(cost).not.toHaveProperty('supersedes');
    expect(cost).not.toHaveProperty('dimensions');
    const head = R.buildObservation({ metric: R.METRICS.headcount, platformTenantId: PT, month, figure: R.figureOf(R.METRICS.headcount, figures(), true), revision: 2, supersedes: cost.observation_id });
    expect(head).toMatchObject({ unit: 'count', sensitivity: 'operational', report_group: 'people', publication: { visibility: 'cross_product' }, supersedes: cost.observation_id });
    expect(head).not.toHaveProperty('currency');
    // the only fields: contract v2's, and report_group
    const allowed = ['schema', 'observation_id', 'series_key', 'revision', 'supersedes', 'status', 'tenant_id', 'scope', 'product', 'module', 'metric',
      'calculation_version', 'period', 'observed_at', 'computed_at', 'value_state', 'value', 'unit', 'currency', 'observations', 'sensitivity',
      'source', 'provenance', 'data_quality', 'publication', 'report_group'];
    for (const o of [cost, head]) expect(Object.keys(o).filter((k) => !allowed.includes(k))).toEqual([]);
  });
});

// ---- a store and platform in memory

let figuresBy: Map<string, Row>;
let rows: Row[];
let companies: Row[];
const key = (t: string, m: string) => `${t}|${m}`;
const store = {
  linkedCompanies: async () => companies.filter((c) => c.platform_tenant_id),
  company: async (id: string) => companies.find((c) => c.id === id) ?? null,
  figures: async (t: string, m: string) => figuresBy.get(key(t, m)) ?? { headcount: 0, currency: 'KES', paid_people: 0, payroll_cost: 0, payslips: 0, other_currency_people: 0 },
  head: async (k: string) => rows.filter((r) => r.series_key === k && r.status !== 'refused').sort((a, b) => b.revision - a.revision)[0] ?? null,
  insertPending: async (r: Row) => {
    if (rows.some((x) => x.series_key === r.series_key && x.revision === r.revision && x.status !== 'refused')) throw new Error('duplicate key');
    rows.push({ ...r });
  },
  markSent: async (ids: string[]) => rows.filter((r) => ids.includes(r.observation_id)).forEach((r) => (r.status = 'sent')),
  markRefused: async (id: string, e: string) => rows.filter((r) => r.observation_id === id).forEach((r) => Object.assign(r, { status: 'refused', last_error: e })),
  markFailed: async (list: Row[], e: string) =>
    rows.filter((r) => list.some((x) => x.observation_id === r.observation_id)).forEach((r) => Object.assign(r, { attempts: (r.attempts ?? 0) + 1, last_error: e })),
};
let calls: { path: string; observations: Row[] }[];
let answer: (observations: Row[], call: number) => unknown;
const platform = {
  configured: () => true,
  call: async (_m: string, path: string, body: { observations: Row[] }) => {
    calls.push({ path, observations: body.observations });
    const r = answer(body.observations, calls.length);
    if (r instanceof Error) throw r;
    return r;
  },
};
const ok = () => ({ stored: 1, duplicates: 0, results: [] });
const quiet = { error: () => {} };
const daily = () => R.dailyMonths(NOW, 10);

beforeEach(() => {
  figuresBy = new Map([
    [key(HR1, '2026-11-01'), { headcount: 40, currency: 'KES', paid_people: 38, payroll_cost: 3200000, payslips: 38, other_currency_people: 0 }],
    [key(HR1, '2026-12-01'), { headcount: 41, currency: 'KES', paid_people: 0, payroll_cost: 0, payslips: 0, other_currency_people: 0 }],
    [key(HR2, '2026-11-01'), { headcount: 3, currency: 'KES', paid_people: 3, payroll_cost: 150000, payslips: 3, other_currency_people: 0 }],
  ]);
  rows = [];
  companies = [
    { id: HR1, platform_tenant_id: PT, status: 'active' },
    { id: HR2, platform_tenant_id: PT2, status: 'active' },
    { id: HR3, platform_tenant_id: null, status: 'active' },
  ];
  calls = [];
  answer = ok;
});

describe('publishing', () => {
  it('sends each linked company its figures in one batch, skipping companies not linked', async () => {
    const t = await R.publishAll({ store, platform, months: daily, now: NOW, log: quiet });
    expect(t).toMatchObject({ companies: 2, new: 8, sent: 8, unchanged: 0, refused: 0, failed: 0 });
    expect(calls.map((c) => c.path)).toEqual(['/reports/observations', '/reports/observations']);
    const [one, two] = calls.map((c) => c.observations);
    expect(one.every((o) => o.tenant_id === PT)).toBe(true);
    expect(two.every((o) => o.tenant_id === PT2)).toBe(true);
    // HR2 paid 3 people: hidden
    const cost = two.find((o) => o.metric.key === 'hr.payroll.cost' && o.period.from === '2026-11-01')!;
    expect(cost.value_state).toBe('insufficient_data');
    expect(cost).not.toHaveProperty('value');
    expect(rows.every((r) => r.status === 'sent')).toBe(true);
    // no names, ids or free text: only the company, the period and totals
    expect(JSON.stringify(calls)).not.toMatch(new RegExp(`${HR1}|${HR2}`));
  });

  it("doesn't send an unchanged figure again, and sends a changed one as the next revision", async () => {
    await R.publishAll({ store, platform, months: daily, now: NOW, log: quiet });
    calls = [];
    expect(await R.publishAll({ store, platform, months: daily, now: NOW, log: quiet })).toMatchObject({ new: 0, sent: 0, unchanged: 8 });
    expect(calls).toHaveLength(0);

    figuresBy.get(key(HR1, '2026-12-01'))!.headcount = 42;
    const before = rows.find((r) => r.metric_key === 'hr.people.headcount' && r.period_from === '2026-12-01' && r.tenant_id === HR1)!;
    expect(await R.publishAll({ store, platform, months: daily, now: NOW, log: quiet })).toMatchObject({ new: 1, sent: 1, unchanged: 7 });
    expect(calls).toHaveLength(1);
    const [o] = calls[0].observations;
    expect(o).toMatchObject({ revision: 2, supersedes: before.observation_id, series_key: before.series_key, value: '42' });
    expect(o.observation_id).not.toBe(before.observation_id);
  });

  it('closes the previous month as a new revision', async () => {
    const early = () => R.dailyMonths(new Date('2026-12-05T00:00:00Z'), 10);
    await R.publishAll({ store, platform, months: early, now: NOW, log: quiet });
    calls = [];
    await R.publishAll({ store, platform, months: daily, now: NOW, log: quiet });
    // November: closed now (both figures of both companies); December: unchanged except it is "as at" a later day
    const closed = calls.flatMap((c) => c.observations).filter((o) => o.period.from === '2026-11-01');
    expect(closed).toHaveLength(4);
    expect(closed.every((o) => o.revision === 2 && o.period.closed && o.data_quality.status === 'complete')).toBe(true);
  });

  it('sends a pending observation again exactly as it was, never a second revision 1', async () => {
    answer = () => new PlatformError(502, 'platform_unavailable', 'down');
    const t = await R.publishAll({ store, platform, months: daily, now: NOW, log: quiet });
    expect(t).toMatchObject({ sent: 0, failed: 8 });
    const first = calls.map((c) => c.observations);
    expect(rows.every((r) => r.status === 'pending' && r.attempts === 1)).toBe(true);

    answer = ok;
    calls = [];
    figuresBy.get(key(HR1, '2026-12-01'))!.headcount = 99; // changed meanwhile: goes out after the pending one is stored
    expect(await R.publishAll({ store, platform, months: daily, now: new Date('2026-12-18T23:00:00Z'), log: quiet })).toMatchObject({ resend: 8, new: 0, sent: 8 });
    expect(calls.map((c) => c.observations)).toEqual(first);
    expect(rows).toHaveLength(8);
    expect(await R.publishAll({ store, platform, months: daily, now: NOW, log: quiet })).toMatchObject({ new: 1, sent: 1 });
  });

  it('sends at most 100 observations per request', async () => {
    const company = companies[0];
    const many = Array.from({ length: 230 }, (_, i) => ({ observation_id: `id-${i}`, document: { i }, attempts: 0 }));
    const r = await R.sendCompany({ company, rows: many, store, platform, log: quiet });
    expect(calls.map((c) => c.observations.length)).toEqual([100, 100, 30]);
    expect(r.sent).toBe(230);
  });

  it('on 400 marks the observations it names refused and sends the rest once more', async () => {
    answer = (obs, n) =>
      n === 1
        ? new PlatformError(400, 'invalid_request', 'Some observations break the contract', {
            rejected: [{ index: 1, observation_id: obs[1].observation_id, errors: [{ path: 'value', message: 'must be a decimal string' }] }],
          })
        : ok();
    const t = await R.publishAll({ store, platform, months: daily, now: NOW, tenant: HR1, log: quiet });
    expect(t).toMatchObject({ refused: 1, sent: 3 });
    expect(calls.map((c) => c.observations.length)).toEqual([4, 3]);
    const refused = rows.filter((r) => r.status === 'refused');
    expect(refused).toHaveLength(1);
    expect(refused[0].last_error).toMatch(/^400 invalid_request: value: must be a decimal string/);
    // the next night it is built again as revision 1 (a refused one holds no number)
    calls = [];
    answer = ok;
    expect(await R.publishAll({ store, platform, months: daily, now: NOW, tenant: HR1, log: quiet })).toMatchObject({ new: 1, sent: 1 });
    expect(calls[0].observations[0].revision).toBe(1);
  });

  it('on 409 marks the conflicting observation refused and goes on', async () => {
    answer = (obs, n) =>
      n === 1
        ? new PlatformError(409, 'observation_conflict', 'conflict', { conflicts: [{ index: 0, observation_id: obs[0].observation_id, reason: 'another observation is already stored for this series_key and revision' }] })
        : ok();
    const t = await R.publishAll({ store, platform, months: daily, now: NOW, tenant: HR1, log: quiet });
    expect(t).toMatchObject({ refused: 1, sent: 3 });
    expect(rows.find((r) => r.status === 'refused')!.last_error).toMatch(/^409 observation_conflict: another observation/);
  });

  it('a 400 or 409 that names nothing, or a second refusal, leaves the batch pending: nothing loops', async () => {
    answer = (obs) => new PlatformError(409, 'observation_conflict', 'conflict', { conflicts: [{ index: 0, observation_id: obs[0].observation_id, reason: 'x' }] });
    const t = await R.publishAll({ store, platform, months: daily, now: NOW, tenant: HR1, log: quiet });
    expect(calls).toHaveLength(2);
    expect(t).toMatchObject({ refused: 1, failed: 3 });
    calls = [];
    answer = () => new PlatformError(400, 'invalid_request', 'bad');
    await R.publishAll({ store, platform, months: daily, now: NOW, tenant: HR1, log: quiet });
    expect(calls).toHaveLength(1);
  });

  it('on 403 (not linked) logs, leaves it pending and goes on with the next company', async () => {
    const errors: string[] = [];
    answer = (obs) => (obs[0].tenant_id === PT ? new PlatformError(403, 'forbidden', 'Not allowed to send figures for these companies or products') : ok());
    const t = await R.publishAll({ store, platform, months: daily, now: NOW, log: { error: (...a: unknown[]) => errors.push(a.join(' ')) } });
    expect(t).toMatchObject({ companies: 2, notLinked: 1, failed: 4, sent: 4 });
    expect(rows.filter((r) => r.tenant_id === HR1).every((r) => r.status === 'pending')).toBe(true);
    expect(errors.join('\n')).toMatch(/not accepted \(403 forbidden\)/);
  });

  it('stops when HR is not connected to the platform at all', async () => {
    answer = () => new PlatformError(503, 'platform_not_connected', 'not connected');
    await expect(R.publishAll({ store, platform, months: daily, now: NOW, log: quiet })).rejects.toThrow(/not connected/);
    expect(calls).toHaveLength(1);
  });
});

describe('the backfill script', () => {
  it('parses its options', () => {
    expect(script.parseArgs([])).toMatchObject({ apply: false, months: 24, tenant: null, error: null });
    expect(script.parseArgs(['--apply', '--months', '6', '--tenant', HR1])).toMatchObject({ apply: true, months: 6, tenant: HR1 });
    expect(script.parseArgs(['--months', '25']).error).toMatch(/1 to 24/);
    expect(script.parseArgs(['--tenant', 'x']).error).toMatch(/UUID/);
  });

  it('is a dry run by default, then sends the past months closed, leaving out the months before the first figures', async () => {
    figuresBy.set(key(HR1, '2026-09-01'), { headcount: 30, currency: 'KES', paid_people: 30, payroll_cost: 2000000, payslips: 30, other_currency_people: 0 });
    figuresBy.set(key(HR1, '2026-10-01'), { headcount: 35, currency: 'KES', paid_people: 35, payroll_cost: 2500000, payslips: 35, other_currency_people: 0 });
    const lines: string[] = [];
    const dry = await script.run({ apply: false, tenant: HR1, months: 24, store, platform, reports: R, now: NOW, log: (l: string) => lines.push(l) });
    expect(calls).toHaveLength(0);
    expect(rows).toHaveLength(0);
    // September, October (closed), November, December
    expect(dry.new).toBe(8);
    expect(lines.join('\n')).not.toMatch(/2000000|3200000/);

    const sent = await script.run({ apply: true, tenant: HR1, months: 24, store, platform, reports: R, now: NOW, log: () => {} });
    expect(sent).toMatchObject({ sent: 8, failed: 0 });
    const obs = calls.flatMap((c) => c.observations);
    expect(obs.filter((o) => ['2026-09-01', '2026-10-01'].includes(o.period.from)).every((o) => o.period.closed && o.data_quality.status === 'complete')).toBe(true);
    expect(Math.min(...obs.map((o) => Date.parse(o.period.from)))).toBe(Date.parse('2026-09-01'));

    // running it again sends nothing
    calls = [];
    expect(await script.run({ apply: true, tenant: HR1, months: 24, store, platform, reports: R, now: NOW, log: () => {} })).toMatchObject({ sent: 0, unchanged: 8 });
  });
});

describe('POST /api/platform/reports/publish', () => {
  let server: http.Server;
  let base: string;
  const SECRET = 'c'.repeat(40);
  beforeAll(async () => {
    const app = express();
    app.use('/api/platform/reports', R.createReportsRouter({ store: store as never, platform, now: () => NOW }));
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());
  const publish = (secret: string | null = SECRET) =>
    fetch(`${base}/api/platform/reports/publish`, { method: 'POST', headers: secret ? { 'x-cron-secret': secret } : {} });

  it('needs the cron secret and the switch on', async () => {
    process.env.PLATFORM_OUTBOX_CRON_SECRET = SECRET;
    delete process.env.HR_REPORTS_PUBLISH_ENABLED;
    expect((await publish(null)).status).toBe(403);
    expect((await publish('wrong')).status).toBe(403);
    const off = await publish();
    expect(off.status).toBe(503);
    expect((await off.json()).error.code).toBe('reports_off');
    expect(calls).toHaveLength(0);
  });

  it('publishes the nightly months when on', async () => {
    process.env.PLATFORM_OUTBOX_CRON_SECRET = SECRET;
    process.env.HR_REPORTS_PUBLISH_ENABLED = 'on';
    const r = await publish();
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, companies: 2, sent: 8 });
    expect(new Set(calls.flatMap((c) => c.observations.map((o) => o.period.from)))).toEqual(new Set(['2026-11-01', '2026-12-01']));
    delete process.env.HR_REPORTS_PUBLISH_ENABLED;
  });
});
