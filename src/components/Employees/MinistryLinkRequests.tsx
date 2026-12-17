import { useCallback, useEffect, useState } from 'react';
import { supabase } from '../../lib/supabase';
import { Button, Card } from '../UI';

interface LinkRequest {
  external_id: string;
  employee_number: string;
  payload: { first?: string; middle?: string | null; last?: string | null } | null;
}

/**
 * "Link people from Ministry" (ERP/MINISTRY_HR_CONTRACT.md section 5): people Figbloom Ministry says already are an
 * employee here (a backfill hint). Nothing is linked until an HR administrator confirms; refusing makes a new draft.
 * Never matched by name or email. Shown only when someone is waiting (external_link_requests: HR administrators only).
 */
export default function MinistryLinkRequests() {
  const [rows, setRows] = useState<LinkRequest[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { data } = await supabase
      .from('external_link_requests' as never)
      .select('external_id, employee_number, payload')
      .eq('source', 'ministry')
      .order('created_at');
    setRows(((data ?? []) as unknown) as LinkRequest[]);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const decide = async (r: LinkRequest, confirm: boolean) => {
    setBusy(r.external_id);
    setError(null);
    const { error: e } = await supabase.rpc('ministry_link_decide' as never, { p_external_id: r.external_id, p_confirm: confirm } as never);
    setBusy(null);
    if (e) setError(e.message);
    await load();
  };

  if (!rows.length) return null;
  return (
    <Card className="mb-4 p-4">
      <h2 className="text-sm font-semibold">Link people from Ministry</h2>
      <p className="mt-1 text-xs text-gray-600">
        Figbloom Ministry says these people are already employees here. Confirm to link them (their name and job title then come from
        Ministry), or choose "Not the same person" to add them as a new draft employee.
      </p>
      {error && <p className="mt-2 text-xs text-red-600">{error}</p>}
      <ul className="mt-3 space-y-2">
        {rows.map((r) => {
          const name = [r.payload?.first, r.payload?.middle, r.payload?.last].filter(Boolean).join(' ');
          return (
            <li key={r.external_id} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="flex-1">
                {name || 'Someone from Ministry'} &rarr; employee {r.employee_number}
              </span>
              <Button disabled={busy === r.external_id} onClick={() => void decide(r, true)}>Link</Button>
              <Button variant="secondary" disabled={busy === r.external_id} onClick={() => void decide(r, false)}>
                Not the same person
              </Button>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
