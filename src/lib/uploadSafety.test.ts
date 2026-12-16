import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  upload: vi.fn(),
  status: null as string | null,
}));

vi.mock('./supabase', () => ({
  supabase: {
    storage: {
      from: (bucket: string) => ({
        upload: (...args: unknown[]) => {
          mocks.upload(bucket, ...args);
          return Promise.resolve({ data: { path: args[0] }, error: null });
        },
      }),
    },
    rpc: () => Promise.resolve({ data: mocks.status, error: null }),
  },
}));

import { acceptFor, checkedUpload, contentTypeFor, extensionOf, scanHoldMessage, uploadProblem, UploadRefused } from './uploadSafety';

const file = (name: string, size = 10, type = '') => new File([new Uint8Array(size)], name, { type });

beforeEach(() => {
  mocks.upload.mockReset();
  mocks.status = null;
});

describe('uploadProblem', () => {
  it('accepts what the bucket takes', () => {
    expect(uploadProblem('documents', file('contract.PDF'))).toBeNull();
    expect(uploadProblem('documents', file('id.heic'))).toBeNull();
    expect(uploadProblem('task-attachments', file('plan.xlsx'))).toBeNull();
  });

  it('refuses programs, web pages and SVGs, whatever the browser calls them', () => {
    expect(uploadProblem('documents', file('invoice.exe', 10, 'application/pdf'))).toMatch(/can't be uploaded here/);
    expect(uploadProblem('chat-attachments', file('page.html'))).toMatch(/can't be uploaded here/);
    expect(uploadProblem('company-logo', file('logo.svg', 10, 'image/svg+xml'))).toMatch(/JPG, PNG or WEBP/);
    expect(uploadProblem('documents', file('no-extension'))).toMatch(/can't be uploaded here/);
  });

  it('refuses an empty file and one over the bucket limit', () => {
    expect(uploadProblem('documents', file('a.pdf', 0))).toMatch(/empty/);
    expect(uploadProblem('company-logo', file('logo.png', 2 * 1024 * 1024 + 1))).toMatch(/up to 2 MB/);
  });
});

describe('acceptFor and contentTypeFor', () => {
  it('lists each extension once, for the file picker', () => {
    expect(acceptFor('company-logo')).toBe('.jpg,.jpeg,.png,.webp');
    expect(acceptFor('signatures')).toBe('.png');
  });

  it('takes the type from the extension, not the browser', () => {
    expect(contentTypeFor('Report.DOCX')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(contentTypeFor('notes')).toBeUndefined();
    expect(extensionOf(' a.b.JPEG ')).toBe('jpeg');
  });
});

describe('checkedUpload', () => {
  it('uploads with the content type the extension calls for, keeping the other options', async () => {
    const result = await checkedUpload('documents', 't/u/x.pdf', file('letter.pdf', 10, ''), { upsert: false });
    expect(result.error).toBeNull();
    expect(mocks.upload).toHaveBeenCalledWith('documents', 't/u/x.pdf', expect.any(File), { upsert: false, contentType: 'application/pdf' });
  });

  it('names a generated Blob with options.name', async () => {
    await checkedUpload('signatures', 't/u/signature-1.png', new Blob([new Uint8Array(5)]), { name: 'signature.png' });
    expect(mocks.upload).toHaveBeenCalledWith('signatures', 't/u/signature-1.png', expect.any(Blob), { contentType: 'image/png' });
  });

  it('returns a refusal instead of uploading a wrong file', async () => {
    const result = await checkedUpload('documents', 't/u/x.exe', file('x.exe'));
    expect(result.error).toBeInstanceOf(UploadRefused);
    expect(result.error?.message).toMatch(/can't be uploaded here/);
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it('refuses a path whose extension is not the file’s own', async () => {
    const result = await checkedUpload('documents', 't/u/x.pdf', file('photo.png'));
    expect(result.error).toBeInstanceOf(UploadRefused);
    expect(mocks.upload).not.toHaveBeenCalled();
  });
});

describe('scanHoldMessage', () => {
  it('says why a file is held back, and nothing when the scan is not why', async () => {
    mocks.status = 'pending';
    expect(await scanHoldMessage('documents', 'a.pdf')).toMatch(/still being checked/);
    mocks.status = 'blocked';
    expect(await scanHoldMessage('documents', 'a.pdf')).toMatch(/removed/);
    mocks.status = 'clean';
    expect(await scanHoldMessage('documents', 'a.pdf')).toBeNull();
    mocks.status = null;
    expect(await scanHoldMessage('documents', 'a.pdf')).toBeNull();
  });
});
