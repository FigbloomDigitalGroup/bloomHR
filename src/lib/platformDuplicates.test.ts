import { describe, expect, it } from 'vitest';
import { companyName, planLines, reasonLabel, type MergeReport } from './platformDuplicates';

const report = (plan: Partial<NonNullable<MergeReport['plan']>>): MergeReport => ({
  already_merged: false, can_merge: true, changed: false, blockers: [],
  plan: {
    duplicate: { id: 'd', legal_name: 'X' }, target: { id: 't', legal_name: 'X' }, links: [], modules: [], organization: { action: 'none' }, members: [],
    member_products: 0, requests: [], details: { copied: {}, kept_target: [] }, branches: { action: 'none', count: 0 }, pending_deliveries: [], notes: [], ...plan,
  },
});

describe('the merge preview in words', () => {
  it('says which products move, what both had, who joins and that nothing is deleted', () => {
    const lines = planLines(report({
      links: [{ module: 'accounting', local_tenant_id: 'org-1' }],
      modules: [
        { module: 'accounting', action: 'add', duplicate_status: 'active', target_status: null, result_status: 'active' },
        { module: 'crm', action: 'take_duplicate', duplicate_status: 'active', target_status: 'suspended', result_status: 'active' },
      ],
      members: [{ action: 'add', before: null, after: { role: 'owner', status: 'active' } }],
      requests: [{ id: 'r', module: 'operations', action: 'approve', why: 'the merged company has operations on' }],
    }));
    expect(lines[0]).toMatch(/Moves the link to Accounting/);
    expect(lines).toContain('Accounting: added to the company you keep (active).');
    expect(lines).toContain("CRM: both have it; the duplicate's active replaces suspended.");
    expect(lines.join(' ')).toMatch(/People: 1 added/);
    expect(lines.join(' ')).toMatch(/Request for Operations: answered \(approved\)/);
    expect(lines.at(-1)).toMatch(/Nothing is deleted/);
  });

  it('a duplicate no product is linked to changes no product', () => {
    expect(planLines(report({}))[0]).toMatch(/No product is linked to the duplicate/);
    expect(planLines({ ...report({}), plan: null })).toEqual([]);
  });

  it('names and reasons', () => {
    expect(companyName({ legal_name: 'Acme Limited', display_name: 'Acme' })).toBe('Acme');
    expect(companyName({ legal_name: null, display_name: null })).toBe('Unnamed company');
    expect(reasonLabel('same_owner')).toBe('Same owner');
  });
});
