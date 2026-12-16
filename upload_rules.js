// What each storage bucket accepts, and whether a file's bytes are really the type its name says.
//
// Three places hold the same rules, and tests/upload_rules.test.ts checks they match:
// - here, for the scan worker (file_scanner.js), which checks every uploaded file's bytes before it can be opened;
// - src/lib/uploadSafety.ts, so the app refuses a wrong file with a clear message before it is sent;
// - the migration 20261216100000_upload_safety.sql, which makes storage itself refuse other types and larger files.
//
// No HTML, SVG, scripts or programs anywhere: a file opened from its link must not be able to run code, and staff
// must not be handed a program that looks like a document.

const MB = 1024 * 1024;

/** The content type each extension is stored with. The app sends this, not the browser's guess. */
export const CONTENT_TYPES = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  csv: "text/csv",
  txt: "text/plain",
  vtt: "text/vtt",
  srt: "application/x-subrip",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  heic: "image/heic",
  heif: "image/heif",
  zip: "application/zip",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
};

const DOCUMENTS = ["pdf", "doc", "docx"];
const PHOTOS = ["jpg", "jpeg", "png", "webp", "heic", "heif"];
const WEB_IMAGES = ["jpg", "jpeg", "png", "webp"];

/** Per bucket: the extensions it takes and its largest file. */
export const UPLOAD_RULES = {
  // staff documents, policies, contributions, work injuries, exit letters
  documents: { extensions: [...DOCUMENTS, ...PHOTOS], maxBytes: 20 * MB },
  "expense-receipts": { extensions: [...DOCUMENTS, ...PHOTOS], maxBytes: 20 * MB },
  "leave-documents": { extensions: [...DOCUMENTS, ...PHOTOS], maxBytes: 20 * MB },
  resumes: { extensions: DOCUMENTS, maxBytes: 5 * MB },
  "interview-transcripts": {
    extensions: [...DOCUMENTS, "txt", "vtt", "srt", "mp3", "m4a", "wav", "ogg", "webm"],
    maxBytes: 200 * MB,
  },
  "employee-contracts": { extensions: DOCUMENTS, maxBytes: 20 * MB },
  "task-attachments": {
    extensions: [...DOCUMENTS, ...PHOTOS, "gif", "xls", "xlsx", "csv", "ppt", "pptx", "txt", "zip", "mp4", "mov", "webm", "mp3", "m4a"],
    maxBytes: 250 * MB,
  },
  "chat-attachments": {
    extensions: [...DOCUMENTS, ...PHOTOS, "gif", "xls", "xlsx", "ppt", "pptx", "txt", "csv", "zip"],
    maxBytes: 25 * MB,
  },
  "work-files": { extensions: ["pdf", ...PHOTOS], maxBytes: 10 * MB },
  signatures: { extensions: ["png"], maxBytes: 1 * MB },
  "generated-documents": { extensions: ["pdf"], maxBytes: 20 * MB },
  "loan-forms": { extensions: ["pdf"], maxBytes: 20 * MB },
  "payslip-pdfs": { extensions: ["pdf"], maxBytes: 10 * MB },
  employeeavatar: { extensions: WEB_IMAGES, maxBytes: 5 * MB },
  // logos and letterheads; no SVG, which can carry scripts
  "company-logo": { extensions: WEB_IMAGES, maxBytes: 2 * MB },
  "training-documents": { extensions: [...DOCUMENTS, "ppt", "pptx"], maxBytes: 50 * MB },
  // videos and their thumbnails
  "training-videos": { extensions: ["mp4", "webm", ...WEB_IMAGES], maxBytes: 500 * MB },
  // SMS sender ID registration: business certificate and consent letter
  "business-documents": { extensions: ["pdf", "jpg", "jpeg", "png"], maxBytes: 10 * MB },
};

/** The bucket's allowed content types, without repeats (jpg and jpeg are both image/jpeg). */
export function contentTypesFor(bucket) {
  const rule = UPLOAD_RULES[bucket];
  return rule ? [...new Set(rule.extensions.map((e) => CONTENT_TYPES[e]))] : [];
}

/** The lower-case extension of a file name or storage path, or "" when it has none. */
export function extensionOf(name) {
  const m = /\.([a-z0-9]{1,8})$/i.exec(String(name || "").trim());
  return m ? m[1].toLowerCase() : "";
}

const startsWith = (b, sig, at = 0) => b.length >= at + sig.length && sig.every((v, i) => b[at + i] === v);
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
const indexOf = (b, sig, within) => {
  const end = Math.min(b.length, within) - sig.length;
  for (let i = 0; i <= end; i++) if (startsWith(b, sig, i)) return i;
  return -1;
};

const OLE2 = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]; // .doc, .xls, .ppt
const ZIP = [0x50, 0x4b, 0x03, 0x04]; // .docx, .xlsx, .pptx, .zip
const EMPTY_ZIP = [0x50, 0x4b, 0x05, 0x06];
const isoBrand = (b) => (startsWith(b, ascii("ftyp"), 4) ? String.fromCharCode(...b.subarray(8, 12)) : null);

// Text files must be text, and not a web page: a page saved as .txt could run code if a browser ever guessed it was one
function looksLikeText(b) {
  const head = b.subarray(0, 64 * 1024);
  if (head.includes(0)) return false;
  const start = Buffer.from(head.subarray(0, 512)).toString("utf8").replace(/^﻿/, "").trimStart().toLowerCase();
  return !/^<(!doctype|html|head|body|script|svg|\?xml|iframe|object|embed)\b/.test(start);
}

const SIGNATURES = {
  // some PDF writers put a few bytes before the header; readers accept it within the first kilobyte
  pdf: (b) => indexOf(b, ascii("%PDF-"), 1024) >= 0,
  doc: (b) => startsWith(b, OLE2),
  xls: (b) => startsWith(b, OLE2),
  ppt: (b) => startsWith(b, OLE2),
  docx: (b) => startsWith(b, ZIP),
  xlsx: (b) => startsWith(b, ZIP),
  pptx: (b) => startsWith(b, ZIP),
  zip: (b) => startsWith(b, ZIP) || startsWith(b, EMPTY_ZIP),
  jpg: (b) => startsWith(b, [0xff, 0xd8, 0xff]),
  jpeg: (b) => startsWith(b, [0xff, 0xd8, 0xff]),
  png: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  gif: (b) => startsWith(b, ascii("GIF87a")) || startsWith(b, ascii("GIF89a")),
  webp: (b) => startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WEBP"), 8),
  heic: (b) => ["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"].includes(isoBrand(b)),
  heif: (b) => ["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"].includes(isoBrand(b)),
  mp4: (b) => isoBrand(b) !== null,
  m4a: (b) => isoBrand(b) !== null,
  // QuickTime files may start with an older atom instead of ftyp
  mov: (b) => isoBrand(b) !== null || ["moov", "mdat", "wide", "free", "skip"].some((a) => startsWith(b, ascii(a), 4)),
  webm: (b) => startsWith(b, [0x1a, 0x45, 0xdf, 0xa3]),
  mp3: (b) => startsWith(b, ascii("ID3")) || (b.length > 1 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0),
  wav: (b) => startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WAVE"), 8),
  ogg: (b) => startsWith(b, ascii("OggS")),
  txt: looksLikeText,
  csv: looksLikeText,
  srt: looksLikeText,
  vtt: (b) => looksLikeText(b) && Buffer.from(b.subarray(0, 16)).toString("utf8").replace(/^﻿/, "").startsWith("WEBVTT"),
};

/** Whether the bytes are a file of this extension. */
export function bytesMatchExtension(bytes, extension) {
  const check = SIGNATURES[extension];
  return Boolean(check && bytes.length > 0 && check(bytes));
}

/** Why a stored file must not be kept, or null when its name, size and bytes are what the bucket accepts. */
export function storedFileProblem(bucket, path, bytes) {
  const rule = UPLOAD_RULES[bucket];
  if (!rule) return null; // a bucket these rules don't cover: only the virus scan applies
  const extension = extensionOf(path);
  if (!rule.extensions.includes(extension)) return `type .${extension || "(none)"} is not accepted here`;
  if (bytes.length === 0) return "the file is empty";
  if (bytes.length > rule.maxBytes) return `the file is larger than ${rule.maxBytes / MB} MB`;
  if (!bytesMatchExtension(bytes, extension)) return `the file is not really a .${extension} file`;
  return null;
}
