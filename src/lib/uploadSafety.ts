import { supabase } from './supabase';

// What each storage bucket accepts. Every upload goes through checkedUpload(), which refuses a wrong file with a clear
// message before sending it, and sends the content type that matches the file's extension (browsers guess, and
// storage refuses types a bucket doesn't list).
//
// The same rules are in upload_rules.js (the scan worker checks each file's bytes against them) and in migration
// 20261216100000_upload_safety.sql (storage enforces them); tests/upload_rules.test.ts checks all three match. These
// checks here are for people's convenience: the protection is storage's limits and the scan.

const MB = 1024 * 1024;

export const CONTENT_TYPES = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv',
  txt: 'text/plain',
  vtt: 'text/vtt',
  srt: 'application/x-subrip',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  heif: 'image/heif',
  zip: 'application/zip',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
} as const;

export type Extension = keyof typeof CONTENT_TYPES;

const DOCUMENTS: Extension[] = ['pdf', 'doc', 'docx'];
const PHOTOS: Extension[] = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif'];
const WEB_IMAGES: Extension[] = ['jpg', 'jpeg', 'png', 'webp'];

export const UPLOAD_RULES = {
  documents: { extensions: [...DOCUMENTS, ...PHOTOS], maxBytes: 20 * MB },
  'expense-receipts': { extensions: [...DOCUMENTS, ...PHOTOS], maxBytes: 20 * MB },
  'leave-documents': { extensions: [...DOCUMENTS, ...PHOTOS], maxBytes: 20 * MB },
  resumes: { extensions: DOCUMENTS, maxBytes: 5 * MB },
  'interview-transcripts': {
    extensions: [...DOCUMENTS, 'txt', 'vtt', 'srt', 'mp3', 'm4a', 'wav', 'ogg', 'webm'],
    maxBytes: 200 * MB,
  },
  'employee-contracts': { extensions: DOCUMENTS, maxBytes: 20 * MB },
  'task-attachments': {
    extensions: [...DOCUMENTS, ...PHOTOS, 'gif', 'xls', 'xlsx', 'csv', 'ppt', 'pptx', 'txt', 'zip', 'mp4', 'mov', 'webm', 'mp3', 'm4a'],
    maxBytes: 250 * MB,
  },
  'chat-attachments': {
    extensions: [...DOCUMENTS, ...PHOTOS, 'gif', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'zip'],
    maxBytes: 25 * MB,
  },
  'work-files': { extensions: ['pdf', ...PHOTOS], maxBytes: 10 * MB },
  signatures: { extensions: ['png'], maxBytes: 1 * MB },
  'generated-documents': { extensions: ['pdf'], maxBytes: 20 * MB },
  'loan-forms': { extensions: ['pdf'], maxBytes: 20 * MB },
  'payslip-pdfs': { extensions: ['pdf'], maxBytes: 10 * MB },
  employeeavatar: { extensions: WEB_IMAGES, maxBytes: 5 * MB },
  'company-logo': { extensions: WEB_IMAGES, maxBytes: 2 * MB },
  'training-documents': { extensions: [...DOCUMENTS, 'ppt', 'pptx'], maxBytes: 50 * MB },
  'training-videos': { extensions: ['mp4', 'webm', ...WEB_IMAGES], maxBytes: 500 * MB },
  'business-documents': { extensions: ['pdf', 'jpg', 'jpeg', 'png'], maxBytes: 10 * MB },
} satisfies Record<string, { extensions: Extension[]; maxBytes: number }>;

export type UploadBucket = keyof typeof UPLOAD_RULES;

/** The lower-case extension of a file name or path, or '' when it has none. */
export function extensionOf(name: string): string {
  const m = /\.([a-z0-9]{1,8})$/i.exec(String(name || '').trim());
  return m ? m[1].toLowerCase() : '';
}

/** For a file picker's accept attribute. */
export function acceptFor(bucket: UploadBucket): string {
  return [...new Set(UPLOAD_RULES[bucket].extensions)].map((e) => `.${e}`).join(',');
}

const readable = (extensions: readonly string[]) => {
  const list = [...new Set(extensions.map((e) => (e === 'jpeg' ? 'jpg' : e)))].map((e) => e.toUpperCase());
  return list.length > 1 ? `${list.slice(0, -1).join(', ')} or ${list[list.length - 1]}` : list[0];
};

/** Why the file can't go in the bucket, or null when it can. */
export function uploadProblem(bucket: UploadBucket, file: { name: string; size: number }): string | null {
  const rule = UPLOAD_RULES[bucket];
  const extension = extensionOf(file.name);
  if (!(rule.extensions as readonly string[]).includes(extension)) {
    return `${file.name} can't be uploaded here. Please use a ${readable(rule.extensions)} file.`;
  }
  if (file.size === 0) return `${file.name} is empty.`;
  if (file.size > rule.maxBytes) return `${file.name} is too large. Files here can be up to ${rule.maxBytes / MB} MB.`;
  return null;
}

/** The content type stored with a file of this name. */
export function contentTypeFor(name: string): string | undefined {
  return CONTENT_TYPES[extensionOf(name) as Extension];
}

export class UploadRefused extends Error {}

type UploadOptions = { upsert?: boolean; cacheControl?: string };

/**
 * Uploads after checking the file against the bucket's rules, with the content type its extension calls for. `name`
 * is the file's name when `file` has none (a generated Blob). Returns storage's own result, with a refused file as
 * an UploadRefused error, so callers handle both the same way.
 */
export async function checkedUpload(bucket: UploadBucket, path: string, file: Blob, options: UploadOptions & { name?: string } = {}) {
  const { name, ...uploadOptions } = options;
  const fileName = name ?? (file instanceof File ? file.name : path);
  const problem = uploadProblem(bucket, { name: fileName, size: file.size });
  if (problem) return { data: null, error: new UploadRefused(problem) };
  if (extensionOf(path) !== extensionOf(fileName)) {
    return { data: null, error: new UploadRefused(`${fileName} must be saved with its own file type.`) };
  }
  return supabase.storage.from(bucket).upload(path, file, { ...uploadOptions, contentType: contentTypeFor(fileName) });
}

/**
 * What to tell someone who can't open a file, when that's because of its scan: still being checked, or removed as
 * unsafe. Null when the scan isn't why.
 */
export async function scanHoldMessage(bucket: string, path: string): Promise<string | null> {
  const { data } = await supabase.rpc('file_scan_status', { p_bucket: bucket, p_name: path });
  if (data === 'pending') return 'This file is still being checked for viruses. Please try again in a minute.';
  if (data === 'blocked') return 'This file was removed because it failed the security check. Please ask for it to be uploaded again.';
  if (data === 'error') return 'This file could not be checked for viruses yet. Please let your administrator know.';
  return null;
}
