// @vitest-environment node
//
// Holding uploads back until they are scanned (20261216100000_upload_safety.sql). A new file is queued as it is
// stored; until the scan passes it, only its uploader can open it, even for people the bucket's own policies let in.
// A blocked file is closed to everyone, an older file stays open while it waits, and only the service can run the
// queue. Storage's own enforcement of the type and size limits is Supabase's; the limits themselves are compared with
// the app's in tests/upload_rules.test.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { asAnon, asUser, bootLiveDb } from './db';

const UPLOADER = '00000000-0000-0000-0000-00000000fa01';
const HR = '00000000-0000-0000-0000-00000000fa02';

const MIGRATION = readFileSync(join(__dirname, '..', 'migrations', '20261216100000_upload_safety.sql'), 'utf8');

let db: PGlite;

const as = <T = Record<string, unknown>>(user: string, sql: string, params: unknown[] = []) =>
  asUser(db, user, async () => (await db.query<T>(sql, params)).rows);
const visible = async (user: string, name: string) =>
  (await as(user, `select 1 from storage.objects where bucket_id = 'documents' and name = $1`, [name])).length === 1;
const scan = async (name: string) =>
  (await db.query<{ status: string; gate: boolean; generation: number; attempts: number; owner: string | null }>(
    `select status, gate, generation, attempts, owner from file_scans where bucket_id = 'documents' and object_name = $1`,
    [name]
  )).rows[0];
const upload = (user: string, name: string) => as(user, `insert into storage.objects (bucket_id, name) values ('documents', $1)`, [name]);
const finish = async (name: string, status: string, generation?: number) =>
  (await db.query<{ done: boolean }>(`select finish_file_scan('documents', $1, $2, $3, 'test') as done`, [
    name,
    generation ?? (await scan(name)).generation,
    status,
  ])).rows[0].done;
const fails = async (p: Promise<unknown>) => {
  try {
    await p;
    return '';
  } catch (e) {
    return (e as Error).message;
  }
};

beforeAll(async () => {
  db = await bootLiveDb();
  // the test database has no storage schema: add a stand-in with a file already stored, and a policy that lets every
  // signed-in person into the documents bucket, then run the migration again (it must be safe to) so its trigger,
  // policies and limits are made on it
  await db.exec(`
    create schema storage;
    create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    insert into storage.buckets (id, name, public) values ('documents', 'documents', false), ('company-logo', 'company-logo', true);
    create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text,
      owner uuid default auth.uid(), metadata jsonb);
    alter table storage.objects enable row level security;
    grant usage on schema storage to anon, authenticated;
    grant all on storage.objects to anon, authenticated;
    create policy test_documents on storage.objects for all to authenticated
      using (bucket_id = 'documents') with check (bucket_id = 'documents');
    insert into storage.objects (bucket_id, name, owner) values ('documents', 'old/contract.pdf', null);
  `);
  await db.exec(MIGRATION);
  await db.exec('reset search_path');
  await db.exec(`insert into auth.users (id, email) values ('${UPLOADER}', 'up@a.co'), ('${HR}', 'hr@a.co')`);
}, 120000);

describe('bucket limits', () => {
  it('limits each bucket to its types and size, and makes a private quarantine', async () => {
    const { rows } = await db.query<{ id: string; public: boolean; file_size_limit: number; allowed_mime_types: string[] }>(
      `select id, public, file_size_limit, allowed_mime_types from storage.buckets order by id`
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(Number(byId['company-logo'].file_size_limit)).toBe(2 * 1024 * 1024);
    expect(byId['company-logo'].allowed_mime_types).not.toContain('image/svg+xml');
    expect(byId.documents.allowed_mime_types).toContain('application/pdf');
    expect(byId.quarantine.public).toBe(false);
  });
});

describe('holding new files back', () => {
  it('queues a new file, open only to its uploader', async () => {
    await upload(UPLOADER, 't1/a.pdf');
    expect(await scan('t1/a.pdf')).toMatchObject({ status: 'pending', gate: true, owner: UPLOADER });
    expect(await visible(UPLOADER, 't1/a.pdf')).toBe(true);
    expect(await visible(HR, 't1/a.pdf')).toBe(false);
  });

  it('opens it to everyone the bucket lets in once it is clean', async () => {
    expect(await finish('t1/a.pdf', 'clean')).toBe(true);
    expect(await visible(HR, 't1/a.pdf')).toBe(true);
  });

  it('closes a blocked file to everyone, its uploader too', async () => {
    await upload(UPLOADER, 't1/bad.pdf');
    expect(await finish('t1/bad.pdf', 'blocked')).toBe(true);
    expect(await visible(UPLOADER, 't1/bad.pdf')).toBe(false);
    expect(await visible(HR, 't1/bad.pdf')).toBe(false);
    expect(await as(UPLOADER, `update storage.objects set metadata = '{}' where name = 't1/bad.pdf' returning 1`)).toEqual([]);
    expect(await as(UPLOADER, `delete from storage.objects where name = 't1/bad.pdf' returning 1`)).toEqual([]);
  });

  it('keeps the record of a blocked file when the service removes it', async () => {
    await db.exec(`delete from storage.objects where name = 't1/bad.pdf'`);
    expect((await scan('t1/bad.pdf')).status).toBe('blocked');
  });

  it('forgets a clean file when it is removed', async () => {
    await upload(UPLOADER, 't1/gone.pdf');
    await finish('t1/gone.pdf', 'clean');
    await as(UPLOADER, `delete from storage.objects where name = 't1/gone.pdf'`);
    expect(await scan('t1/gone.pdf')).toBeUndefined();
  });

  it('scans a replaced file again, and ignores a scan of the old content', async () => {
    await upload(UPLOADER, 't1/cv.pdf');
    const first = (await scan('t1/cv.pdf')).generation;
    await finish('t1/cv.pdf', 'clean');
    await as(UPLOADER, `update storage.objects set metadata = '{"eTag":"new"}' where name = 't1/cv.pdf'`);
    expect(await scan('t1/cv.pdf')).toMatchObject({ status: 'pending', gate: true });
    expect(await visible(HR, 't1/cv.pdf')).toBe(false);
    expect(await finish('t1/cv.pdf', 'clean', first)).toBe(false);
    expect((await scan('t1/cv.pdf')).status).toBe('pending');
  });

  it('does not queue again when nothing about the content changed', async () => {
    await upload(UPLOADER, 't1/same.pdf');
    await finish('t1/same.pdf', 'clean');
    await db.exec(`update storage.objects set owner = owner where name = 't1/same.pdf'`);
    expect((await scan('t1/same.pdf')).status).toBe('clean');
  });

  it('leaves the quarantine bucket out of the queue', async () => {
    await db.exec(`insert into storage.objects (bucket_id, name) values ('quarantine', 'documents/t1/bad.pdf')`);
    expect((await db.query(`select 1 from file_scans where bucket_id = 'quarantine'`)).rows).toEqual([]);
  });
});

describe('files stored before scanning began', () => {
  it('are queued, and stay open while they wait', async () => {
    expect(await scan('old/contract.pdf')).toMatchObject({ status: 'pending', gate: false });
    expect(await visible(HR, 'old/contract.pdf')).toBe(true);
  });

  it('stay open when only flagged', async () => {
    await finish('old/contract.pdf', 'flagged');
    expect(await visible(HR, 'old/contract.pdf')).toBe(true);
  });
});

describe('the queue', () => {
  it('hands each file to one worker, new uploads first, and counts tries', async () => {
    await db.exec(`update file_scans set status = 'clean' where status = 'pending'`);
    await db.exec(`insert into storage.objects (bucket_id, name) values ('documents', 'q/old.pdf')`);
    await db.exec(`update file_scans set gate = false where object_name = 'q/old.pdf'`);
    await upload(UPLOADER, 'q/new.pdf');
    const first = (await db.query<{ object_name: string; attempts: number }>(`select object_name, attempts from claim_file_scans(1)`)).rows;
    expect(first).toEqual([{ object_name: 'q/new.pdf', attempts: 1 }]);
    const rest = (await db.query<{ object_name: string }>(`select object_name from claim_file_scans(10)`)).rows;
    expect(rest.map((r) => r.object_name)).toEqual(['q/old.pdf']);
    expect((await db.query(`select * from claim_file_scans(10)`)).rows).toEqual([]);
  });

  it('waits after a retry, and gives up as an error after 5 tries', async () => {
    expect(await finish('q/new.pdf', 'retry')).toBe(true);
    expect((await scan('q/new.pdf')).status).toBe('pending');
    expect((await db.query(`select * from claim_file_scans(10)`)).rows).toEqual([]); // still waiting
    await db.exec(`update file_scans set attempts = 5 where object_name = 'q/new.pdf'`);
    await finish('q/new.pdf', 'retry');
    expect((await scan('q/new.pdf')).status).toBe('error');
    expect(await visible(HR, 'q/new.pdf')).toBe(false);
  });

  it('refuses an unknown result', async () => {
    expect(await fails(finish('q/old.pdf', 'fine'))).toMatch(/unknown scan result/);
  });
});

describe('who can reach it', () => {
  it('people can only ask a file its status', async () => {
    expect(await as(HR, `select file_scan_status('documents', 't1/bad.pdf') as s`)).toEqual([{ s: 'blocked' }]);
    expect(await fails(as(HR, `select * from file_scans`))).toMatch(/permission denied/);
    expect(await fails(as(HR, `select * from claim_file_scans(1)`))).toMatch(/permission denied/);
    expect(await fails(as(HR, `select finish_file_scan('documents', 't1/a.pdf', 0, 'clean')`))).toMatch(/permission denied/);
  });

  it('anonymous visitors cannot read the queue or its status', async () => {
    await asAnon(db, async () => {
      expect(await fails(db.query(`select * from file_scans`))).toMatch(/permission denied/);
      expect(await fails(db.query(`select file_scan_status('documents', 't1/a.pdf')`))).toMatch(/permission denied/);
    });
  });
});
