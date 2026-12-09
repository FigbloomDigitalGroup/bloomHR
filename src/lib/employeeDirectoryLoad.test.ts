import { beforeEach, describe, expect, it, vi } from 'vitest';

const results: Record<string, { data: unknown; error: unknown }> = {};
const calls: string[] = [];

vi.mock('./supabase', () => ({
  supabase: {
    from: (table: string) => {
      calls.push(table);
      // like the API: the requested range of rows, at most 1000 per request
      const range = (from: number, to: number) => {
        const r = results[table];
        const rows = Array.isArray(r.data) ? r.data.slice(from, Math.min(to + 1, from + 1000)) : r.data;
        return Promise.resolve({ data: rows, error: r.error });
      };
      const chain = { select: () => chain, order: () => chain, range };
      return chain;
    },
    rpc: (fn: string) => {
      calls.push(fn);
      return Promise.resolve(results[fn]);
    },
  },
}));

import { describeLoadError, loadEmployeeDirectory } from './employeeDirectory';

const row = { 'Employee Number': '005', 'First Name': 'Mike', 'Last Name': 'Otieno', 'Job Title': 'Accountant' };

beforeEach(() => {
  calls.length = 0;
  results.former_employee_numbers = { data: [], error: null };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('loadEmployeeDirectory', () => {
  it('reads employee_directory when it works', async () => {
    results.employee_directory = { data: [row], error: null };
    const list = await loadEmployeeDirectory();
    expect(list.map((e) => e.fullName)).toEqual(['Mike Otieno']);
    expect(calls).toEqual(['employee_directory', 'former_employee_numbers']);
  });

  it('reads past the 1000-row cap of a single request', async () => {
    const rows = Array.from({ length: 2500 }, (_, i) => ({ ...row, 'Employee Number': String(i + 1) }));
    results.employee_directory = { data: rows, error: null };
    expect(await loadEmployeeDirectory()).toHaveLength(2500);
    expect(calls).toEqual(['employee_directory', 'employee_directory', 'employee_directory', 'former_employee_numbers']);
  });

  it('falls back to the employees table when the directory cannot be read', async () => {
    results.employee_directory = { data: null, error: { message: 'relation "employee_directory" does not exist', code: '42P01' } };
    results.employees = { data: [row], error: null };
    const list = await loadEmployeeDirectory();
    expect(list).toHaveLength(1);
    expect(calls).toEqual(['employee_directory', 'employees', 'former_employee_numbers']);
  });

  it('marks who has left, so pickers can leave them out; without the function everyone is current', async () => {
    results.employee_directory = { data: [row, { ...row, 'Employee Number': '006' }], error: null };
    results.former_employee_numbers = { data: ['006'], error: null };
    expect((await loadEmployeeDirectory()).map((e) => Boolean(e.hasLeft))).toEqual([false, true]);

    results.former_employee_numbers = { data: null, error: { message: 'function does not exist', code: '42883' } };
    expect((await loadEmployeeDirectory()).map((e) => Boolean(e.hasLeft))).toEqual([false, false]);
  });

  it('reports the real error when both fail, and recovers on the next call', async () => {
    results.employee_directory = { data: null, error: { message: 'permission denied', code: '42501' } };
    results.employees = { data: null, error: { message: 'permission denied for table employees', code: '42501' } };
    await expect(loadEmployeeDirectory()).rejects.toMatchObject({ code: '42501' });

    results.employee_directory = { data: [row], error: null };
    await expect(loadEmployeeDirectory()).resolves.toHaveLength(1);
  });
});

describe('describeLoadError', () => {
  it('uses the message of database error objects, which are not Error instances', () => {
    expect(describeLoadError({ message: 'permission denied', code: '42501', hint: 'check RLS' })).toBe(
      'permission denied - check RLS - (42501)'
    );
    expect(describeLoadError(new Error('boom'))).toBe('boom');
    expect(describeLoadError(null)).toBe('Unknown error');
  });
});
