import { apiRequest } from './adminApi';

// The ERP portal's product requests ("Add features" on erp.figbloom.org) in the console's Requests page
// (/platform/requests; the backend is platform_product_requests_routes.js). Every open request, any product and
// company. POS, Projects and Operations are approved here (switched on for the company's Accounting organisation with
// its admin), and Fleet (switched on for the company's account; Fleet sets the company up). HR, Schools and Property
// decide their own companies, so theirs are shown read-only. Anyone in the
// console sees them; Owner and Admin decide (the backend checks).

export interface ProductRequest {
  id: string;
  module: string;
  status: string | null;
  company: { platform_tenant_id: string | null; name: string | null; status: string | null };
  requested_by: { name: string | null; email: string | null };
  note: string | null;
  created_at: string | null;
  /** the product's status on the company's account; null when never switched on */
  module_status: string | null;
  /** HR, Schools, Property: decided by the product, read-only here */
  decided_elsewhere: boolean;
  /** POS, Projects, Operations, Fleet: Approve switches it on */
  can_switch_on: boolean;
}

export interface ProductRequestsList {
  requests: ProductRequest[];
  truncated?: boolean;
  /** whether the signed-in person may approve and decline (Owner, Admin) */
  can_decide: boolean;
}

/** As the backend allows. */
export const MAX_REQUEST_REASON = 500;

export const PRODUCT_LABELS: Record<string, string> = {
  hr: 'HR & Payroll', schools: 'Schools', fleet: 'Fleet', property: 'Property', crm: 'CRM', accounting: 'Accounting',
  pos: 'POS', projects: 'Projects', operations: 'Operations', helpdesk: 'Helpdesk', reports: 'Reports', manufacturing: 'Manufacturing',
};
export const productLabel = (module: string) => PRODUCT_LABELS[module] ?? module;

const NOT_UNDERSTOOD = 'The Figbloom platform sent something the console does not understand.';

export async function listProductRequests(): Promise<ProductRequestsList> {
  const result = await apiRequest<ProductRequestsList>('GET', '/platform/product-requests');
  if (!result || !Array.isArray(result.requests)) throw new Error(NOT_UNDERSTOOD);
  return result;
}

export type RequestDecision = 'approve' | 'decline' | 'mark-done';

/** Approve (switch on), decline or mark done; reason is optional (not for approve). */
export async function decideProductRequest(id: string, decision: RequestDecision, reason = ''): Promise<void> {
  const trimmed = reason.trim();
  await apiRequest('POST', `/platform/product-requests/${encodeURIComponent(id)}/${decision}`, decision === 'approve' || !trimmed ? {} : { reason: trimmed });
}

/** Where a read-only request is decided, in words. */
export function decidedWhere(r: ProductRequest): string {
  return `Decided by Figbloom ${productLabel(r.module)} (its own approval or auto-approve).`;
}

/** The product's state on the company's account, in words, when it says something. */
export function moduleStatusText(r: ProductRequest): string | null {
  if (!r.module_status) return null;
  if (['trial', 'active', 'past_due'].includes(r.module_status)) return `Already on for this account (${r.module_status.replace('_', ' ')})`;
  return `On this account: ${r.module_status}`;
}
