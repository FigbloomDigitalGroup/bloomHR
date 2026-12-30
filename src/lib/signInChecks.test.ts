// checkCanSignIn (src/lib/signInChecks.ts) for a login with no profile: "no company yet" only when the database says the
// person belongs to none; with a company, or no answer, the sign-in is refused as before.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ single: vi.fn(), rpc: vi.fn(), signOut: vi.fn() }));
vi.mock('./supabase', () => {
  const q = { select: () => q, eq: () => q, single: db.single, maybeSingle: async () => ({ data: null, error: null }) };
  return { supabase: { from: () => q, rpc: db.rpc, auth: { signOut: db.signOut } } };
});

import { checkCanSignIn } from './signInChecks';

const check = () => checkCanSignIn('u1', 'invited@example.com');

beforeEach(() => {
  Object.values(db).forEach((m) => m.mockReset());
  db.single.mockResolvedValue({ data: null, error: { code: 'PGRST116' } });
});

describe('a login with no profile', () => {
  it('belongs to no company: says so, and stays signed in', async () => {
    db.rpc.mockResolvedValue({ data: [], error: null });
    expect(await check()).toMatchObject({ ok: false, noCompany: true });
    expect(db.rpc).toHaveBeenCalledWith('my_companies');
    expect(db.signOut).not.toHaveBeenCalled();
  });
  it('belongs to a company (one that is paused, say): refused, not "no company"', async () => {
    db.rpc.mockResolvedValue({ data: [{ tenant_id: 't1' }], error: null });
    expect(await check()).toEqual({ ok: false, message: 'Your account could not be loaded. Please try again.' });
  });
  it('the companies could not be read: refused, not "no company"', async () => {
    db.rpc.mockResolvedValue({ data: null, error: { message: 'offline' } });
    expect(await check()).toEqual({ ok: false, message: 'Your account could not be loaded. Please try again.' });
  });
});

describe('a login with a profile', () => {
  it('suspended: refused and signed out, without asking for companies', async () => {
    db.single.mockResolvedValue({ data: { role: 'ADMIN', account_status: 'SUSPENDED' }, error: null });
    expect(await check()).toMatchObject({ ok: false });
    expect(db.signOut).toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
  });
  it('active admin: may sign in', async () => {
    db.single.mockResolvedValue({ data: { role: 'ADMIN', account_status: 'ACTIVE' }, error: null });
    expect(await check()).toMatchObject({ ok: true });
  });
});
