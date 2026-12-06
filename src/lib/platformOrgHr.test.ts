import { afterEach, describe, expect, it, vi } from 'vitest';

const http = vi.hoisted(() => ({ calls: [] as unknown[][], answer: null as unknown }));
vi.mock('./supabase', () => ({ supabase: {} }));
vi.mock('./adminApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./adminApi')>()),
  apiRequest: (...args: unknown[]) => {
    http.calls.push(args);
    return Promise.resolve(http.answer);
  },
}));

import { enableOrgHr, getOrgHr, hrEnableable, withOrgHr } from './platformOrgHr';
import { enableCrmHr, getCrmHr } from './platformCrm';

afterEach(() => {
  http.calls = [];
  http.answer = null;
});

const enabling = { state: 'enabling' as const, module_status: 'active', hr_tenant_id: null };

describe('HR & Payroll per organisation (Accounting, CRM)', () => {
  it("CRM: switches it on by the platform tenant's ID and says how many admins were sent", async () => {
    http.answer = { organization: { platform_tenant_id: 't-1', hr: enabling, admins_invited: 1 } };
    expect(await enableCrmHr('t-1')).toEqual({ hr: enabling, admins_invited: 1 });
    expect(http.calls).toEqual([['POST', '/platform/crm/hr/t-1/enable']]);
    http.answer = { organization: { platform_tenant_id: 't-1', hr: enabling } };
    expect((await enableCrmHr('t-1')).admins_invited).toBe(0);
    http.answer = { organization: {} };
    await expect(enableCrmHr('t-1')).rejects.toThrow(/does not understand/);
  });

  it('CRM: reads one HR state by the platform tenant', async () => {
    http.answer = { organization: { platform_tenant_id: 't-1', hr: { ...enabling, state: 'on' } } };
    expect((await getCrmHr('t-1')).state).toBe('on');
    expect(http.calls).toEqual([['GET', '/platform/crm/hr/t-1']]);
  });

  it('builds the path from the product, and encodes the tenant', async () => {
    http.answer = { organization: { hr: enabling, admins_invited: 2 } };
    await enableOrgHr('accounting', 'a/b');
    http.answer = { organization: { hr: enabling } };
    await getOrgHr('accounting', 'a/b');
    expect(http.calls).toEqual([['POST', '/platform/accounting/hr/a%2Fb/enable'], ['GET', '/platform/accounting/hr/a%2Fb']]);
  });

  it('replaces one HR state in a list; Enable only for an active organisation with a platform account', () => {
    const off = { ...enabling, state: 'off' as const, module_status: null };
    const list = [{ platform_tenant_id: 't-1', hr: off }, { platform_tenant_id: 't-2', hr: off }];
    expect(withOrgHr(list, 't-2', enabling).map((o) => o.hr.state)).toEqual(['off', 'enabling']);
    expect(hrEnableable({ status: 'active', platform_tenant_id: 't-1' })).toBe(true);
    expect(hrEnableable({ status: 'suspended', platform_tenant_id: 't-1' })).toBe(false);
    expect(hrEnableable({ status: 'active', platform_tenant_id: null })).toBe(false);
  });
});
