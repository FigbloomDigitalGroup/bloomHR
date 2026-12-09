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

import { getProductModules, setProductModule, switchExplain } from './platformProductModules';

const modules = {
  accounting: { on: true, status: 'active', set_up: true }, pos: { on: true, status: 'active', set_up: false }, projects: { on: false, status: null, set_up: false },
  operations: { on: false, status: null, set_up: false },
};

afterEach(() => {
  http.calls = [];
  http.answer = null;
});

describe('POS and Projects per organisation', () => {
  it('reads and switches through the console backend', async () => {
    http.answer = { organization: { platform_tenant_id: 't 1', modules } };
    expect(await getProductModules('accounting', 't 1')).toEqual(modules);
    expect(await setProductModule('accounting', 't 1', 'pos', true)).toEqual(modules);
    expect(http.calls).toEqual([
      ['GET', '/platform/accounting/modules/t%201'],
      ['PUT', '/platform/accounting/modules/t%201/pos', { on: true }],
    ]);
  });

  it("refuses an answer it doesn't understand", async () => {
    http.answer = { organization: {} };
    await expect(getProductModules('accounting', 't')).rejects.toThrow(/does not understand/);
  });

  it('the confirm dialog says Accounting comes with POS', () => {
    expect(switchExplain('pos', true)).toMatch(/Accounting is switched on too/);
    expect(switchExplain('projects', true)).not.toMatch(/Accounting/);
    expect(switchExplain('pos', false)).toMatch(/can't use Figbloom POS/);
  });

  it('the confirm dialog says Accounting comes with Operations, and switches it through the same route', async () => {
    expect(switchExplain('operations', true)).toMatch(/Accounting is switched on too, because Operations needs it/);
    expect(switchExplain('operations', false)).toMatch(/can't use Figbloom Operations/);
    http.answer = { organization: { platform_tenant_id: 't', modules } };
    await setProductModule('accounting', 't', 'operations', false);
    expect(http.calls).toEqual([['PUT', '/platform/accounting/modules/t/operations', { on: false }]]);
  });
});
