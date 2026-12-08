import { describe, expect, it } from 'vitest';
import { SUPPORT_VIEWS, helpUrl, supportHome, ticketActions, viewsFor, supportDuration, ticketPath, ticketsQuery } from './platformSupport';

describe('Figbloom Support in the console', () => {
  it('has the queues by concern, with Feedback for the Support admin only', () => {
    const byKind = Object.fromEntries(SUPPORT_VIEWS.filter((v) => v.kind).map((v) => [v.kind, v]));
    expect(byKind.PROBLEM.label).toBe('Technical problems');
    expect(byKind.QUESTION.label).toBe('General enquiries');
    expect(byKind.ACCOUNT_BILLING.label).toBe('Account and billing');
    expect(byKind.FEEDBACK.roles).toEqual(['ADMIN']);
  });

  it('shows each Helpdesk role its own views', () => {
    const ids = (r: Parameters<typeof viewsFor>[0]) => viewsFor(r).map((v) => v.id);
    expect(ids('TECHNICAL')).toEqual(['my-problems']);
    expect(viewsFor('TECHNICAL')[0]).toMatchObject({ kind: 'PROBLEM', mine: true });
    expect(ids('AGENT')).toEqual(['mine', 'all', 'problems', 'enquiries', 'billing']);
    expect(ids('VIEWER')).toEqual(ids('AGENT'));
    expect(ids('ADMIN')).toEqual([...ids('AGENT'), 'feedback']);
    // an older Helpdesk that doesn't say: a Support agent's views, nothing admin-only
    expect(ids(null)).toEqual(ids('AGENT'));
    expect(supportHome('TECHNICAL')).toBe('/support/my-problems');
  });

  it("limits a ticket's actions by role", () => {
    expect(ticketActions('TECHNICAL')).toEqual({ reply: true, status: true, priority: false, assign: false, handBack: true, feedback: false });
    expect(ticketActions('AGENT')).toMatchObject({ reply: true, priority: true, assign: true, handBack: false, feedback: false });
    expect(ticketActions('VIEWER')).toMatchObject({ reply: false, status: false, priority: false, assign: false });
    expect(ticketActions('ADMIN').feedback).toBe(true);
    expect(ticketActions(null)).toEqual(ticketActions('AGENT'));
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
    expect(helpUrl('pt-1', 'https://hr.figbloom.org/staff')).toBe(
      'https://erp.figbloom.org/help/new?product=hr&company=pt-1&page=https%3A%2F%2Fhr.figbloom.org%2Fstaff'
    );
  });

  it("sends only the page's origin and path, never its query string or hash", () => {
    const url = new URL(helpUrl('pt-1', 'https://hr.figbloom.org/staff/leave?token=abc&q=salary#section'));
    expect(url.searchParams.get('page')).toBe('https://hr.figbloom.org/staff/leave');
    expect(url.toString()).not.toContain('token');
    expect(url.toString()).not.toContain('section');
    expect(new URL(helpUrl(null, 'not a url')).searchParams.has('page')).toBe(false);
    expect(helpUrl(null, '')).toBe('https://erp.figbloom.org/help/new?product=hr');
  });
});
