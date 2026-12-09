import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Inbox } from 'lucide-react';
import { Button, Card, EmptyState, Modal, PageHeader, StatusPill } from '../UI';
import FigbloomLoader from '../UI/FigbloomLoader';
import {
  MAX_REQUEST_REASON, decideProductRequest, decidedWhere, listProductRequests, moduleStatusText, productLabel,
  type ProductRequest, type ProductRequestsList, type RequestDecision,
} from '../../lib/platformProductRequests';

// Requests: what customers asked for in the ERP portal's "Add features" (erp.figbloom.org), every product and company,
// waiting for Figbloom. POS, Projects and Operations: Approve switches the product on for the company (its Accounting
// organisation, with its admin, as "Switch on" on that page does) and answers the request. Decline (optional reason,
// shown to the customer) and Mark as done (the company already has it, e.g. switched on for its Accounting
// organisation) for any product decided here. HR, Schools, Fleet and Property decide their own companies: their
// requests are shown read-only. Everyone in the console sees the list; Owner and Admin decide.

type Load = ProductRequestsList | { error: string } | null;
interface Asking {
  request: ProductRequest;
  decision: RequestDecision;
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '');

function title({ request, decision }: Asking) {
  const what = `${productLabel(request.module)} for ${request.company.name ?? 'this company'}`;
  if (decision === 'approve') return `Approve ${what}?`;
  if (decision === 'decline') return `Decline ${what}?`;
  return `Mark ${what} as done?`;
}

function explain({ request, decision }: Asking) {
  const name = productLabel(request.module);
  if (decision === 'approve') {
    return `Figbloom ${name} is switched on for this company and sets itself up, inviting the organisation's admin and the person who asked.` +
      `${['pos', 'operations'].includes(request.module) ? ` Accounting is switched on too, because ${name} needs it.` : ''} Recorded with your email.`;
  }
  if (decision === 'decline') return 'The customer sees the request as not added, with your reason if you give one. They can ask again later.';
  return 'The request is marked approved without switching anything on: use this when the company already has the product (for example, switched on for its Accounting organisation).';
}

export default function RequestsPage() {
  const [load, setLoad] = useState<Load>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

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

  const ask = (request: ProductRequest, decision: RequestDecision) => {
    setReason('');
    setAsking({ request, decision });
  };

  const confirm = async () => {
    if (!asking || !list) return;
    setBusy(true);
    try {
      await decideProductRequest(asking.request.id, asking.decision, reason);
      const name = `${productLabel(asking.request.module)} for ${asking.request.company.name ?? 'the company'}`;
      toast.success(asking.decision === 'approve' ? `${name}: approved and switched on.` : asking.decision === 'decline' ? `${name}: declined.` : `${name}: marked as done.`);
      setLoad({ ...list, requests: list.requests.filter((r) => r.id !== asking.request.id) });
      setAsking(null);
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : 'Nothing was changed.');
    } finally {
      setBusy(false);
    }
  };

  const decidable = list?.requests.filter((r) => !r.decided_elsewhere) ?? [];
  const elsewhere = list?.requests.filter((r) => r.decided_elsewhere) ?? [];

  const row = (r: ProductRequest) => {
    const status = moduleStatusText(r);
    return (
      <li key={r.id} className="flex flex-wrap items-start gap-3 py-3" aria-label={`${productLabel(r.module)} for ${r.company.name ?? 'a company'}`}>
        <div className="flex-1 min-w-[16rem] text-xs text-ink">
          <p>
            <span className="font-semibold">{r.company.name ?? 'Unnamed company'}</span>
            <span className="text-muted-foreground"> asked for </span>
            <span className="font-semibold">{productLabel(r.module)}</span>
          </p>
          <p className="mt-0.5 text-muted-foreground">
            {r.requested_by.name ? `${r.requested_by.name} (${r.requested_by.email ?? 'no email'})` : r.requested_by.email ?? 'Someone'}
            {r.created_at ? `, ${when(r.created_at)}` : ''}
          </p>
          {r.note && <p className="mt-1 italic text-ink">“{r.note}”</p>}
          {status && <p className="mt-1 text-muted-foreground">{status}</p>}
          {r.decided_elsewhere && <p className="mt-1 text-muted-foreground">{decidedWhere(r)}</p>}
        </div>
        {r.decided_elsewhere ? (
          <StatusPill label="Waiting in the product" tone="neutral" />
        ) : (
          <>
            <StatusPill label="Waiting for Figbloom" tone="warning" />
            {canDecide && (
              <div className="flex flex-wrap gap-2">
                {r.can_switch_on && <Button onClick={() => ask(r, 'approve')}>Approve</Button>}
                <Button variant="secondary" onClick={() => ask(r, 'mark-done')}>Mark as done</Button>
                <Button variant="secondary" onClick={() => ask(r, 'decline')}>Decline</Button>
              </div>
            )}
          </>
        )}
      </li>
    );
  };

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
                HR, Schools, Fleet and Property approve their own companies. Shown here so nothing is missed; nothing to do on this page.
              </p>
              <ul className="mt-2 divide-y divide-border/60" aria-label="Requests decided by the product">{elsewhere.map(row)}</ul>
            </Card>
          )}
          {load.truncated && <p className="text-[11.5px] text-muted-foreground">Showing the newest 200 requests.</p>}
        </>
      )}

      <Modal open={!!asking} onClose={() => !busy && setAsking(null)} title={asking ? title(asking) : ''} size="sm" closeOnBackdrop={!busy}>
        {asking && (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">{explain(asking)}</p>
            {asking.decision !== 'approve' && (
              <label className="block text-xs text-ink">
                {asking.decision === 'decline' ? 'Reason (optional; the customer sees it)' : 'Note (optional; recorded on the platform)'}
                <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} maxLength={MAX_REQUEST_REASON}
                  className="block mt-1 w-full rounded-lg border border-border px-2 py-1 text-sm" />
              </label>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setAsking(null)} disabled={busy}>Cancel</Button>
              <Button onClick={() => void confirm()} disabled={busy}>
                {busy ? 'Saving…' : asking.decision === 'approve' ? 'Approve' : asking.decision === 'decline' ? 'Decline' : 'Mark as done'}
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
