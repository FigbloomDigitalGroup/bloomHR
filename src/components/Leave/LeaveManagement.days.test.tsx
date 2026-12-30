import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// The leave days at the top are the staff's balances, known on every tab: they used to be 0 until Leave Balances was
// opened. Only that tab saves missing balance rows.
const db = vi.hoisted(() => ({ rows: {} as Record<string, unknown[]>, fails: [] as string[], upsert: vi.fn() }));
vi.mock('../../hooks/usePermissions', () => ({
  usePermissions: () => ({
    userRole: 'ADMIN', permissions: [], loading: false,
    hasPermission: () => true, hasAnyPermission: () => true, hasAllPermissions: () => true,
  }),
}));
vi.mock('../../lib/supabase', () => {
  const builder = (table: string) => {
    const b: Record<string, unknown> = {};
    for (const k of ['select', 'eq', 'in', 'is', 'or', 'not', 'gte', 'lte', 'ilike', 'order', 'range', 'limit']) b[k] = () => b;
    b.upsert = (rows: Record<string, unknown>[]) => {
      db.upsert(rows);
      return { select: () => Promise.resolve({ data: rows.map((r, i) => ({ ...r, id: `new${i}`, remaining_days: Number(r.accrued_days) - Number(r.used_days) })), error: null }) };
    };
    b.single = b.maybeSingle = () => Promise.resolve({ data: null, error: null });
    b.then = (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
      Promise.resolve(db.fails.includes(table) ? { data: null, error: { message: 'no' } } : { data: db.rows[table] ?? [], error: null }).then(ok, ko);
    return b;
  };
  const channel = { on: () => channel, subscribe: () => channel, unsubscribe: () => Promise.resolve() };
  return { supabase: { from: builder, rpc: () => Promise.resolve({ data: null, error: null }), channel: () => channel, removeChannel: () => Promise.resolve() } };
});
vi.mock('../../lib/leaveYearDb', () => ({ loadLeaveYearSettings: () => Promise.resolve({ start_month: 1 }) }));
vi.mock('../../lib/approvals', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/approvals')>()),
  loadApprovalChains: () => Promise.resolve({}),
}));
vi.mock('./LeaveYearSetting', () => ({ default: () => null }));
vi.mock('./LeaveForfeitReport', () => ({ default: () => null }));
vi.mock('./LeaveScheduler', () => ({ default: () => null }));
vi.mock('./LeaveDocuments', () => ({ default: () => null }));

import LeaveManagementSystem from './LeaveManagement';

const year = new Date().getFullYear();
const employee = (n: string) => ({ id: n, 'Employee Number': n, 'First Name': n, 'Last Name': 'X', 'Start Date': '2020-01-01' });
const card = (label: string) => screen.getByText(label).parentElement?.textContent;
const open = () => render(<LeaveManagementSystem selectedTown="" onTownChange={() => {}} selectedRegion="" onRegionChange={() => {}} />);

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db.upsert.mockReset();
  db.fails = [];
  db.rows = {
    leave_types: [{ id: 'lt1', name: 'Annual Leave', is_deductible: true, is_continuous: false }],
    current_leave_policies: [{ leave_type_id: 'lt1', days_allotted: 21, accrual_method: 'annual' }],
    employees: [employee('E1'), employee('E2')],
    leave_balances: [
      { id: 'b1', employee_number: 'E1', leave_type_id: 'lt1', year, month: 0, accrued_days: 21, carried_over_days: 0, used_days: 5.5, remaining_days: 15.5 },
      { id: 'b2', employee_number: 'E2', leave_type_id: 'lt1', year, month: 0, accrued_days: 21, carried_over_days: 0, used_days: 4, remaining_days: 17 },
      // someone who has left: not counted
      { id: 'b3', employee_number: 'GONE', leave_type_id: 'lt1', year, month: 0, accrued_days: 21, carried_over_days: 0, used_days: 9, remaining_days: 12 },
    ],
  };
});
afterEach(cleanup);

describe('the leave days at the top', () => {
  it("add up the staff's balances without opening Leave Balances", async () => {
    open();
    await waitFor(() => expect(card('Leave Days Used')).toContain('9.5'));
    expect(card('Leave Days Remaining')).toContain('32.5');
    expect(card('Leave Days Used')).toContain('Staff total, this leave year');
  });

  it('count someone with no balance row yet, saving it only on Leave Balances', async () => {
    db.rows.leave_balances = db.rows.leave_balances.slice(0, 1);
    open();
    await waitFor(() => expect(card('Leave Days Remaining')).toContain('36.5'));
    expect(db.upsert).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Leave Balances' }));
    await waitFor(() => expect(db.upsert).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(card('Leave Days Remaining')).toContain('36.5'));
  });

  it('show a dash, not 0, when they cannot be read', async () => {
    db.fails = ['leave_balances'];
    open();
    await waitFor(() => expect(card('Leave Days Used')).toContain('—'));
    await new Promise((r) => setTimeout(r, 50));
    expect(card('Leave Days Used')).toContain('—');
    expect(card('Leave Days Remaining')).toContain('—');
  });
});
