// @vitest-environment node
//
// The scan worker's decisions, with storage and the database stood in for: a clean file is passed, a bad new file is
// quarantined and removed, an older file that only breaks the new type rules is flagged and kept, and a file is never
// passed when ClamAV can't be asked.
import { describe, expect, it } from 'vitest';
import { ClamdUnavailable } from '../clamd.js';
import { scanBatch, scanOne } from '../file_scanner.js';

const PDF = Buffer.from('%PDF-1.7\n...');
const PROGRAM = Buffer.from('MZ\x90\x00 This program cannot be run in DOS mode');

type Row = { bucket_id: string; object_name: string; owner: string | null; gate: boolean; generation: number; attempts: number };
const row = (over: Partial<Row> = {}): Row => ({
  bucket_id: 'documents',
  object_name: 't1/e1/file.pdf',
  owner: 'u1',
  gate: true,
  generation: 3,
  attempts: 1,
  ...over,
});

function fakeAdmin(files: Record<string, Buffer>, { failQuarantine = false } = {}) {
  const calls = { finished: [] as Record<string, unknown>[], quarantined: [] as string[], removed: [] as string[], claimed: 0 };
  const queue: Row[] = [];
  const admin = {
    queue,
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === 'finish_file_scan') {
        calls.finished.push(args);
        return { data: true, error: null };
      }
      if (name === 'claim_file_scans') {
        calls.claimed++;
        return { data: queue.splice(0, args.p_limit as number), error: null };
      }
      throw new Error(`unexpected rpc ${name}`);
    },
    storage: {
      from: (bucket: string) => ({
        download: async (path: string) => {
          const file = files[`${bucket}/${path}`];
          return file ? { data: new Blob([file]), error: null } : { data: null, error: { message: 'Object not found' } };
        },
        upload: async (path: string) => {
          if (failQuarantine) return { data: null, error: { message: 'storage down' } };
          calls.quarantined.push(`${bucket}/${path}`);
          return { data: { path }, error: null };
        },
        remove: async (paths: string[]) => {
          calls.removed.push(...paths.map((p) => `${bucket}/${p}`));
          return { data: [], error: null };
        },
        list: async (_folder: string, { search }: { search: string }) => ({
          data: Object.keys(files)
            .filter((k) => k.startsWith(`${bucket}/`) && k.endsWith(`/${search}`))
            .map((k) => ({ name: k.split('/').pop() })),
          error: null,
        }),
      }),
    },
  };
  return { admin, calls };
}

const quietLog = () => {
  const lines: string[] = [];
  const add = (...a: unknown[]) => lines.push(a.join(' '));
  return { lines, log: { log: add, warn: add, error: add } };
};
const clean = async () => ({ clean: true });
const infected = async () => ({ clean: false, signature: 'Win.Trojan.Agent' });
const down = async () => {
  throw new ClamdUnavailable('connect ECONNREFUSED');
};

describe('scanOne', () => {
  it('passes a clean file of the right type', async () => {
    const { admin, calls } = fakeAdmin({ 'documents/t1/e1/file.pdf': PDF });
    expect(await scanOne(admin, row(), { scan: clean, log: quietLog().log })).toBe('clean');
    expect(calls.finished).toEqual([{ p_bucket: 'documents', p_name: 't1/e1/file.pdf', p_generation: 3, p_status: 'clean', p_reason: null }]);
    expect(calls.removed).toEqual([]);
  });

  it('quarantines and removes malware, and logs the line the alarm watches', async () => {
    const { admin, calls } = fakeAdmin({ 'documents/t1/e1/file.pdf': PDF });
    const { lines, log } = quietLog();
    expect(await scanOne(admin, row(), { scan: infected, log })).toBe('blocked');
    expect(calls.quarantined).toEqual(['quarantine/documents/t1/e1/file.pdf']);
    expect(calls.finished[0]).toMatchObject({ p_status: 'blocked', p_reason: 'malware found: Win.Trojan.Agent' });
    expect(calls.removed).toEqual(['documents/t1/e1/file.pdf']);
    expect(lines.some((l) => l.startsWith('[file-scan] blocked bucket=documents path=t1/e1/file.pdf'))).toBe(true);
  });

  it('blocks a new program disguised as a PDF without asking ClamAV', async () => {
    const { admin, calls } = fakeAdmin({ 'documents/t1/e1/file.pdf': PROGRAM });
    let asked = false;
    const scan = async () => {
      asked = true;
      return { clean: true };
    };
    expect(await scanOne(admin, row(), { scan, log: quietLog().log })).toBe('blocked');
    expect(asked).toBe(false);
    expect(calls.finished[0]).toMatchObject({ p_status: 'blocked', p_reason: 'the file is not really a .pdf file' });
  });

  it('flags, but keeps, an older file that only breaks the new type rules', async () => {
    const { admin, calls } = fakeAdmin({ 'company-logo/t1/logo.svg': Buffer.from('<svg/>') });
    const r = row({ bucket_id: 'company-logo', object_name: 't1/logo.svg', gate: false });
    expect(await scanOne(admin, r, { scan: clean, log: quietLog().log })).toBe('flagged');
    expect(calls.finished[0]).toMatchObject({ p_status: 'flagged' });
    expect(calls.removed).toEqual([]);
  });

  it('still quarantines an older file with malware', async () => {
    const { admin, calls } = fakeAdmin({ 'documents/t1/old.exe': PROGRAM });
    const r = row({ object_name: 't1/old.exe', gate: false });
    expect(await scanOne(admin, r, { scan: infected, log: quietLog().log })).toBe('blocked');
    expect(calls.removed).toEqual(['documents/t1/old.exe']);
  });

  it('tries again later when ClamAV is down, and never passes the file', async () => {
    const { admin, calls } = fakeAdmin({ 'documents/t1/e1/file.pdf': PDF });
    expect(await scanOne(admin, row(), { scan: down, log: quietLog().log })).toBe('retry');
    expect(calls.finished[0]).toMatchObject({ p_status: 'retry' });
    expect(calls.removed).toEqual([]);
  });

  it('logs the error line the alarm watches on the last try', async () => {
    const { admin } = fakeAdmin({ 'documents/t1/e1/file.pdf': PDF });
    const { lines, log } = quietLog();
    await scanOne(admin, row({ attempts: 5 }), { scan: down, log });
    expect(lines.some((l) => l.startsWith('[file-scan] error bucket=documents'))).toBe(true);
  });

  it('keeps the file held back when it cannot be quarantined', async () => {
    const { admin, calls } = fakeAdmin({ 'documents/t1/e1/file.pdf': PDF }, { failQuarantine: true });
    expect(await scanOne(admin, row(), { scan: infected, log: quietLog().log })).toBe('retry');
    expect(calls.removed).toEqual([]);
  });

  it('lets go of a file removed before its scan', async () => {
    const { admin, calls } = fakeAdmin({});
    expect(await scanOne(admin, row(), { scan: clean, log: quietLog().log })).toBe('gone');
    expect(calls.finished).toEqual([]);
  });
});

describe('scanBatch', () => {
  it('scans what it claims, and one failure does not stop the rest', async () => {
    const { admin, calls } = fakeAdmin({ 'documents/t1/a.pdf': Buffer.from('%PDF-boom'), 'documents/t1/b.pdf': PDF });
    admin.queue.push(row({ object_name: 't1/a.pdf' }), row({ object_name: 't1/b.pdf' }));
    const scan = async (bytes: Buffer) => {
      if (bytes.includes('boom')) throw new Error('unexpected failure');
      return { clean: true };
    };
    const { lines, log } = quietLog();
    expect(await scanBatch(admin, { scan, log })).toBe(2);
    // a.pdf is left claimed, and is tried again when its claim runs out
    expect(calls.finished.map((f) => f.p_name)).toEqual(['t1/b.pdf']);
    expect(lines.some((l) => l.startsWith('[file-scan] failed bucket=documents path=t1/a.pdf'))).toBe(true);
  });
});
