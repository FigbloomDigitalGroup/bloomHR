import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

vi.mock('../../lib/supabase', () => ({ supabase: {} }));

import LeaveDocuments from './LeaveDocuments';

// A doctor's letter can go on sick leave even when the company's Sick Leave asks for no document.
const sick = (status: string, document_path: string | null = null) => ({
  id: 'l1',
  'Leave Type': 'Sick Leave',
  'Start Date': '2026-12-07',
  days: 2,
  status,
  document_path,
  document_name: document_path ? 'letter.pdf' : null,
});

afterEach(cleanup);

describe('LeaveDocuments with no document rule', () => {
  it('offers to add a document to an open application', () => {
    render(<LeaveDocuments app={sick('pending')} rule={undefined} canAdd />);
    expect(screen.getByRole('button', { name: /Add a document/ })).toBeTruthy();
  });

  it('offers nothing to someone who cannot add, or on a rejected or cancelled application', () => {
    render(<LeaveDocuments app={sick('pending')} rule={undefined} canAdd={false} />);
    render(<LeaveDocuments app={sick('Rejected')} rule={undefined} canAdd />);
    render(<LeaveDocuments app={sick('cancelled')} rule={undefined} canAdd />);
    expect(screen.queryByRole('button', { name: /Add a document/ })).toBeNull();
  });

  it('shows the document once it is added, with no second add button', () => {
    render(<LeaveDocuments app={sick('approved', 't/u/x.pdf')} rule={undefined} canAdd />);
    expect(screen.getByRole('button', { name: /Document/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Add a document/ })).toBeNull();
  });
});
