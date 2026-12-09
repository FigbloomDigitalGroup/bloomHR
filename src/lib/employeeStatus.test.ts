import { describe, expect, it } from 'vitest';
import { employmentState, inEmployeeView, isCurrentStaff, localToday } from './employeeStatus';

const TODAY = '2026-11-13';

describe('employmentState', () => {
  it('a Terminated or Inactive status means they have left, whatever the date says', () => {
    expect(employmentState({ Status: 'Terminated', 'Termination Date': null }, TODAY)).toBe('former');
    expect(employmentState({ Status: ' inactive ' }, TODAY)).toBe('former');
    // the case that locked a reinstated employee out: the date cleared, the status left behind
    expect(employmentState({ Status: 'Terminated', 'Termination Date': '' }, TODAY)).toBe('former');
  });

  it('a termination date that has passed means they have left; one still to come, that they are leaving', () => {
    expect(employmentState({ Status: 'Active', 'Termination Date': '2026-11-03' }, TODAY)).toBe('former');
    expect(employmentState({ Status: 'Active', 'Termination Date': '2026-11-13' }, TODAY)).toBe('leaving');
    expect(employmentState({ Status: 'Active', 'Termination Date': '2026-12-31T00:00:00' }, TODAY)).toBe('leaving');
  });

  it('no termination and no leaver status: current', () => {
    expect(employmentState({ Status: 'Active', 'Termination Date': null }, TODAY)).toBe('current');
    expect(employmentState({}, TODAY)).toBe('current');
  });
});

describe('inEmployeeView', () => {
  const current = { Status: 'Active' };
  const leaving = { Status: 'Active', 'Termination Date': '2026-12-01' };
  const former = { Status: 'Terminated', 'Termination Date': '2026-11-03' };

  it('current keeps everyone still working (those leaving included); former only those who have left; all everyone', () => {
    const list = [current, leaving, former];
    expect(list.filter((e) => inEmployeeView(e, 'current', TODAY))).toEqual([current, leaving]);
    expect(list.filter((e) => inEmployeeView(e, 'former', TODAY))).toEqual([former]);
    expect(list.filter((e) => inEmployeeView(e, 'all', TODAY))).toEqual(list);
  });
});

describe('isCurrentStaff', () => {
  it('drops anyone whose termination date is today or past, or whose status says they left', () => {
    expect(isCurrentStaff({ Status: 'Active', 'Termination Date': '2026-11-03' }, TODAY)).toBe(false);
    expect(isCurrentStaff({ Status: 'Active', 'Termination Date': '2026-11-13' }, TODAY)).toBe(false);
    expect(isCurrentStaff({ Status: 'Terminated' }, TODAY)).toBe(false);
    expect(isCurrentStaff({ Status: 'Resigned' }, TODAY)).toBe(false);
    expect(isCurrentStaff({ status: 'Dismissed' }, TODAY)).toBe(false);
    expect(isCurrentStaff({ status: 'Active', terminationDate: '2026-01-01' }, TODAY)).toBe(false);
    expect(isCurrentStaff({ status: 'Active', hasLeft: true }, TODAY)).toBe(false);
  });

  it('keeps current staff and those leaving later', () => {
    expect(isCurrentStaff({ Status: 'Active' }, TODAY)).toBe(true);
    expect(isCurrentStaff({ Status: 'Probation', 'Termination Date': '2026-11-14' }, TODAY)).toBe(true);
    expect(isCurrentStaff({ Status: 'Active', 'Termination Date': 'not a date' }, TODAY)).toBe(true);
    expect(isCurrentStaff({}, TODAY)).toBe(true);
  });
});

it('localToday is the local calendar day', () => {
  expect(localToday(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
});
