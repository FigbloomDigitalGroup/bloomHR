/**
 * Who holds an asset, for the Assets list and detail. An asset linked to an employee (assets.assigned_employee_id)
 * shows that employee as they are now; an old row with only free text (assigned_to) shows the text as it was saved.
 */
export interface HolderEmployee {
  id?: string | null;
  'Employee Number'?: string | null;
  'First Name'?: string | null;
  'Last Name'?: string | null;
}

export interface AssetHolderFields {
  assigned_employee_id?: string | null;
  assigned_to?: string | null;
}

export interface AssetHolder {
  label: string;
  /** Linked to an HR employee record (not just free text). */
  linked: boolean;
}

export function assetHolder(asset: AssetHolderFields, employees: HolderEmployee[] = []): AssetHolder | null {
  const text = (asset.assigned_to ?? '').trim();
  if (asset.assigned_employee_id) {
    const e = employees.find((x) => x.id === asset.assigned_employee_id);
    if (e) {
      const name = [e['First Name'], e['Last Name']].map((s) => (s ?? '').trim()).filter(Boolean).join(' ');
      const number = (e['Employee Number'] ?? '').trim();
      return { label: number ? `${name || number} (${number})` : name || text, linked: true };
    }
    // the employee isn't readable here (or not loaded): what the asset saved when it was assigned
    return text ? { label: text, linked: true } : null;
  }
  return text ? { label: text, linked: false } : null;
}

/** What the asset form saves for a chosen employee (or none): the link, the name as text, and when. */
export function assignmentFor(
  emp: { id: string; firstName: string; lastName: string; employeeNumber: string } | null,
  now: Date = new Date()
) {
  if (!emp) return { assigned_employee_id: null, assigned_to: '', assigned_at: null };
  const name = [emp.firstName, emp.lastName].map((s) => s.trim()).filter(Boolean).join(' ') || emp.employeeNumber;
  return {
    assigned_employee_id: emp.id || null,
    assigned_to: `${name} (${emp.employeeNumber})`,
    assigned_at: now.toISOString(),
  };
}
