import { apiRequest } from './adminApi';

// Figbloom Support in the console (/support): tickets worked through Figbloom Helpdesk's console API, by bloomHR's
// backend (platform_helpdesk_routes.js), which checks the console role and sends the staff member's own email.
// Helpdesk's own role for that person (Support admin, Support agent, Technical) decides what each list holds.

export type TicketKind = 'QUESTION' | 'PROBLEM' | 'ACCOUNT_BILLING' | 'FEEDBACK';
export type TicketStatus = 'NEW' | 'OPEN' | 'WAITING_ON_CUSTOMER' | 'RESOLVED' | 'CLOSED';
export type TicketPriority = 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';
export type FeedbackStatus = 'NEW' | 'REVIEWED' | 'PLANNED' | 'DECLINED';
export type SupportRole = 'ADMIN' | 'AGENT' | 'TECHNICAL';

export const STATUSES: TicketStatus[] = ['NEW', 'OPEN', 'WAITING_ON_CUSTOMER', 'RESOLVED', 'CLOSED'];
export const PRIORITIES: TicketPriority[] = ['LOW', 'NORMAL', 'HIGH', 'URGENT'];
export const FEEDBACK_STATUSES: FeedbackStatus[] = ['NEW', 'REVIEWED', 'PLANNED', 'DECLINED'];
export const SUPPORT_ROLES: SupportRole[] = ['ADMIN', 'AGENT', 'TECHNICAL'];

export const STATUS_LABELS: Record<TicketStatus, string> = {
  NEW: 'New', OPEN: 'Open', WAITING_ON_CUSTOMER: 'Waiting on customer', RESOLVED: 'Resolved', CLOSED: 'Closed',
};
export const PRIORITY_LABELS: Record<TicketPriority, string> = { LOW: 'Low', NORMAL: 'Normal', HIGH: 'High', URGENT: 'Urgent' };
export const FEEDBACK_LABELS: Record<FeedbackStatus, string> = { NEW: 'New', REVIEWED: 'Reviewed', PLANNED: 'Planned', DECLINED: 'Declined' };
export const ROLE_LABELS: Record<SupportRole, string> = { ADMIN: 'Support admin', AGENT: 'Support agent', TECHNICAL: 'Technical' };

/** The queues, separated by concern. Feedback is the Support admin's alone. */
export interface SupportView {
  id: string;
  label: string;
  path: string;
  /** none: every concern this person sees */
  kind?: TicketKind;
  /** fixed to the signed-in person's own requests */
  mine?: boolean;
  adminOnly?: boolean;
}
export const SUPPORT_VIEWS: SupportView[] = [
  { id: 'mine', label: 'Assigned to me', path: '/support/mine', mine: true },
  { id: 'all', label: 'All requests', path: '/support/all' },
  { id: 'problems', label: 'Technical problems', path: '/support/problems', kind: 'PROBLEM' },
  { id: 'enquiries', label: 'General enquiries', path: '/support/enquiries', kind: 'QUESTION' },
  { id: 'billing', label: 'Account and billing', path: '/support/billing', kind: 'ACCOUNT_BILLING' },
  { id: 'feedback', label: 'Feedback', path: '/support/feedback', kind: 'FEEDBACK', adminOnly: true },
];

/** The Support admin's settings (team and SLA). */
/** Where Support opens, and where a company's requests are listed (?tenantId=). */
export const SUPPORT_HOME = '/support/all';
export const SUPPORT_SETTINGS_PATH = '/support/settings';

/** The page for one ticket; Helpdesk's STAFF_TICKET_URL is https://console.figbloom.org/support/tickets/{number}. */
export const ticketPath = (n: number) => `/support/tickets/${n}`;

export interface TicketRow {
  number: number;
  ref: string;
  kind: TicketKind;
  subject: string;
  status: TicketStatus;
  priority: TicketPriority;
  feedbackStatus: FeedbackStatus | null;
  escalated: boolean;
  requester: string;
  assignee: string | null;
  customerTenantId: string | null;
  sourceProduct: string | null;
  overdue: boolean;
  resolutionDueAt: string | null;
  createdAt: string;
}

export interface TicketMessage {
  kind: 'REPLY' | 'NOTE';
  body: string;
  author: string | null;
  fromCustomer: boolean;
  createdAt: string;
}

export interface Ticket extends Omit<TicketRow, 'requester' | 'assignee' | 'escalated'> {
  description: string;
  escalatedAt: string | null;
  channel: string;
  requester: { name: string; email: string | null };
  assignee: { name: string } | null;
  sourcePage: string | null;
  firstResponseDueAt: string | null;
  firstRespondedAt: string | null;
  resolvedAt: string | null;
  messages: TicketMessage[];
  history: { field: string; from: string | null; to: string | null; by: string | null; at: string }[];
}

export interface TeamMember {
  name: string;
  email?: string;
  role: SupportRole;
}

export interface TicketDetail {
  ticket: Ticket;
  team: TeamMember[];
}

export interface Badge {
  newUnassigned: number;
  overdue: number;
  mine: number;
  feedbackNew: number;
  total: number;
}

export interface CompanySummary {
  tenantId: string;
  open: number;
  overdue: number;
  oldestOpen: { ref: string; number: number; createdAt: string } | null;
}

export interface SlaRow {
  priority: TicketPriority;
  firstResponseMinutes: number;
  resolutionMinutes: number;
  standard: { firstResponseMinutes: number; resolutionMinutes: number };
}

export interface TicketFilters {
  kind?: TicketKind;
  status?: TicketStatus | 'ACTIVE';
  priority?: TicketPriority;
  assignee?: string;
  overdue?: boolean;
  q?: string;
  tenantId?: string;
  feedbackStatus?: FeedbackStatus;
}

const BASE = '/platform/support';

export function ticketsQuery(f: TicketFilters): string {
  const p = new URLSearchParams();
  if (f.kind) p.set('kind', f.kind);
  if (f.status) p.set('status', f.status);
  if (f.priority) p.set('priority', f.priority);
  if (f.assignee) p.set('assignee', f.assignee);
  if (f.overdue) p.set('overdue', '1');
  if (f.q?.trim()) p.set('q', f.q.trim().slice(0, 100));
  if (f.tenantId) p.set('tenantId', f.tenantId);
  if (f.feedbackStatus) p.set('feedbackStatus', f.feedbackStatus);
  const s = p.toString();
  return s ? `?${s}` : '';
}

export const supportMe = () => apiRequest<{ supportAdmin: boolean }>('GET', `${BASE}/me`);
export const supportBadge = () => apiRequest<Badge>('GET', `${BASE}/badge`);
export const listTickets = (f: TicketFilters) =>
  apiRequest<{ tickets: TicketRow[] }>('GET', `${BASE}/tickets${ticketsQuery(f)}`).then((r) => r.tickets ?? []);
export const getTicket = (n: number) => apiRequest<TicketDetail>('GET', `${BASE}/tickets/${n}`);
export const changeTicket = (
  n: number,
  change: { status?: TicketStatus; priority?: TicketPriority; assigneeEmail?: string | null; feedbackStatus?: FeedbackStatus }
) => apiRequest<TicketDetail>('PATCH', `${BASE}/tickets/${n}`, change);
export const addMessage = (n: number, kind: 'REPLY' | 'NOTE', body: string) =>
  apiRequest<TicketDetail>('POST', `${BASE}/tickets/${n}/messages`, { kind, body });
export const companySummary = (tenantId: string) =>
  apiRequest<CompanySummary>('GET', `${BASE}/summary?tenantId=${encodeURIComponent(tenantId)}`);
export const getSla = () => apiRequest<{ sla: SlaRow[] }>('GET', `${BASE}/sla`).then((r) => r.sla ?? []);
export const setSla = (body: { priority: TicketPriority; firstResponseMinutes: number; resolutionMinutes: number } | { restoreStandard: true }) =>
  apiRequest<{ sla: SlaRow[] }>('PUT', `${BASE}/sla`, body).then((r) => r.sla ?? []);
export const getTeam = () => apiRequest<{ team: TeamMember[] }>('GET', `${BASE}/team`).then((r) => r.team ?? []);
export const setTeam = (body: { email: string; name?: string; role: SupportRole | null }) =>
  apiRequest<{ team: TeamMember[] }>('PUT', `${BASE}/team`, body).then((r) => r.team ?? []);

/** Support-hours minutes as "4h", "1 day 2h" (a support day is 10 hours, 08:00-18:00 EAT). */
export function supportDuration(minutes: number): string {
  const days = Math.floor(minutes / 600);
  const rest = minutes % 600;
  const h = Math.floor(rest / 60);
  const m = rest % 60;
  const parts = [days ? `${days} day${days === 1 ? '' : 's'}` : '', h ? `${h}h` : '', m ? `${m}m` : ''].filter(Boolean);
  return parts.join(' ') || '0m';
}

/** The staff portal's Help: Figbloom Helpdesk's Get help form, with the product, the company's platform ID and the page. */
export const HELP_URL = 'https://erp.figbloom.org/help/new';

export function helpUrl(platformTenantId: string | null, page: string): string {
  const p = new URLSearchParams({ product: 'hr' });
  if (platformTenantId) p.set('company', platformTenantId);
  if (page) p.set('page', page);
  return `${HELP_URL}?${p.toString()}`;
}
