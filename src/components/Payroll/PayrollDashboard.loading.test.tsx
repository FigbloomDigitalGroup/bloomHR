import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

// Opening Payroll: the month's data is asked for together, not one request after another, and the Excel and PDF
// libraries are left until someone wants a file.
const loaded = vi.hoisted(() => [] as string[]);
vi.mock('xlsx', () => (loaded.push('xlsx'), {}));
vi.mock('jspdf', () => (loaded.push('jspdf'), { default: class {}, jsPDF: class {} }));
vi.mock('html2pdf.js', () => (loaded.push('html2pdf'), { default: () => ({}) }));

const db = vi.hoisted(() => ({ asked: [] as string[], hold: null as null | Promise<void> }));
vi.mock('../../lib/supabase', () => {
  const request = (name: string) => {
    const b: Record<string, unknown> = {};
    let columns = '';
    for (const k of ['eq', 'in', 'is', 'or', 'not', 'gt', 'gte', 'lt', 'lte', 'order', 'range', 'limit', 'ilike']) b[k] = () => b;
    b.select = (c = '') => ((columns = c), b);
    b.single = b.maybeSingle = () => answer(null);
    b.then = (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => answer(name === 'statutory_rates_on' ? {} : []).then(ok, ko);
    const answer = async (data: unknown) => {
      db.asked.push(columns ? `${name}:${columns}` : name);
      // the full employee list is slow: whatever waits for it is not asked yet
      if (name === 'employees' && columns === '*') await db.hold;
      return { data, error: null };
    };
    return b;
  };
  const channel = { on: () => channel, subscribe: () => channel, unsubscribe: () => {} };
  return {
    supabase: {
      from: request, rpc: request, channel: () => channel, removeChannel: () => {},
      auth: {
        getUser: () => Promise.resolve({ data: { user: { id: 'u1' } }, error: null }),
        getSession: () => Promise.resolve({ data: { session: null } }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
      },
    },
  };
});

import PayrollDashboard from './PayrollDashboard';
import { createQueryClient } from '../../lib/queryClient';

let release = () => {};
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db.asked = [];
  db.hold = new Promise<void>((r) => (release = r));
});
afterEach(cleanup);

describe('opening Payroll', () => {
  it("asks for the month's data together, without the Excel and PDF libraries", async () => {
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter initialEntries={['/payroll']}><PayrollDashboard /></MemoryRouter>
      </QueryClientProvider>
    );
    const names = () => db.asked.map((a) => a.split(':')[0]);
    // the employee list has not answered, yet the rest was asked for already
    await waitFor(() => expect(names()).toEqual(expect.arrayContaining([
      'employee_deductions', 'employee_loans', 'employee_earnings', 'leave_pay_deductions', 'absence_pay_deductions',
      'final_pay_months', 'leave_payouts_due', 'work_month_settlement', 'lst_paid_this_year', 'company_pay_items',
    ])));
    expect(screen.getByText('Loading employee data')).toBeTruthy();

    release();
    await waitFor(() => expect(screen.queryByText('Loading employee data')).toBeNull());
    expect(loaded).toEqual([]);
  });
});
