// @vitest-environment node
//
// HR -> Operations company assets (20261214100000, ERP/HR_OPERATIONS_ASSETS_CONTRACT.md sections 2 and 3): the
// trigger queues hr.asset.upserted / hr.asset.deleted with the whole asset, bumps the version, sends nothing for a
// company without a platform tenant or while ASSET_EVENTS_ENABLED is off; the backfills queue every asset once.
import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { asUser, bootLiveDb } from './db';

const A = '00000000-0000-0000-0000-000000000001';
const B = '00000000-0000-0000-0000-0000000000b2';
const PT = '7a1c2a4e-3b7d-4c1e-9a55-2d8f0e7b9caa';
const HR = '00000000-0000-0000-0000-00000000e101';

let db: PGlite;
const rows = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
type Ev = { event_type: string; dedupe_key: string; data: Record<string, unknown> };
const events = (tenant = A) =>
  rows<Ev>(`select event_type, dedupe_key, data from platform_event_outbox where tenant_id = $1 and event_type like 'hr.asset.%' order by created_at, dedupe_key`, [tenant]);
const clear = () => db.exec(`delete from platform_event_outbox where event_type like 'hr.asset.%'`);
let e1: string;

beforeAll(async () => {
  db = await bootLiveDb();
  await db.exec(`
    update tenants set platform_tenant_id = '${PT}' where id = '${A}';
    insert into tenants (id, name, slug) values ('${B}', 'Other Co', 'other-co');
    insert into auth.users (id, email) values ('${HR}', 'hr@a.co');
    insert into user_profiles (user_id, email, role, tenant_id) values ('${HR}', 'hr@a.co', 'HR', '${A}');
    insert into role_permissions (role_name, permissions, tenant_id) values ('HR', array['asset'], '${A}');
    insert into employees ("Employee Number", "First Name", "Middle Name", "Last Name", "Work Email", tenant_id) values
      ('E1', 'Esther', 'W', 'One', 'esther@a.co', '${A}'),
      ('E2', 'Eric', null, 'Two', 'eric@a.co', '${A}'),
      ('X1', 'Xena', null, 'Other', 'x1@b.co', '${B}');
  `);
  e1 = (await rows<{ id: string }>(`select id from employees where "Employee Number" = 'E1' and tenant_id = '${A}'`))[0].id;
}, 120000);

describe('the switch', () => {
  it('is off by default: changes queue nothing', async () => {
    await db.exec(`insert into assets (asset_name, tenant_id) values ('Before switch', '${A}')`);
    expect(await events()).toEqual([]);
    expect((await rows(`select asset_events_enabled from platform_settings`))[0]).toEqual({ asset_events_enabled: false });
  });

  it('only the service role can turn it on', async () => {
    await expect(asUser(db, HR, () => db.exec(`select set_asset_events_settings(true)`))).rejects.toThrow(/permission denied/);
    await db.exec(`select set_asset_events_settings(true, 'https://hr-staging.figbloom.org/')`);
    expect((await rows(`select asset_events_enabled, hr_site_url from platform_settings`))[0])
      .toEqual({ asset_events_enabled: true, hr_site_url: 'https://hr-staging.figbloom.org' });
  });
});

describe('hr.asset.upserted / hr.asset.deleted', () => {
  let id: string;

  it('an insert by a user (through row-level security) queues the whole asset, version 1', async () => {
    await clear();
    id = await asUser(db, HR, async () => (await rows<{ id: string }>(
      `insert into assets (asset_name, asset_tag, category, brand, model, serial_number, status, condition, location,
         purchase_date, warranty_expiry, purchase_value, assigned_employee_id)
       values ('Laptop', 'LT-1', 'IT', 'Dell', 'XPS 13', 'SN1', 'assigned', 'good', 'Nairobi', '2026-01-15', '2028-01-15', 123456.70, $1)
       returning id`, [e1]))[0].id);
    const [a] = await rows<{ assigned_to: string; version: number; assigned_at: string | null }>(`select assigned_to, version, assigned_at from assets where id = $1`, [id]);
    expect(a.assigned_to).toBe('Esther One (E1)');
    expect(Number(a.version)).toBe(1);
    expect(a.assigned_at).not.toBeNull();
    const ev = await events();
    expect(ev).toHaveLength(1);
    expect(ev[0].event_type).toBe('hr.asset.upserted');
    expect(ev[0].dedupe_key).toBe(`${id}:1`);
    expect(ev[0].data).toEqual({
      asset_id: id, version: 1, asset_tag: 'LT-1', name: 'Laptop', category: 'IT', brand: 'Dell', model: 'XPS 13',
      serial_number: 'SN1', status: 'assigned', condition: 'good', location: 'Nairobi', purchase_date: '2026-01-15',
      warranty_expiry: '2028-01-15', purchase_cost: '123456.70', currency: 'KES',
      holder: { employee_id: e1, employee_number: 'E1', full_name: 'Esther W One', email: 'esther@a.co', assigned_at: expect.any(String) },
      hr_url: `https://hr-staging.figbloom.org/asset?asset=${id}`,
    });
    expect(typeof ev[0].data.purchase_cost).toBe('string');
  });

  it('an update bumps the version (whatever the client sends) and queues the asset again; returning it clears the holder', async () => {
    await clear();
    await asUser(db, HR, () => db.exec(`update assets set version = 99, assigned_employee_id = null, assigned_to = null, status = 'available' where id = '${id}'`));
    const ev = await events();
    expect(ev.map((e) => e.dedupe_key)).toEqual([`${id}:2`]);
    expect(ev[0].data).toMatchObject({ version: 2, status: 'available', holder: null });
    expect((await rows(`select assigned_at from assets where id = $1`, [id]))[0]).toEqual({ assigned_at: null });
  });

  it('refuses an employee of another company', async () => {
    const x1 = (await rows<{ id: string }>(`select id from employees where "Employee Number" = 'X1'`))[0].id;
    await expect(db.query(`update assets set assigned_employee_id = $1 where id = $2`, [x1, id])).rejects.toThrow(/not in this company/);
  });

  it('a legacy free-text holder: the employee named in "(...)" when there is one, else the text alone', async () => {
    await clear();
    await db.exec(`update assets set assigned_to = 'Eric Two (E2)' where id = '${id}'`);
    await db.exec(`update assets set assigned_to = 'Front desk (shared)' where id = '${id}'`);
    const ev = await events();
    expect(ev[0].data.holder).toMatchObject({ employee_number: 'E2', full_name: 'Eric Two', email: 'eric@a.co' });
    expect(ev[1].data.holder).toMatchObject({ employee_id: null, employee_number: null, full_name: 'Front desk', email: null });
    expect(ev[1].data).toMatchObject({ version: 4, purchase_cost: '123456.70' });
  });

  it('a delete queues hr.asset.deleted with the next version', async () => {
    await clear();
    await asUser(db, HR, () => db.exec(`delete from assets where id = '${id}'`));
    expect(await events()).toEqual([{ event_type: 'hr.asset.deleted', dedupe_key: id, data: { asset_id: id, version: 5 } }]);
  });

  it('a company without a platform tenant queues nothing', async () => {
    await clear();
    await db.exec(`insert into assets (asset_name, tenant_id) values ('Elsewhere', '${B}')`);
    await db.exec(`update assets set status = 'lost' where tenant_id = '${B}'`);
    expect(await events(B)).toEqual([]);
  });

  it('users still cannot read or write the outbox', async () => {
    await expect(asUser(db, HR, () => db.exec(`select * from platform_event_outbox`))).rejects.toThrow(/permission denied/);
  });
});

describe('backfills', () => {
  it('platform_operations_enabled queues every asset of the company once per event; a repeat queues nothing', async () => {
    await clear();
    const count = Number((await rows<{ n: number }>(`select count(*) n from assets where tenant_id = '${A}'`))[0].n);
    expect(count).toBeGreaterThan(0);
    const [r] = await rows<{ tenant_id: string; queued: number }>(`select * from platform_operations_enabled($1, 'evt-1')`, [PT]);
    expect(r).toEqual({ tenant_id: A, queued: count });
    expect((await rows<{ tenant_id: string; queued: number }>(`select * from platform_operations_enabled($1, 'evt-1')`, [PT]))[0].queued).toBe(0);
    const ev = await events();
    expect(ev).toHaveLength(count);
    expect(ev.every((e) => e.event_type === 'hr.asset.upserted' && e.dedupe_key.startsWith('backfill:module:evt-1:'))).toBe(true);
  });

  it('an unknown platform tenant: no company, nothing queued', async () => {
    expect((await rows(`select * from platform_operations_enabled($1, 'evt-2')`, ['9a1c2a4e-3b7d-4c1e-9a55-2d8f0e7b9c00']))[0])
      .toEqual({ tenant_id: null, queued: 0 });
  });

  it('platform_backfill_assets (go-live) covers linked companies only and is safe to run twice', async () => {
    await clear();
    const first = await rows<{ tenant_id: string; queued: number }>(`select * from platform_backfill_assets()`);
    expect(first.map((r) => r.tenant_id)).toEqual([A]);
    expect(first[0].queued).toBeGreaterThan(0);
    expect((await rows<{ queued: number }>(`select * from platform_backfill_assets('${A}')`))[0].queued).toBe(0);
  });

  it('while the switch is off a backfill queues nothing; it is service role only', async () => {
    await clear();
    await db.exec(`select set_asset_events_settings(false)`);
    expect((await rows<{ queued: number }>(`select * from platform_operations_enabled($1, 'evt-3')`, [PT]))[0].queued).toBe(0);
    expect((await rows(`select hr_site_url from platform_settings`))[0]).toEqual({ hr_site_url: 'https://hr-staging.figbloom.org' });
    await expect(asUser(db, HR, () => db.exec(`select platform_backfill_assets()`))).rejects.toThrow(/permission denied/);
  });
});
