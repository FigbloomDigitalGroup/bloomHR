import { useCallback, useEffect, useState } from 'react';
import { Inbox } from 'lucide-react';
import { Button, Card, EmptyState, PageHeader } from '../UI';
import FigbloomLoader from '../UI/FigbloomLoader';
import { listProductRequests, type ProductRequest, type ProductRequestsList } from '../../lib/platformProductRequests';
import { RequestRow, useRequestDecisions } from './ProductRequestDecisions';

// Requests: what customers asked for in the ERP portal's "Add features" (erp.figbloom.org), every product and company,
// waiting for Figbloom. POS, Projects and Operations: Approve switches the product on for the company (its Accounting
// organisation, with its admin, as "Switch on" on that page does) and answers the request. Fleet: Approve switches
// Fleet on for the company's account, and Fleet sets the company up (the Fleet companies page offers the same).
// Decline (optional reason, shown to the customer) and Mark as done (the company already has it) for any product
// decided here. HR, Schools and Property decide their own companies: their requests are shown read-only. Everyone in
// the console sees the list; Owner and Admin decide.

type Load = ProductRequestsList | { error: string } | null;

export default function RequestsPage() {
  const [load, setLoad] = useState<Load>(null);
  const fetchList = useCallback(async () => {
    setLoad(null);
    try {
      setLoad(await listProductRequests());
    } catch (err) {
      setLoad({ error: err instanceof Error ? err.message : 'Could not load the requests.' });
    }
  }, []);

  useEffect(() => {
    void fetchList();
  }, [fetchList]);

  const list = load && 'requests' in load ? load : null;
  const canDecide = !!list?.can_decide;

  const { ask, modal } = useRequestDecisions((done) =>
    setLoad((l) => (l && 'requests' in l ? { ...l, requests: l.requests.filter((r: ProductRequest) => r.id !== done.id) } : l)));

  const decidable = list?.requests.filter((r) => !r.decided_elsewhere) ?? [];
  const elsewhere = list?.requests.filter((r) => r.decided_elsewhere) ?? [];

  const row = (r: ProductRequest) => <RequestRow key={r.id} request={r} canDecide={canDecide} ask={ask} />;

  return (
    <div className="space-y-4">
      <PageHeader title="Requests" subtitle="Products customers asked for in the ERP portal, waiting for an answer" />
      {!load ? (
        <FigbloomLoader label="Loading requests" size={48} />
      ) : 'error' in load ? (
        <Card>
          <div className="space-y-2">
            <p className="text-sm text-ink" role="alert">{load.error}</p>
            <Button variant="secondary" onClick={() => void fetchList()}>Try again</Button>
          </div>
        </Card>
      ) : load.requests.length === 0 ? (
        <Card>
          <EmptyState icon={<Inbox />} title="No open requests" description="When a customer asks for a product in the ERP portal, it shows here." />
        </Card>
      ) : (
        <>
          <Card>
            <h2 className="text-sm font-semibold text-ink">Waiting for Figbloom ({decidable.length})</h2>
            {decidable.length ? (
              <ul className="mt-2 divide-y divide-border/60" aria-label="Requests waiting for Figbloom">{decidable.map(row)}</ul>
            ) : (
              <p className="mt-2 text-xs text-muted-foreground">Nothing waiting.</p>
            )}
            {!canDecide && <p className="mt-2 text-[11.5px] text-muted-foreground">Only owners and admins approve or decline requests.</p>}
          </Card>
          {elsewhere.length > 0 && (
            <Card>
              <h2 className="text-sm font-semibold text-ink">Decided by the product ({elsewhere.length})</h2>
              <p className="mt-1 text-xs text-muted-foreground">
                HR, Schools and Property approve their own companies, in the product or with auto-approve. Shown here so nothing is missed.
              </p>
              <ul className="mt-2 divide-y divide-border/60" aria-label="Requests decided by the product">{elsewhere.map(row)}</ul>
            </Card>
          )}
          {load.truncated && <p className="text-[11.5px] text-muted-foreground">Showing the newest 200 requests.</p>}
        </>
      )}

      {modal}
    </div>
  );
}
