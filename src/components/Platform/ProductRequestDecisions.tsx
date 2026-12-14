import { useCallback, useEffect, useState, type ReactNode } from 'react';
import toast from 'react-hot-toast';
import { Button, Card, Modal, StatusPill } from '../UI';
import {
  MAX_REQUEST_REASON, decideProductRequest, decidedWhere, listProductRequests, moduleStatusText, productLabel,
  type ProductRequest, type RequestDecision,
} from '../../lib/platformProductRequests';

// What the Requests page (RequestsPage.tsx) and a product's own console page (Fleet companies) share for the ERP
// portal's product requests: one request's row and the Approve / Mark as done / Decline dialog, both calling the same
// backend routes (platform_product_requests_routes.js).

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
    if (request.module === 'fleet') {
      return 'Figbloom Fleet is switched on for this company and sets it up, inviting the company\'s owners and the person who asked. Recorded with your email.';
    }
    return `Figbloom ${name} is switched on for this company and sets itself up, inviting the organisation's admin and the person who asked.` +
      `${['pos', 'operations'].includes(request.module) ? ` Accounting is switched on too, because ${name} needs it.` : ''} Recorded with your email.`;
  }
  if (decision === 'decline') return 'The customer sees the request as not added, with your reason if you give one. They can ask again later.';
  return 'The request is marked approved without switching anything on: use this when the company already has the product (for example, switched on for its Accounting organisation).';
}

/** The decision dialog and its opener; onDecided runs after a decision is saved. */
export function useRequestDecisions(onDecided: (request: ProductRequest) => void) {
  const [asking, setAsking] = useState<Asking | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  const ask = (request: ProductRequest, decision: RequestDecision) => {
    setReason('');
    setAsking({ request, decision });
  };

  const confirm = async () => {
    if (!asking) return;
    setBusy(true);
    try {
      await decideProductRequest(asking.request.id, asking.decision, reason);
      const name = `${productLabel(asking.request.module)} for ${asking.request.company.name ?? 'the company'}`;
      toast.success(asking.decision === 'approve' ? `${name}: approved and switched on.` : asking.decision === 'decline' ? `${name}: declined.` : `${name}: marked as done.`);
      onDecided(asking.request);
      setAsking(null);
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : 'Nothing was changed.');
    } finally {
      setBusy(false);
    }
  };

  const modal = (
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
  );

  return { ask, modal };
}

/** One request as a list item, with its actions when the caller may decide. */
export function RequestRow({ request: r, canDecide, ask }: { request: ProductRequest; canDecide: boolean; ask: (r: ProductRequest, d: RequestDecision) => void }) {
  const status = moduleStatusText(r);
  return (
    <li className="flex flex-wrap items-start gap-3 py-3" aria-label={`${productLabel(r.module)} for ${r.company.name ?? 'a company'}`}>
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
}

/**
 * A product page's card of the portal's open requests for that product (e.g. Fleet companies). Shows nothing when
 * there are none or the list can't be read: the Requests page still lists every request.
 */
export function PortalRequestsCard({ module, intro }: { module: string; intro?: ReactNode }) {
  const [requests, setRequests] = useState<ProductRequest[] | null>(null);
  const [canDecide, setCanDecide] = useState(false);

  const fetchList = useCallback(async () => {
    try {
      const list = await listProductRequests();
      setRequests(list.requests.filter((r) => r.module === module));
      setCanDecide(!!list.can_decide);
    } catch {
      setRequests(null);
    }
  }, [module]);

  useEffect(() => {
    void fetchList();
  }, [fetchList]);

  const { ask, modal } = useRequestDecisions((done) => setRequests((rs) => (rs ? rs.filter((r) => r.id !== done.id) : rs)));

  if (!requests?.length) return modal;
  return (
    <Card>
      <h2 className="text-sm font-semibold text-ink">Asked for in the ERP portal ({requests.length})</h2>
      {intro && <p className="mt-1 text-xs text-muted-foreground">{intro}</p>}
      <ul className="mt-2 divide-y divide-border/60" aria-label={`${productLabel(module)} requests from the ERP portal`}>
        {requests.map((r) => <RequestRow key={r.id} request={r} canDecide={canDecide} ask={ask} />)}
      </ul>
      {!canDecide && <p className="mt-2 text-[11.5px] text-muted-foreground">Only owners and admins approve or decline requests.</p>}
      {modal}
    </Card>
  );
}
