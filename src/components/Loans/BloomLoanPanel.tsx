import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Copy, KeyRound, RefreshCw, RotateCcw } from 'lucide-react';
import { Button } from '../UI';
import {
  createBloomLoanKey,
  deliveryStatusText,
  loadBloomLoanCalls,
  loadBloomLoanDeliveries,
  loadBloomLoanKeys,
  retryBloomLoanDelivery,
  revokeBloomLoanKey,
  type BloomLoanCall,
  type BloomLoanDelivery,
  type BloomLoanKey,
  type BloomScope,
  type NewBloomLoanKey,
} from '../../lib/bloomLoanApi';
import { loanReference } from '../../lib/loanForm';

// In the loan settings of a company whose loans Bloom Loan decides (docs/BLOOM_LOAN_API.md): the API keys Bloom Loan
// calls HR with (a new key is shown once), what HR has sent Bloom Loan and whether it arrived (a failed one can be sent
// again), and the calls Bloom Loan made. The database decides who may do what: making and revoking keys needs an
// administrator.

const inputClass = 'w-full rounded-tile border border-border bg-white px-3 py-2 text-[12.5px] text-ink outline-none focus:border-brand';
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'never');

const EVENT_NAMES: Record<string, string> = {
  'loan.requested': 'Application sent',
  'loan.form_accepted': 'Signed form accepted',
  'loan.cancelled': 'Withdrawn',
  'loan.repayment_recorded': 'Repayment deducted',
  'loan.repayment_reversed': 'Repayment taken back',
  'loan.settled': 'Loan settled',
};

export default function BloomLoanPanel({ canEdit }: { canEdit: boolean }) {
  const [keys, setKeys] = useState<BloomLoanKey[]>([]);
  const [deliveries, setDeliveries] = useState<BloomLoanDelivery[]>([]);
  const [calls, setCalls] = useState<BloomLoanCall[]>([]);
  const [name, setName] = useState('Bloom Loan');
  const [canDecide, setCanDecide] = useState(true);
  const [made, setMade] = useState<NewBloomLoanKey | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    const [k, d, c] = await Promise.all([loadBloomLoanKeys(), loadBloomLoanDeliveries(), loadBloomLoanCalls(20)]);
    setKeys(k);
    setDeliveries(d);
    setCalls(c);
  }, []);

  useEffect(() => {
    reload().catch((e) => {
      console.error('Error loading Bloom Loan:', e);
      toast.error('Could not load Bloom Loan’s keys and deliveries');
    });
  }, [reload]);

  const create = async () => {
    setBusy(true);
    try {
      const scopes: BloomScope[] = canDecide ? ['loans:read', 'loans:decide'] : ['loans:read'];
      setMade(await createBloomLoanKey(name, scopes));
      await reload();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (k: BloomLoanKey) => {
    if (!window.confirm(`Revoke "${k.name}"? Bloom Loan can no longer call HR with it.`)) return;
    try {
      await revokeBloomLoanKey(k.id);
      toast.success('Key revoked');
      await reload();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const retry = async (d: BloomLoanDelivery) => {
    try {
      await retryBloomLoanDelivery(d.id);
      toast.success('It is sent again within a minute');
      await reload();
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success('Copied');
    } catch {
      toast.error('Copy it by hand');
    }
  };

  return (
    <section className="mt-5 pt-4 border-t border-border" data-testid="bloom-loan-panel" aria-label="Bloom Loan">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="m-0 text-[13px] font-bold text-ink">Bloom Loan</h3>
          <p className="m-0 text-[11.5px] text-muted-foreground">
            Bloom Loan decides and pays out your staff loans. Give it an API key to read applications and send its decisions; HR tells it of each
            application, payroll deduction and settled loan.
          </p>
        </div>
        <Button variant="ghost" icon={<RefreshCw className="w-3.5 h-3.5" />} onClick={() => void reload().catch(() => toast.error('Could not refresh'))}>
          Refresh
        </Button>
      </div>

      <h4 className="mt-3 mb-1 text-[12.5px] font-semibold text-ink">API keys</h4>
      {made && (
        <div className="mb-2 p-3 rounded-tile border border-amber-300 bg-amber-50" role="alert" data-testid="bloom-loan-new-key">
          <p className="m-0 text-[12px] font-semibold text-ink">Copy this key now and give it to Bloom Loan securely. It is not shown again.</p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <code className="break-all text-[12px] bg-white px-2 py-1 rounded border border-border">{made.key}</code>
            <Button variant="secondary" icon={<Copy className="w-3.5 h-3.5" />} onClick={() => void copy(made.key)}>
              Copy
            </Button>
            <Button variant="ghost" onClick={() => setMade(null)}>
              Done
            </Button>
          </div>
        </div>
      )}
      {keys.length === 0 ? (
        <p className="m-0 text-[12px] text-muted-foreground">No keys yet: Bloom Loan can’t send decisions until you make one.</p>
      ) : (
        <ul className="divide-y divide-border m-0 p-0 list-none">
          {keys.map((k) => (
            <li key={k.id} className="flex flex-wrap items-center justify-between gap-2 py-2" data-testid={`bloom-key-${k.id}`}>
              <div className={k.revoked_at ? 'opacity-60' : ''}>
                <span className="text-[12.5px] font-semibold text-ink">{k.name}</span>
                <span className="ml-2 text-[11.5px] text-muted-foreground">
                  blk_{k.key_prefix}_… · {k.scopes.join(', ')} · last used {when(k.last_used_at)}
                  {k.revoked_at ? ` · revoked ${when(k.revoked_at)}` : ''}
                </span>
              </div>
              {canEdit && !k.revoked_at && (
                <Button variant="ghost" onClick={() => void revoke(k)}>
                  Revoke
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canEdit && (
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className="block w-56">
            <span className="block text-[11.5px] text-ink mb-1">Key name</span>
            <input className={inputClass} value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="flex items-center gap-2 pb-2">
            <input type="checkbox" className="accent-brand" checked={canDecide} onChange={(e) => setCanDecide(e.target.checked)} />
            <span className="text-[12px] text-ink">May decide and record payouts (otherwise read only)</span>
          </label>
          <Button icon={<KeyRound className="w-3.5 h-3.5" />} disabled={busy || !name.trim()} onClick={() => void create()}>
            Make a key
          </Button>
        </div>
      )}

      <h4 className="mt-4 mb-1 text-[12.5px] font-semibold text-ink">Sent to Bloom Loan</h4>
      {deliveries.length === 0 ? (
        <p className="m-0 text-[12px] text-muted-foreground">Nothing sent yet.</p>
      ) : (
        <ul className="divide-y divide-border m-0 p-0 list-none">
          {deliveries.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5" data-testid={`bloom-delivery-${d.id}`}>
              <div>
                <span className="text-[12px] font-semibold text-ink">{EVENT_NAMES[d.event_type] ?? d.event_type}</span>
                {d.loan_id && <span className="ml-2 text-[11.5px] text-muted-foreground">{loanReference(d.loan_id)}</span>}
                <span className={`ml-2 text-[11.5px] ${d.status === 'failed' ? 'text-red-600' : 'text-muted-foreground'}`}>
                  {deliveryStatusText(d)}
                  {d.last_error && d.status !== 'sent' ? ` · ${d.last_error}` : ''} · {when(d.sent_at ?? d.created_at)}
                </span>
              </div>
              {canEdit && d.status === 'failed' && (
                <Button variant="secondary" icon={<RotateCcw className="w-3.5 h-3.5" />} onClick={() => void retry(d)}>
                  Send again
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      <h4 className="mt-4 mb-1 text-[12.5px] font-semibold text-ink">Calls from Bloom Loan</h4>
      {calls.length === 0 ? (
        <p className="m-0 text-[12px] text-muted-foreground">No calls yet.</p>
      ) : (
        <ul className="m-0 p-0 list-none text-[11.5px] text-muted-foreground">
          {calls.map((c) => (
            <li key={c.id} className="py-0.5">
              {when(c.created_at)} · {c.method} {c.route}
              {c.loan_id ? ` · ${loanReference(c.loan_id)}` : ''} ·{' '}
              <span className={c.status_code >= 400 ? 'text-red-600' : ''}>
                {c.status_code}
                {c.error_code ? ` ${c.error_code}` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
