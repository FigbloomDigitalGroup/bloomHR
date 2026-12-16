// @vitest-environment node
//
// The upload rules are written three times: upload_rules.js (the scan worker), src/lib/uploadSafety.ts (the app) and
// the upload_safety migration (storage's own limits). They must say the same thing, or files would be refused by one
// and let through by another. Also checks that a file's bytes must really be the type its name says.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as server from '../upload_rules.js';

vi.mock('../src/lib/supabase', () => ({ supabase: {} }));
const app = await import('../src/lib/uploadSafety');

const MIGRATION = readFileSync(join(__dirname, '../supabase/migrations/20261216100000_upload_safety.sql'), 'utf8');

// the bucket limits the migration sets: id -> { size, types }
function migrationLimits() {
  const limits = new Map<string, { size: number; types: string[] }>();
  for (const m of MIGRATION.matchAll(/\('([a-z-]+)', (\d+), array\[([^\]]*)\]\)/g)) {
    limits.set(m[1], { size: Number(m[2]), types: [...m[3].matchAll(/'([^']+)'/g)].map((t) => t[1]) });
  }
  return limits;
}

const bytes = (...parts: (string | number[])[]) =>
  Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))));

const SAMPLES: Record<string, Buffer> = {
  pdf: bytes('%PDF-1.7\n%...'),
  doc: bytes([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 'rest'),
  docx: bytes('PK', [3, 4], 'word/document.xml'),
  png: bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'IHDR'),
  jpg: bytes([0xff, 0xd8, 0xff, 0xe0], 'JFIF'),
  webp: bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 '),
  heic: bytes([0, 0, 0, 0x18], 'ftypheic', [0, 0, 0, 0]),
  mp4: bytes([0, 0, 0, 0x18], 'ftypisom', [0, 0, 0, 0]),
  webm: bytes([0x1a, 0x45, 0xdf, 0xa3], 'rest'),
  mp3: bytes('ID3', [4, 0, 0]),
  wav: bytes('RIFF', [0, 0, 0, 0], 'WAVEfmt '),
  txt: bytes('Notes from the interview\n'),
  vtt: bytes('WEBVTT\n\n00:00.000 --> 00:01.000\nHello'),
  zip: bytes('PK', [3, 4], 'file.txt'),
};

describe('the three copies of the rules', () => {
  it('the app and the worker have the same buckets, extensions, sizes and content types', () => {
    expect(Object.keys(app.UPLOAD_RULES).sort()).toEqual(Object.keys(server.UPLOAD_RULES).sort());
    for (const [bucket, rule] of Object.entries(server.UPLOAD_RULES)) {
      const mine = app.UPLOAD_RULES[bucket as keyof typeof app.UPLOAD_RULES];
      expect([...mine.extensions].sort(), bucket).toEqual([...rule.extensions].sort());
      expect(mine.maxBytes, bucket).toBe(rule.maxBytes);
    }
    expect(app.CONTENT_TYPES).toEqual(server.CONTENT_TYPES);
  });

  it('storage limits each bucket to exactly its rules', () => {
    const limits = migrationLimits();
    expect([...limits.keys()].sort()).toEqual(Object.keys(server.UPLOAD_RULES).sort());
    for (const bucket of Object.keys(server.UPLOAD_RULES)) {
      const limit = limits.get(bucket)!;
      expect(limit.size, bucket).toBe(server.UPLOAD_RULES[bucket as keyof typeof server.UPLOAD_RULES].maxBytes);
      expect([...limit.types].sort(), bucket).toEqual([...server.contentTypesFor(bucket)].sort());
    }
  });

  it('no bucket takes anything that could run code when opened', () => {
    const risky = /html|svg|javascript|\/xml|x-msdownload|octet-stream|x-sh|php/;
    for (const bucket of Object.keys(server.UPLOAD_RULES)) {
      expect(server.contentTypesFor(bucket).filter((t) => risky.test(t)), bucket).toEqual([]);
    }
  });
});

describe('file bytes', () => {
  it('accepts real files of each type', () => {
    for (const [extension, sample] of Object.entries(SAMPLES)) {
      expect(server.bytesMatchExtension(sample, extension), extension).toBe(true);
    }
  });

  it('refuses a program renamed to look like a document or picture', () => {
    const program = bytes('MZ', [0x90, 0], 'This program cannot be run in DOS mode');
    for (const extension of ['pdf', 'doc', 'docx', 'png', 'jpg', 'mp4', 'txt']) {
      expect(server.bytesMatchExtension(program, extension), extension).toBe(false);
    }
  });

  it('refuses a web page or SVG saved as text', () => {
    expect(server.bytesMatchExtension(bytes('<!DOCTYPE html><script>alert(1)</script>'), 'txt')).toBe(false);
    expect(server.bytesMatchExtension(Buffer.from('\uFEFF  <svg onload="alert(1)">', 'utf8'), 'csv')).toBe(false);
    expect(server.bytesMatchExtension(bytes('<html><body>'), 'srt')).toBe(false);
  });

  it('refuses one real type named as another', () => {
    expect(server.bytesMatchExtension(SAMPLES.png, 'jpg')).toBe(false);
    expect(server.bytesMatchExtension(SAMPLES.docx, 'doc')).toBe(false);
    expect(server.bytesMatchExtension(SAMPLES.txt, 'vtt')).toBe(false);
  });

  it('accepts a PDF with a few bytes before its header', () => {
    expect(server.bytesMatchExtension(bytes([0xef, 0xbb, 0xbf], '\n%PDF-1.4'), 'pdf')).toBe(true);
  });
});

describe('storedFileProblem', () => {
  it('passes a file that fits the bucket', () => {
    expect(server.storedFileProblem('documents', 't1/e1/abc.pdf', SAMPLES.pdf)).toBeNull();
  });

  it('names what is wrong', () => {
    expect(server.storedFileProblem('documents', 't1/x.html', bytes('<html>'))).toMatch(/\.html is not accepted/);
    expect(server.storedFileProblem('company-logo', 't1/logo.svg', bytes('<svg/>'))).toMatch(/\.svg is not accepted/);
    expect(server.storedFileProblem('documents', 't1/noext', SAMPLES.pdf)).toMatch(/not accepted/);
    expect(server.storedFileProblem('documents', 't1/a.pdf', Buffer.alloc(0))).toMatch(/empty/);
    expect(server.storedFileProblem('signatures', 't1/s.png', Buffer.alloc(2 * 1024 * 1024, 1))).toMatch(/larger than 1 MB/);
    expect(server.storedFileProblem('documents', 't1/a.pdf', bytes('MZ...'))).toMatch(/not really a \.pdf/);
  });

  it('leaves a bucket without rules to the virus scan', () => {
    expect(server.storedFileProblem('some-new-bucket', 'x.bin', bytes('MZ'))).toBeNull();
  });
});
