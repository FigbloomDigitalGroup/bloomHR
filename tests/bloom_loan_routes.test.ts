// @vitest-environment node
//
// Bloom Loan's API and HR's events for it (bloom_loan_routes.js, docs/BLOOM_LOAN_API.md): the API key and its scopes,
// strict checking, idempotency, the database's refusals as answers, and the signed outbox. The database is a fake
// store here (its functions are tested on a real schema in supabase/tests/bloom_loan.test.ts); the webhook is a fake
// fetch.
import crypto from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-key';

const CRON = 'cron-secret-0123456789abcdefghijklmnopqrstuv';
const HOOK_SECRET = 'bloom-hook-secret-0123456789abcdef';
const CO = '00000000-0000-0000-0000-000000000001';
const LOAN = '11111111-2222-4333-8444-555555555555';
const PREFIX = 'abcdef012345';
const KEY = `blk_${PREFIX}_${'7'.repeat(64)}`;
const READ_PREFIX = '0123456789ab';
const READ_KEY = `blk_${READ_PREFIX}_${'5'.repeat(64)}`;
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

type Row = Record<string, any>;
let mod: typeof import('../bloom_loan_routes.js');

const db = {
  keys: new Map<string, Row>(),
  calls: [] as Row[],
  kept: new Map<string, Row>(),
  decisions: [] as Row[],
  disbursements: [] as Row[],
  outbox: [] as Row[],
  finished: [] as unknown[][],
  fail: null as null | Error,
};
const dbError = (code: string, message: string) => Object.assign(new Error(message), { code });
const store = {
  findKey: async (prefix: string) => db.keys.get(prefix) ?? null,
  findCall: async (tenant: string, key: string) => db.kept.get(`${tenant}:${key}`) ?? null,
  logCall: async (c: Row) => {
    db.calls.push(c);
    if (c.idempotencyKey && !db.kept.has(`${c.tenantId}:${c.idempotencyKey}`)) {
      db.kept.set(`${c.tenantId}:${c.idempotencyKey}`, { request_hash: c.requestHash, status_code: c.status, response: c.response });
    }
  },
  getLoan: async (tenant: string, loan: string) => {
    if (loan !== LOAN || tenant !== CO) throw mod.apiErrorFromDb(dbError('P0002', 'No such loan in this company'));
    return { loan_id: LOAN, status: 'requested', signed_form_path: `${CO}/${LOAN}/signed-x.pdf` };
  },
  staffLoans: async (_tenant: string, employee: string) => ({ employee: { employee_number: employee }, loans: [], repeat: { eligible: false } }),
  decide: async (_tenant: string, loan: string, body: Row) => {
    if (db.fail) throw db.fail;
    db.decisions.push(body);
    return { loan_id: loan, status: body.decision, signed_form_path: null };
  },
  disbursed: async (_tenant: string, loan: string, body: Row) => {
    if (db.fail) throw db.fail;
    db.disbursements.push(body);
    return { loan_id: loan, status: 'disbursed', signed_form_path: null };
  },
  formPath: async () => `${CO}/${LOAN}/signed-x.pdf`,
  signedFormUrl: async (path: string, seconds: number) => `https://storage.example/${path}?expires=${seconds}`,
  claimEvents: async (limit: number) => db.outbox.splice(0, limit),
  finishEvent: async (...args: unknown[]) => {
    db.finished.push(args);
    return args[1] ? 'sent' : args[3] ? 'pending' : 'failed';
  },
};

let server: Server;
let base: string;
beforeAll(async () => {
  mod = await import('../bloom_loan_routes.js');
  const express = (await import('express')).default;
  const app = express();
  app.use('/api/loans/v1', mod.createBloomLoanApiRouter({ store: store as never }));
  app.use('/api/loans/bloom/outbox', mod.createBloomLoanOutboxRouter({ store: store as never, fetchFn: (async () => new Response('', { status: 200 })) as never }));
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server?.close());

beforeEach(() => {
  process.env.BLOOM_LOAN_ENABLED = 'true';
  process.env.PLATFORM_OUTBOX_CRON_SECRET = CRON;
  db.keys.clear();
  db.keys.set(PREFIX, { id: 'key-1', tenant_id: CO, key_hash: sha(KEY), scopes: ['loans:decide', 'loans:read'], revoked: false });
  db.keys.set(READ_PREFIX, { id: 'key-2', tenant_id: CO, key_hash: sha(READ_KEY), scopes: ['loans:read'], revoked: false });
  db.calls = [];
  db.kept.clear();
  db.decisions = [];
  db.disbursements = [];
  db.outbox = [];
  db.finished = [];
  db.fail = null;
});

const call = (method: string, path: string, { key = KEY, body, headers = {} }: { key?: string | null; body?: unknown; headers?: Record<string, string> } = {}) =>
  fetch(`${base}/api/loans/v1${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
const approve = { decision: 'approved', approved_amount: 10000, rate: 12, months: 6, idempotency_key: 'decide-0001' };

describe('the API key', () => {
  it('is required, checked against its hash, and refused once revoked', async () => {
    expect((await call('GET', `/${LOAN}`, { key: null })).status).toBe(401);
    expect((await call('GET', `/${LOAN}`, { key: `blk_${PREFIX}_${'8'.repeat(64)}` })).status).toBe(401);
    expect((await call('GET', `/${LOAN}`, { key: 'not-a-key' })).status).toBe(401);
    expect((await call('GET', `/${LOAN}`)).status).toBe(200);
    db.keys.get(PREFIX)!.revoked = true;
    expect((await call('GET', `/${LOAN}`)).status).toBe(401);
  });

  it('is answered 503 while Bloom Loan is switched off', async () => {
    process.env.BLOOM_LOAN_ENABLED = 'false';
    const res = await call('GET', `/${LOAN}`);
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe('not_enabled');
  });

  it('limits what it may do to its scopes', async () => {
    expect((await call('GET', `/${LOAN}`, { key: READ_KEY })).status).toBe(200);
    const res = await call('POST', `/${LOAN}/decision`, { key: READ_KEY, body: approve });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('insufficient_scope');
    expect(db.decisions).toHaveLength(0);
  });
});

describe('reading', () => {
  it('gives the loan with a signed form link, never the storage path; unknown loans are 404', async () => {
    const body = await (await call('GET', `/${LOAN}`)).json();
    expect(body.signed_form_path).toBeUndefined();
    expect(body.signed_form_url).toMatch(/^https:\/\/storage\.example\/.*signed-x\.pdf\?expires=3600$/);
    expect(body.signed_form_url_expires_in).toBe(3600);
    expect((await call('GET', '/not-a-uuid')).status).toBe(404);
    const res = await call('GET', '/99999999-2222-4333-8444-555555555555');
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe('not_found');
    expect(db.calls.map((c) => c.status)).toEqual([200, 404, 404]);
  });

  it('gives a person’s loans', async () => {
    const res = await call('GET', '/staff/E1/loans');
    expect(res.status).toBe(200);
    expect((await res.json()).employee.employee_number).toBe('E1');
  });
});

describe('deciding', () => {
  it('needs an idempotency key', async () => {
    const { idempotency_key: _k, ...rest } = approve;
    const res = await call('POST', `/${LOAN}/decision`, { body: rest });
    expect(res.status).toBe(422);
    expect((await res.json()).error.details.field).toBe('idempotency_key');
  });

  it('checks every field strictly', async () => {
    const bad = async (body: Row, field: string) => {
      const res = await call('POST', `/${LOAN}/decision`, { body: { ...body, idempotency_key: `k-${crypto.randomUUID()}` } });
      expect(res.status).toBe(422);
      expect((await res.json()).error.details?.field).toBe(field);
    };
    await bad({ ...approve, decision: 'maybe' }, 'decision');
    await bad({ ...approve, approved_amount: '10000' }, 'approved_amount');
    await bad({ ...approve, approved_amount: 10.123 }, 'approved_amount');
    await bad({ ...approve, rate: 101 }, 'rate');
    await bad({ ...approve, months: 2.5 }, 'months');
    await bad({ ...approve, start_period: '2026-13' }, 'start_period');
    await bad({ ...approve, disbursed_at: '2026-12-01' }, 'disbursed_at');
    await bad({ ...approve, disbursed_at: '2026-12-01T10:00:00Z' }, 'disbursement_ref');
    await bad({ ...approve, schedule: [{ period: '2027-01', payment: 1, principal: 1, interest: 0 }] }, 'schedule');
    await bad({ ...approve, surprise: true }, 'surprise');
    await bad({ decision: 'rejected' }, 'reason');
    await bad({ decision: 'rejected', reason: 'no', approved_amount: 5 }, 'approved_amount');
    const res = await call('POST', `/${LOAN}/decision`, { body: '{not json' });
    expect(res.status).toBe(422);
    expect(db.decisions).toHaveLength(0);
  });

  it('applies a decision once: the same key and request replay the answer, a different request is a 409', async () => {
    const first = await call('POST', `/${LOAN}/decision`, { body: approve });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ status: 'approved' });
    expect(db.decisions).toEqual([{ decision: 'approved', approved_amount: 10000, rate: 12, months: 6 }]);
    // the key may come as the header instead; key order doesn't matter
    const again = await call('POST', `/${LOAN}/decision`, {
      body: { months: 6, rate: 12, approved_amount: 10000, decision: 'approved' }, headers: { 'Idempotency-Key': 'decide-0001' },
    });
    expect(again.status).toBe(200);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(db.decisions).toHaveLength(1);
    const other = await call('POST', `/${LOAN}/decision`, { body: { ...approve, approved_amount: 9000 } });
    expect(other.status).toBe(409);
    expect((await other.json()).error.code).toBe('idempotency_conflict');
  });

  it('passes on the database’s refusals, and keeps none of them against the key', async () => {
    db.fail = mod.apiErrorFromDb(dbError('23514', 'The repayment of KES 2,000.00 a month would leave the borrower less than the minimum take-home pay'));
    let res = await call('POST', `/${LOAN}/decision`, { body: approve });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toMatchObject({ code: 'hr_rule', message: expect.stringMatching(/minimum take-home/) });
    db.fail = mod.apiErrorFromDb(dbError('55000', 'The loan is rejected and can’t be approved'));
    res = await call('POST', `/${LOAN}/decision`, { body: approve });
    expect(res.status).toBe(409);
    db.fail = new Error('connection reset');
    res = await call('POST', `/${LOAN}/decision`, { body: approve });
    expect(res.status).toBe(500);
    db.fail = null;
    res = await call('POST', `/${LOAN}/decision`, { body: approve });
    expect(res.status).toBe(200);
    expect(db.calls.map((c) => [c.status, c.idempotencyKey])).toEqual([[422, null], [409, null], [500, null], [200, 'decide-0001']]);
  });

  it('records the payout', async () => {
    const res = await call('POST', `/${LOAN}/disbursement`, {
      body: { disbursement_ref: 'MPESA-QX1', disbursed_at: '2026-12-18T09:30:00+03:00', idempotency_key: 'pay-000001' },
    });
    expect(res.status).toBe(200);
    expect(db.disbursements).toEqual([{ disbursement_ref: 'MPESA-QX1', disbursed_at: '2026-12-18T09:30:00+03:00' }]);
    expect((await call('POST', `/${LOAN}/disbursement`, { body: { idempotency_key: 'pay-000002' } })).status).toBe(422);
  });
});

describe('the outbox', () => {
  const event = (over: Row = {}) => ({
    id: crypto.randomUUID(), tenant_id: CO, loan_id: LOAN, event_type: 'loan.requested', dedupe_key: LOAN,
    data: { loan_id: LOAN, kind: 'new' }, occurred_at: '2026-12-18T08:00:00Z', attempts: 1, ...over,
  });
  const env = { BLOOM_LOAN_WEBHOOK_URL: 'https://bloom.example/hooks/hr', BLOOM_LOAN_WEBHOOK_SECRET: HOOK_SECRET };

  it('signs each event over the timestamp and the raw body, with a link to the signed form', async () => {
    const sent: { url: string; init: RequestInit }[] = [];
    db.outbox.push(event());
    const counts = await mod.flushOutbox({
      store: store as never, env, now: () => Date.parse('2026-12-18T08:00:05Z'),
      fetchFn: (async (url: string, init: RequestInit) => { sent.push({ url, init }); return new Response('ok', { status: 202 }); }) as never,
    });
    expect(counts).toEqual({ sent: 1, retrying: 0, failed: 0 });
    const { url, init } = sent[0];
    expect(url).toBe(env.BLOOM_LOAN_WEBHOOK_URL);
    const h = init.headers as Record<string, string>;
    const raw = String(init.body);
    expect(h['X-Bloom-Timestamp']).toBe(String(Date.parse('2026-12-18T08:00:05Z') / 1000));
    const expected = `sha256=${crypto.createHmac('sha256', HOOK_SECRET).update(`${h['X-Bloom-Timestamp']}.${raw}`).digest('hex')}`;
    expect(h['X-Bloom-Signature']).toBe(expected);
    expect(h['Idempotency-Key']).toBe(h['X-Bloom-Event-Id']);
    const body = JSON.parse(raw);
    expect(body).toMatchObject({ type: 'loan.requested', company_id: CO, data: { loan_id: LOAN, signed_form_url_expires_in: 3600 } });
    expect(body.data.signed_form_url).toMatch(/signed-x\.pdf/);
    expect(db.finished[0]).toEqual([body.id, true, null, true, 202]);
  });

  it('retries server errors and timeouts, fails other refusals for good, and treats 409 as delivered', async () => {
    db.outbox.push(event(), event(), event(), event(), event());
    const answers = [503, 429, 400, 409];
    let n = 0;
    const counts = await mod.flushOutbox({
      store: store as never, env,
      fetchFn: (async () => {
        const status = answers[n++];
        if (!status) throw new Error('timeout');
        return new Response('nope', { status });
      }) as never,
    });
    expect(counts).toEqual({ sent: 1, retrying: 3, failed: 1 });
    expect(db.finished.map((f) => [f[1], f[3], f[4]])).toEqual([[false, true, 503], [false, true, 429], [false, false, 400], [true, true, 409], [false, true, null]]);
  });

  it('uses a company’s own webhook when it has one, and sends nothing without one', async () => {
    expect(mod.webhookFor(CO, { ...env, BLOOM_LOAN_COMPANY_WEBHOOKS: JSON.stringify({ [CO]: { url: 'https://co.example/h', secret: 's3' } }) }))
      .toEqual({ url: 'https://co.example/h', secret: 's3' });
    expect(mod.webhookFor(CO, {})).toBeNull();
    expect(mod.webhookFor(CO, { BLOOM_LOAN_WEBHOOK_URL: 'http://bloom.example/h', BLOOM_LOAN_WEBHOOK_SECRET: 'x' })).toBeNull();
    db.outbox.push(event());
    expect(await mod.flushOutbox({ store: store as never, env: {}, fetchFn: (async () => { throw new Error('not called'); }) as never }))
      .toEqual({ sent: 0, retrying: 1, failed: 0 });
  });

  it('is flushed only with the cron secret', async () => {
    const flush = (secret: string) => fetch(`${base}/api/loans/bloom/outbox/flush`, { method: 'POST', headers: { 'x-cron-secret': secret } });
    expect((await flush('wrong')).status).toBe(403);
    expect((await flush(CRON)).status).toBe(200);
  });
});
