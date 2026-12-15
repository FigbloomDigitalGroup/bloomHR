import { ApiError, apiRequest, type ApiFieldError } from './adminApi';

// Figbloom Ministry's organisations in the console (/platform/ministry/organizations). Ministry's own summaries (counts
// only: churches, leaders, disciples, baptisms, missionaries, field phones, records awaiting approval) joined by
// bloomHR's backend (platform_ministry_routes.js) to the platform's decision for each organisation. Figbloom staff
// create organisations here (through Ministry); people can also create their own in Ministry. Either way an
// organisation waits for approval on the Figbloom platform, as Fleet companies do: approve or reject a pending one,
// suspend an active one, reactivate a suspended one. Ministry applies each decision.

export type MinistryAction = 'approve' | 'reject' | 'suspend' | 'reactivate';

/** As the backend allows. */
export const MAX_MINISTRY_REASON = 500;

/** The status tabs, in order (others show only when an organisation has one). */
export const MINISTRY_STATUSES = ['pending', 'active', 'suspended'];

export const MINISTRY_STATUS_LABELS: Record<string, string> = {
  pending: 'Waiting for approval',
  active: 'Active',
  suspended: 'Suspended',
  rejected: 'Not approved',
  archived: 'Archived',
  unregistered: 'Not on the platform yet',
};

export interface MinistryOrganisation {
  /** Ministry's own ID (its tenant ID) */
  id: string;
  name: string;
  /** Ministry's own status (follows the platform's decision once Ministry has applied it) */
  ministry_status: string | null;
  created_at: string | null;
  /** the platform's ID as Ministry knows it: null until Ministry has registered the organisation */
  platform_organization_id: string | null;
  /** Ministry still has to send it to the platform */
  registration_pending: boolean;
  /** created here: its director hasn't signed in yet */
  director_pending: boolean;
  churches: number | null;
  leaders: number | null;
  disciples: number | null;
  baptisms: number | null;
  missionaries: number | null;
  active_field_phones: number | null;
  records_awaiting_approval: number | null;
  last_sync_at: string | null;
  /** false: on the platform, but not in Ministry's list */
  in_ministry: boolean;
  /** the platform's organisation found for it; null until registered (or without the platform) */
  organization_id: string | null;
  /** the platform's decision; null until registered */
  status: string | null;
  status_reason: string | null;
  owner_email: string | null;
}

export interface MinistryOrganisationsList {
  organizations: MinistryOrganisation[];
  truncated: boolean;
  /** whether the platform answered: without it nothing can be decided */
  platform: { ok: true } | { ok: false; code: string; message: string };
}

export interface NewMinistryOrganisation {
  name: string;
  directorName: string;
  directorEmail: string;
  /** two-letter country code, optional */
  country?: string;
}

/** Why the list could not be shown: Ministry is not connected (503), did not answer (502), or something else. */
export type MinistryProblem = 'not_connected' | 'unavailable' | 'other';

export function ministryProblem(err: unknown): MinistryProblem {
  if (err instanceof ApiError) {
    if (err.status === 503 || err.code === 'ministry_not_connected') return 'not_connected';
    if (err.status === 502 || err.code === 'ministry_unavailable') return 'unavailable';
  }
  return 'other';
}

const NOT_UNDERSTOOD = 'Figbloom Ministry sent something the console does not understand.';

export async function listMinistryOrganisations(): Promise<MinistryOrganisationsList> {
  const result = await apiRequest<MinistryOrganisationsList>('GET', '/platform/ministry/organizations');
  if (!Array.isArray(result?.organizations)) throw new Error(NOT_UNDERSTOOD);
  return {
    organizations: result.organizations,
    truncated: !!result.truncated,
    platform: result.platform && result.platform.ok === false ? result.platform : { ok: true },
  };
}

/** Creates an organisation in Ministry. Field errors come back on the ApiError. */
export async function createMinistryOrganisation(input: NewMinistryOrganisation): Promise<MinistryOrganisation> {
  const country = input.country?.trim();
  const result = await apiRequest<{ organization?: MinistryOrganisation }>('POST', '/platform/ministry/organizations', {
    name: input.name.trim(),
    directorName: input.directorName.trim(),
    directorEmail: input.directorEmail.trim(),
    ...(country ? { country } : {}),
  });
  if (!result?.organization?.id) throw new Error(NOT_UNDERSTOOD);
  return result.organization;
}

/** The form's field errors from a refused create, by field ({} when there are none). */
export function fieldErrorsByPath(err: unknown): Record<string, string> {
  const list: ApiFieldError[] = err instanceof ApiError ? err.fieldErrors : [];
  const out: Record<string, string> = {};
  for (const f of list) if (!out[f.path]) out[f.path] = f.message;
  return out;
}

export async function setMinistryOrganisationStatus(
  organizationId: string,
  action: MinistryAction,
  reason: string
): Promise<{ organization_id: string; status: string; status_reason: string | null } | null> {
  const trimmed = reason.trim();
  const result = await apiRequest<{ organization?: { organization_id: string; status: string; status_reason: string | null } }>(
    'POST',
    `/platform/ministry/organizations/${encodeURIComponent(organizationId)}/status`,
    { action, ...(trimmed ? { reason: trimmed } : {}) }
  );
  return result.organization ?? null;
}

/** The status shown: the platform's decision, else not on the platform yet. */
export const statusOf = (o: MinistryOrganisation) => o.status ?? 'unregistered';

/** What can be decided now. Nothing until the platform knows it. */
export function ministryActions(o: MinistryOrganisation): MinistryAction[] {
  if (!o.organization_id || !o.status) return [];
  if (o.status === 'pending') return ['approve', 'reject'];
  if (o.status === 'active') return ['suspend'];
  if (o.status === 'suspended') return ['reactivate'];
  return [];
}

/** Whether a decision needs a reason. */
export const needsReason = (a: MinistryAction) => a === 'reject' || a === 'suspend';

/** The organisations with this status ('all' for any) whose name, owner or ID match. */
export function filterOrganisations(list: MinistryOrganisation[], { status, search }: { status: string; search: string }): MinistryOrganisation[] {
  const q = search.trim().toLowerCase();
  const matches = (o: MinistryOrganisation) =>
    o.name.toLowerCase().includes(q) || (o.owner_email ?? '').toLowerCase().includes(q) || o.id.toLowerCase() === q;
  return list.filter((o) => (status === 'all' || statusOf(o) === status) && (!q || matches(o)));
}

export interface MinistryTotals {
  organisations: number;
  pending: number;
  active: number;
  suspended: number;
  churches: number;
}

export function ministryTotals(list: MinistryOrganisation[]): MinistryTotals {
  const count = (s: string) => list.filter((o) => statusOf(o) === s).length;
  return {
    organisations: list.length,
    pending: count('pending'),
    active: count('active'),
    suspended: count('suspended'),
    churches: list.reduce((t, o) => t + (Number(o.churches) || 0), 0),
  };
}
