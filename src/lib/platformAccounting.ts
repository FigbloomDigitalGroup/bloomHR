import { ApiError, apiRequest } from './adminApi';
import type { FleetHr } from './platformFleet';

// Figbloom Accounting's organisations in the console (/platform/accounting/organizations; ERP/ACCOUNTING_CONTRACT.md
// phase 3, the CRM_PLATFORM_CONTRACT pattern with product "accounting"). Accounting's own summaries (admin, members,
// invitations, expenses and invoices this month, open approvals, connected integrations, last activity: counts and
// names only, never an amount) joined by bloomHR's backend (platform_accounting_routes.js) to the platform's status for
// each organisation. Figbloom staff create organisations here (through Accounting); suspending and reactivating are
// decided on the Figbloom platform, as for CRM, and Accounting applies them. Nothing to approve. HR & Payroll per
// organisation (Off / Enabling / On, with Enable), as for Fleet companies.

// the same helper as CRM's: the form's field errors from a refused create, by field
export { fieldErrorsByPath } from './platformCrm';

export type AccountingAction = 'suspend' | 'reactivate';

/** As the backend allows. */
export const MAX_ACCOUNTING_REASON = 500;

/** The status tabs, in order (others show only when an organisation has one). */
export const ACCOUNTING_STATUSES = ['active', 'suspended'];

export const ACCOUNTING_STATUS_LABELS: Record<string, string> = {
  active: 'Active',
  suspended: 'Suspended',
  inactive: 'Inactive',
  pending: 'Waiting for approval',
  rejected: 'Not approved',
  unregistered: 'Not on the platform yet',
};

/** Accounting's counts for one organisation: numbers and names only, never an amount. null: Accounting didn't say. */
export interface AccountingCounts {
  active_members: number | null;
  pending_invitations: number | null;
  expenses_this_month: number | null;
  open_approvals: number | null;
  invoices_this_month: number | null;
  /** the connected integrations' names, e.g. ["eTIMS", "Paystack"] */
  connected_integrations: string[] | null;
}

export interface AccountingOrganisation {
  /** Accounting's own ID (Organization.id) */
  id: string;
  name: string;
  slug: string | null;
  /** Accounting's own status (follows the platform's decision once Accounting has applied it) */
  accounting_status: string | null;
  created_at: string | null;
  /** the first admin */
  admin_name: string | null;
  admin_email: string | null;
  counts: AccountingCounts;
  last_activity_at: string | null;
  /** the platform's ID as Accounting knows it: null until Accounting has registered the organisation */
  platform_organization_id: string | null;
  /** false: on the platform, but not in Accounting's list */
  in_accounting: boolean;
  /** the platform's organisation found for it; null until registered (or without the platform) */
  organization_id: string | null;
  /** the platform's decision; null until registered */
  status: string | null;
  status_reason: string | null;
  /** the platform's account (tenant) for it, where HR & Payroll is switched on; null until registered (or without the platform) */
  platform_tenant_id?: string | null;
  /** HR & Payroll for it; null without a platform account */
  hr?: AccountingHr | null;
}

/** off: not switched on; enabling: switched on, HR hasn't linked its company yet; on: linked; unknown: couldn't ask. */
export type AccountingHr = FleetHr;

export interface AccountingOrganisationsList {
  organizations: AccountingOrganisation[];
  truncated: boolean;
  /** whether the platform answered: without it the organisations show Accounting's own status and nothing can be changed */
  platform: { ok: true } | { ok: false; code: string; message: string };
}

export interface NewAccountingOrganisation {
  name: string;
  slug?: string;
  adminName: string;
  adminEmail: string;
}

/** Why the list could not be shown: Accounting is not connected (503), did not answer (502), or something else. */
export type AccountingProblem = 'not_connected' | 'unavailable' | 'other';

export function accountingProblem(err: unknown): AccountingProblem {
  if (err instanceof ApiError) {
    if (err.status === 503 || err.code === 'accounting_not_connected') return 'not_connected';
    if (err.status === 502 || err.code === 'accounting_unavailable') return 'unavailable';
  }
  return 'other';
}

const NOT_UNDERSTOOD = 'Figbloom Accounting sent something the console does not understand.';

const EMPTY_COUNTS: AccountingCounts = {
  active_members: null, pending_invitations: null, expenses_this_month: null, open_approvals: null, invoices_this_month: null,
  connected_integrations: null,
};

/** Always a counts object, so the page can read any count. */
const withCounts = (o: AccountingOrganisation): AccountingOrganisation => ({ ...o, counts: { ...EMPTY_COUNTS, ...(o.counts ?? {}) } });

export async function listAccountingOrganisations(): Promise<AccountingOrganisationsList> {
  const result = await apiRequest<AccountingOrganisationsList>('GET', '/platform/accounting/organizations');
  if (!Array.isArray(result?.organizations)) throw new Error(NOT_UNDERSTOOD);
  return {
    organizations: result.organizations.map(withCounts),
    truncated: !!result.truncated,
    platform: result.platform && result.platform.ok === false ? result.platform : { ok: true },
  };
}

/** Creates an organisation in Accounting (its admin is invited by Accounting). Field errors come back on the ApiError. */
export async function createAccountingOrganisation(input: NewAccountingOrganisation): Promise<AccountingOrganisation> {
  const slug = input.slug?.trim();
  const result = await apiRequest<{ organization?: AccountingOrganisation }>('POST', '/platform/accounting/organizations', {
    name: input.name.trim(),
    ...(slug ? { slug } : {}),
    adminName: input.adminName.trim(),
    adminEmail: input.adminEmail.trim(),
  });
  if (!result?.organization?.id) throw new Error(NOT_UNDERSTOOD);
  return withCounts(result.organization);
}

export async function setAccountingOrganisationStatus(
  organizationId: string,
  action: AccountingAction,
  reason: string
): Promise<{ organization_id: string; status: string; status_reason: string | null } | null> {
  const trimmed = reason.trim();
  const result = await apiRequest<{ organization?: { organization_id: string; status: string; status_reason: string | null } }>(
    'POST',
    `/platform/accounting/organizations/${encodeURIComponent(organizationId)}/status`,
    { action, ...(trimmed ? { reason: trimmed } : {}) }
  );
  return result.organization ?? null;
}

/** The status shown: the platform's decision, else Accounting's own, else not on the platform yet. */
export const statusOf = (o: AccountingOrganisation) => o.status ?? o.accounting_status ?? 'unregistered';

/**
 * What can be done to it now: suspend an active one, reactivate a suspended one. Nothing until the platform knows it
 * and its status came from the platform.
 */
export function accountingActions(o: AccountingOrganisation): AccountingAction[] {
  if (!o.organization_id || !o.status) return [];
  if (o.status === 'active') return ['suspend'];
  if (o.status === 'suspended') return ['reactivate'];
  return [];
}

/** Whether Accounting has registered it with the platform yet. */
export const registered = (o: AccountingOrganisation) => !!(o.platform_organization_id || o.organization_id);

/** The organisations with this status ('all' for any) whose name, slug, admin or ID match. */
export function filterOrganisations(
  list: AccountingOrganisation[],
  { status, search }: { status: string; search: string }
): AccountingOrganisation[] {
  const q = search.trim().toLowerCase();
  const matches = (o: AccountingOrganisation) =>
    o.name.toLowerCase().includes(q) ||
    (o.slug ?? '').toLowerCase().includes(q) ||
    (o.admin_email ?? '').toLowerCase().includes(q) ||
    (o.admin_name ?? '').toLowerCase().includes(q) ||
    o.id.toLowerCase() === q;
  return list.filter((o) => (status === 'all' || statusOf(o) === status) && (!q || matches(o)));
}

export interface AccountingTotals {
  organisations: number;
  active: number;
  suspended: number;
  members: number;
}

export function accountingTotals(list: AccountingOrganisation[]): AccountingTotals {
  const count = (s: string) => list.filter((o) => statusOf(o) === s).length;
  return {
    organisations: list.length,
    active: count('active'),
    suspended: count('suspended'),
    members: list.reduce((t, o) => t + (Number(o.counts?.active_members) || 0), 0),
  };
}

/** One organisation, fresh from Accounting and the platform (the detail panel). */
export async function getAccountingOrganisation(id: string): Promise<AccountingOrganisation> {
  const result = await apiRequest<{ organization?: AccountingOrganisation }>('GET', `/platform/accounting/organizations/${encodeURIComponent(id)}`);
  if (!result?.organization?.id) throw new Error(NOT_UNDERSTOOD);
  return withCounts(result.organization);
}

const PLATFORM_NOT_UNDERSTOOD = 'The Figbloom platform sent something the console does not understand.';

/**
 * Switches HR & Payroll on for an Accounting organisation (its platform account). Returns its HR state now and how
 * many admins were sent for HR to invite (0: Accounting gave none, or didn't answer).
 */
export async function enableAccountingHr(platformTenantId: string): Promise<{ hr: AccountingHr; admins_invited: number }> {
  const result = await apiRequest<{ organization?: { platform_tenant_id: string; hr?: AccountingHr; admins_invited?: number } }>(
    'POST',
    `/platform/accounting/hr/${encodeURIComponent(platformTenantId)}/enable`
  );
  if (!result?.organization?.hr) throw new Error(PLATFORM_NOT_UNDERSTOOD);
  const n = Number(result.organization.admins_invited);
  return { hr: result.organization.hr, admins_invited: Number.isFinite(n) ? n : 0 };
}

/** One organisation's HR state now (its platform account), to follow it while it is Enabling. */
export async function getAccountingHr(platformTenantId: string): Promise<AccountingHr> {
  const result = await apiRequest<{ organization?: { platform_tenant_id: string; hr?: AccountingHr } }>(
    'GET',
    `/platform/accounting/hr/${encodeURIComponent(platformTenantId)}`
  );
  if (!result?.organization?.hr) throw new Error(PLATFORM_NOT_UNDERSTOOD);
  return result.organization.hr;
}

/** The list with one organisation's HR state replaced (after switching it on). */
export const withAccountingHr = (list: AccountingOrganisation[], platformTenantId: string, hr: AccountingHr) =>
  list.map((o) => (o.platform_tenant_id === platformTenantId ? { ...o, hr } : o));

/** HR & Payroll can be switched on only for an active organisation on the platform, with a platform account. */
export const hrEnableable = (o: AccountingOrganisation) => o.status === 'active' && !!o.platform_tenant_id;
