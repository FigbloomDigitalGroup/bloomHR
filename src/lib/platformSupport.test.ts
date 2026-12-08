import { describe, expect, it } from 'vitest';
import { SUPPORT_VIEWS, helpUrl, supportDuration, ticketPath, ticketsQuery } from './platformSupport';

describe('Figbloom Support in the console', () => {
  it('has the queues by concern, with Feedback for the Support admin only', () => {
    const byKind = Object.fromEntries(SUPPORT_VIEWS.filter((v) => v.kind).map((v) => [v.kind, v]));
    expect(byKind.PROBLEM.label).toBe('Technical problems');
    expect(byKind.QUESTION.label).toBe('General enquiries');
    expect(byKind.ACCOUNT_BILLING.label).toBe('Account and billing');
    expect(byKind.FEEDBACK.adminOnly).toBe(true);
    expect(SUPPORT_VIEWS.filter((v) => v.adminOnly)).toHaveLength(1);
  });

  it('opens a ticket at the path Helpdesk links to', () => {
    expect(ticketPath(42)).toBe('/support/tickets/42');
  });

  it('builds the list query from the filters it has', () => {
    expect(ticketsQuery({})).toBe('');
    expect(ticketsQuery({ kind: 'PROBLEM', assignee: 'me', overdue: true, q: '  HD-12 ', tenantId: 't1' })).toBe(
      '?kind=PROBLEM&assignee=me&overdue=1&q=HD-12&tenantId=t1'
    );
  });

  it('shows support-hours minutes with a 10-hour day', () => {
    expect(supportDuration(60)).toBe('1h');
    expect(supportDuration(600)).toBe('1 day');
    expect(supportDuration(3000)).toBe('5 days');
    expect(supportDuration(665)).toBe('1 day 1h 5m');
  });

  it("links the staff portal's Help to Get help with the company and the page", () => {
    expect(helpUrl('pt-1', 'https://hr.figbloom.org/staff?tab=leave')).toBe(
      'https://erp.figbloom.org/help/new?product=hr&company=pt-1&page=https%3A%2F%2Fhr.figbloom.org%2Fstaff%3Ftab%3Dleave'
    );
    expect(helpUrl(null, '')).toBe('https://erp.figbloom.org/help/new?product=hr');
  });
});
