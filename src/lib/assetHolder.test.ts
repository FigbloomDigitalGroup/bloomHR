import { describe, expect, it } from 'vitest';
import { assetHolder, assignmentFor } from './assetHolder';

const employees = [{ id: 'e1', 'Employee Number': 'E1', 'First Name': 'Esther', 'Last Name': 'One' }];

describe('assetHolder', () => {
  it('a linked employee shows as they are now, marked linked', () => {
    expect(assetHolder({ assigned_employee_id: 'e1', assigned_to: 'Old Name (E1)' }, employees)).toEqual({ label: 'Esther One (E1)', linked: true });
  });
  it('a linked employee not loaded here falls back to the saved text', () => {
    expect(assetHolder({ assigned_employee_id: 'e9', assigned_to: 'Eric Two (E2)' }, employees)).toEqual({ label: 'Eric Two (E2)', linked: true });
  });
  it('legacy free text still displays, not linked', () => {
    expect(assetHolder({ assigned_to: ' Front desk ' }, employees)).toEqual({ label: 'Front desk', linked: false });
  });
  it('nobody', () => {
    expect(assetHolder({ assigned_to: '  ' })).toBeNull();
    expect(assetHolder({})).toBeNull();
  });
});

describe('assignmentFor', () => {
  it('sets the link, the name as text and when', () => {
    const now = new Date('2026-12-14T08:00:00Z');
    expect(assignmentFor({ id: 'e1', firstName: 'Esther', lastName: 'One', employeeNumber: 'E1' }, now))
      .toEqual({ assigned_employee_id: 'e1', assigned_to: 'Esther One (E1)', assigned_at: '2026-12-14T08:00:00.000Z' });
  });
  it('clears all three when nobody is chosen', () => {
    expect(assignmentFor(null)).toEqual({ assigned_employee_id: null, assigned_to: '', assigned_at: null });
  });
});
