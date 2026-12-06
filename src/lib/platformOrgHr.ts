import { apiRequest } from './adminApi';
import type { FleetHr } from './platformFleet';

// HR & Payroll per organisation for the console pages backed by platform_product_hr.js (Accounting, CRM):
// /platform/<product>/hr/:tenantId (its state) and /platform/<product>/hr/:tenantId/enable (switch it on).

/** off: not switched on; enabling: switched on, HR hasn't linked its company yet; on: linked; unknown: couldn't ask. */
export type OrgHr = FleetHr;

const PLATFORM_NOT_UNDERSTOOD = 'The Figbloom platform sent something the console does not understand.';

/**
 * Switches HR & Payroll on for a product's organisation (its platform account). Returns its HR state now and how many
 * admins were sent for HR to invite (0: the product gave none, or didn't answer).
 */
export async function enableOrgHr(product: string, platformTenantId: string): Promise<{ hr: OrgHr; admins_invited: number }> {
  const result = await apiRequest<{ organization?: { platform_tenant_id: string; hr?: OrgHr; admins_invited?: number } }>(
    'POST',
    `/platform/${product}/hr/${encodeURIComponent(platformTenantId)}/enable`
  );
  if (!result?.organization?.hr) throw new Error(PLATFORM_NOT_UNDERSTOOD);
  const n = Number(result.organization.admins_invited);
  return { hr: result.organization.hr, admins_invited: Number.isFinite(n) ? n : 0 };
}

/** One organisation's HR state now (its platform account), to follow it while it is Enabling. */
export async function getOrgHr(product: string, platformTenantId: string): Promise<OrgHr> {
  const result = await apiRequest<{ organization?: { platform_tenant_id: string; hr?: OrgHr } }>(
    'GET',
    `/platform/${product}/hr/${encodeURIComponent(platformTenantId)}`
  );
  if (!result?.organization?.hr) throw new Error(PLATFORM_NOT_UNDERSTOOD);
  return result.organization.hr;
}

/** The list with one organisation's HR state replaced. */
export const withOrgHr = <T extends { platform_tenant_id?: string | null }>(list: T[], platformTenantId: string, hr: OrgHr): T[] =>
  list.map((o) => (o.platform_tenant_id === platformTenantId ? { ...o, hr } : o));

/** HR & Payroll can be switched on only for an active organisation on the platform, with a platform account. */
export const hrEnableable = (o: { status: string | null; platform_tenant_id?: string | null }) => o.status === 'active' && !!o.platform_tenant_id;
