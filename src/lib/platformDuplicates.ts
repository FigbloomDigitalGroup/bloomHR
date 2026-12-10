import { apiRequest } from './adminApi';
import { productLabel } from './platformProductRequests';

// Duplicate companies (/platform/duplicates; the backend is platform_duplicates_routes.js): two platform accounts for
// one company, e.g. the one made in the ERP portal and the one Accounting registered. Staff preview a merge (nothing
// changes), then merge the duplicate into the one to keep, with a reason. Owner and Admin only (the backend checks).

export interface DuplicateCompany {
  id: string;
  legal_name: string | null;
  display_name: string | null;
  status: string | null;
  created_at: string | null;
  modules: { module: string; status: string | null }[];
  /** the products linked to this account (their own company is this one) */
  links: string[];
  /** how many active owners */
  owners: number;
}

export interface DuplicatePair {
  reasons: string[];
  a: DuplicateCompany;
  b: DuplicateCompany;
  /** the one more products are linked to */
  suggested_keep: string;
}

export interface MergeReport {
  already_merged: boolean;
  can_merge: boolean;
  changed: boolean;
  blockers: { code: string; message: string | null }[];
  plan: null | {
    duplicate: { id: string; legal_name: string };
    target: { id: string; legal_name: string };
    links: { module: string; local_tenant_id: string }[];
    modules: { module: string; action: 'add' | 'keep_target' | 'take_duplicate'; duplicate_status: string; target_status: string | null; result_status: string }[];
    organization: { action: 'none' | 'adopt' | 'move_links' };
    members: { action: 'add' | 'update' | 'unchanged'; before: { role: string; status: string } | null; after: { role: string; status: string } }[];
    member_products: number;
    requests: { id: string; module: string; action: 'move' | 'approve' | 'cancel'; why: string }[];
    details: { copied: Record<string, string>; kept_target: string[] };
    branches: { action: 'none' | 'move' | 'leave'; count: number };
    /** the duplicate's event deliveries still waiting; blocking ones stop the merge unless superseded */
    pending_deliveries: { module: string; type: string | null; attempts: number; blocking: boolean }[];
    notes: (string | null)[];
  };
}

/** As the backend allows. */
export const MAX_MERGE_REASON = 500;

const NOT_UNDERSTOOD = 'The Figbloom platform sent something the console does not understand.';

export async function listDuplicates(): Promise<DuplicatePair[]> {
  const result = await apiRequest<{ pairs: DuplicatePair[] }>('GET', '/platform/duplicates');
  if (!result || !Array.isArray(result.pairs)) throw new Error(NOT_UNDERSTOOD);
  return result.pairs;
}

export function previewMerge(duplicateId: string, keepId: string, supersedePending = false): Promise<MergeReport> {
  return apiRequest<MergeReport>('POST', '/platform/duplicates/preview', { duplicate_id: duplicateId, keep_id: keepId, ...(supersedePending ? { supersede_pending: true } : {}) });
}

export function mergeCompanies(duplicateId: string, keepId: string, reason: string, supersedePending = false): Promise<MergeReport> {
  return apiRequest<MergeReport>('POST', '/platform/duplicates/merge', {
    duplicate_id: duplicateId, keep_id: keepId, reason: reason.trim(), ...(supersedePending ? { supersede_pending: true } : {}),
  });
}

export const companyName = (c: Pick<DuplicateCompany, 'legal_name' | 'display_name'>) => c.display_name || c.legal_name || 'Unnamed company';

const REASONS: Record<string, string> = {
  same_name: 'Same name',
  same_owner: 'Same owner',
  same_tax_pin: 'Same tax PIN',
  same_registration_no: 'Same registration number',
};
export const reasonLabel = (r: string) => REASONS[r] ?? r;

/** The plan in plain sentences, for the preview. */
export function planLines(report: MergeReport): string[] {
  const p = report.plan;
  if (!p) return [];
  const lines: string[] = [];
  if (p.links.length) lines.push(`Moves the link to ${p.links.map((l) => productLabel(l.module)).join(', ')}: ${p.links.length === 1 ? 'that product now belongs' : 'those products now belong'} to the company you keep.`);
  else lines.push('No product is linked to the duplicate, so no product changes which company it belongs to.');
  for (const m of p.modules) {
    const name = productLabel(m.module);
    if (m.action === 'add') lines.push(`${name}: added to the company you keep (${m.result_status.replace('_', ' ')}).`);
    else if (m.action === 'take_duplicate') lines.push(`${name}: both have it; the duplicate's ${m.duplicate_status} replaces ${m.target_status}.`);
    else if (m.duplicate_status !== m.target_status) lines.push(`${name}: both have it; ${m.target_status} stays (the duplicate's was ${m.duplicate_status}).`);
  }
  const added = p.members.filter((m) => m.action === 'add').length;
  const updated = p.members.filter((m) => m.action === 'update').length;
  if (added || updated) lines.push(`People: ${added} added to the company you keep${updated ? `, ${updated} get a higher level or become active` : ''}. Owners stay owners.`);
  for (const r of p.requests) lines.push(`Request for ${productLabel(r.module)}: ${r.action === 'move' ? 'moved' : r.action === 'approve' ? 'answered (approved)' : 'closed'}, because ${r.why}.`);
  const copied = Object.keys(p.details.copied);
  if (copied.length) lines.push(`Company details copied (the kept company had none): ${copied.join(', ').replace(/_/g, ' ')}.`);
  if (p.branches.action === 'move') lines.push(`${p.branches.count} branch(es) moved.`);
  if (p.organization.action !== 'none') lines.push("The products' organisation moves with the company, so their next update keeps it in place.");
  lines.push('The duplicate is marked merged; its ID keeps working and points at the company you keep. Nothing is deleted.');
  return lines;
}
