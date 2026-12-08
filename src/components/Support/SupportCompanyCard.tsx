import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { SUPPORT_HOME, companySummary, ticketPath, type CompanySummary } from '../../lib/platformSupport';
import { errorText } from './useSupport';

// "Support" on a customer company's details in the console: its open and overdue requests on Figbloom Support and the
// oldest open one (as far as this staff member can see them), with a link to the queue for that company only.

const day = (iso: string) => new Date(iso).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' });

export default function SupportCompanyCard({ tenantId }: { tenantId: string | null | undefined }) {
  const [summary, setSummary] = useState<CompanySummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!tenantId) return;
    let live = true;
    setSummary(null);
    setError(null);
    companySummary(tenantId).then(
      (s) => live && setSummary(s),
      (err: unknown) => live && setError(errorText(err))
    );
    return () => {
      live = false;
    };
  }, [tenantId]);

  if (!tenantId) return null;
  const queue = `${SUPPORT_HOME}?tenantId=${encodeURIComponent(tenantId)}`;
  return (
    <section aria-label="Support" className="rounded-lg border border-border p-3 text-sm">
      <div className="mb-1 flex items-center justify-between">
        <h3 className="font-semibold">Support</h3>
        <Link to={queue} className="text-xs text-brand underline">See its requests</Link>
      </div>
      {error ? (
        <p className="text-xs text-muted-foreground">{error}</p>
      ) : !summary ? (
        <p className="text-xs text-muted-foreground">Loading…</p>
      ) : (
        <p className="text-xs">
          {summary.open} open, {summary.overdue} overdue
          {summary.oldestOpen && (
            <>
              {'; oldest open '}
              <Link to={ticketPath(summary.oldestOpen.number)} className="text-brand underline">{summary.oldestOpen.ref}</Link>
              {` since ${day(summary.oldestOpen.createdAt)}`}
            </>
          )}
        </p>
      )}
    </section>
  );
}
