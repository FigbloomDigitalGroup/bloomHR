import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Copy } from 'lucide-react';
import { Button, Card, EmptyState, Modal, PageHeader, StatusPill } from '../UI';
import FigbloomLoader from '../UI/FigbloomLoader';
import { productLabel } from '../../lib/platformProductRequests';
import {
  MAX_MERGE_REASON, companyName, listDuplicates, mergeCompanies, planLines, previewMerge, reasonLabel,
  type DuplicateCompany, type DuplicatePair, type MergeReport,
} from '../../lib/platformDuplicates';

// Duplicate companies: one company with two platform accounts (e.g. the ERP portal's, where people ask for products,
// and the one Accounting registered on its own). Pick the one to keep, preview the merge (nothing changes), then merge
// with a reason. Owner and Admin only; the platform records your email. A form at the bottom takes any two IDs.

type Load = { pairs: DuplicatePair[] } | { error: string } | null;
interface Choice {
  duplicate: { id: string; name: string };
  keep: { id: string; name: string };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '');

function CompanySide({ c, keep }: { c: DuplicateCompany; keep: boolean }) {
  return (
    <div className={`flex-1 min-w-[14rem] rounded-lg border p-3 text-xs ${keep ? 'border-primary' : 'border-border'}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-ink">{companyName(c)}</span>
        <StatusPill label={keep ? 'Keep' : 'Merge away'} tone={keep ? 'success' : 'neutral'} />
      </div>
      {c.display_name && c.legal_name && c.display_name !== c.legal_name && <p className="text-muted-foreground">{c.legal_name}</p>}
      <p className="mt-1 text-muted-foreground">Created {when(c.created_at)} · {c.status ?? 'unknown'} · {c.owners} owner{c.owners === 1 ? '' : 's'}</p>
      <p className="mt-1 text-ink">
        Products: {c.modules.length ? c.modules.map((m) => `${productLabel(m.module)} (${m.status ?? '?'})`).join(', ') : 'none'}
      </p>
      <p className="text-muted-foreground">Linked: {c.links.length ? c.links.map(productLabel).join(', ') : 'no product yet'}</p>
      <p className="mt-1 font-mono text-[10.5px] text-muted-foreground">{c.id}</p>
    </div>
  );
}

export default function DuplicatesPage() {
  const [load, setLoad] = useState<Load>(null);
  const [keepOf, setKeepOf] = useState<Record<string, string>>({});
  const [choice, setChoice] = useState<Choice | null>(null);
  const [report, setReport] = useState<MergeReport | { error: string } | null>(null);
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [supersede, setSupersede] = useState(false);
  const [busy, setBusy] = useState(false);
  const [manual, setManual] = useState({ duplicate: '', keep: '' });

  const fetchList = useCallback(async () => {
    setLoad(null);
    try {
      setLoad({ pairs: await listDuplicates() });
    } catch (err) {
      setLoad({ error: err instanceof Error ? err.message : 'Could not load the duplicates.' });
    }
  }, []);

  useEffect(() => {
    void fetchList();
  }, [fetchList]);

  const preview = async (c: Choice, withSupersede = false) => {
    setChoice(c);
    setReport(null);
    if (!withSupersede) {
      setReason('');
      setConfirmed(false);
    }
    setSupersede(withSupersede);
    try {
      setReport(await previewMerge(c.duplicate.id, c.keep.id, withSupersede));
    } catch (err) {
      setReport({ error: err instanceof Error && err.message ? err.message : 'The preview failed. Nothing was changed.' });
    }
  };

  const merge = async () => {
    if (!choice) return;
    setBusy(true);
    try {
      const done = await mergeCompanies(choice.duplicate.id, choice.keep.id, reason, supersede);
      toast.success(done.already_merged ? `${choice.duplicate.name} was already merged.` : `${choice.duplicate.name} merged into ${choice.keep.name}.`);
      setChoice(null);
      void fetchList();
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : 'Nothing was changed.');
    } finally {
      setBusy(false);
    }
  };

  const pairKey = (p: DuplicatePair) => `${p.a.id}:${p.b.id}`;
  const keepIn = (p: DuplicatePair) => keepOf[pairKey(p)] ?? p.suggested_keep;
  const choiceFor = (p: DuplicatePair): Choice => {
    const keep = keepIn(p) === p.a.id ? p.a : p.b;
    const dup = keep === p.a ? p.b : p.a;
    return { duplicate: { id: dup.id, name: companyName(dup) }, keep: { id: keep.id, name: companyName(keep) } };
  };

  const manualOk = UUID_RE.test(manual.duplicate.trim()) && UUID_RE.test(manual.keep.trim()) && manual.duplicate.trim().toLowerCase() !== manual.keep.trim().toLowerCase();
  const ready = report && !('error' in report) ? report : null;

  return (
    <div className="space-y-4">
      <PageHeader title="Duplicate companies" subtitle="One company with two platform accounts: merge the duplicate into the one to keep" />
      {!load ? (
        <FigbloomLoader label="Looking for duplicates" size={48} />
      ) : 'error' in load ? (
        <Card>
          <div className="space-y-2">
            <p className="text-sm text-ink" role="alert">{load.error}</p>
            <Button variant="secondary" onClick={() => void fetchList()}>Try again</Button>
          </div>
        </Card>
      ) : load.pairs.length === 0 ? (
        <Card>
          <EmptyState icon={<Copy />} title="No likely duplicates" description="Companies with the same name, tax PIN, registration number or owner show here." />
        </Card>
      ) : (
        <Card>
          <h2 className="text-sm font-semibold text-ink">Likely duplicates ({load.pairs.length})</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Similar names are common: check they really are one company before merging. The suggested one to keep is the one more products are linked to.
          </p>
          <ul className="mt-2 divide-y divide-border/60" aria-label="Likely duplicates">
            {load.pairs.map((p) => {
              const keep = keepIn(p);
              return (
                <li key={pairKey(p)} className="space-y-2 py-3" aria-label={`${companyName(p.a)} and ${companyName(p.b)}`}>
                  <p className="text-xs text-muted-foreground">{p.reasons.map(reasonLabel).join(' · ')}</p>
                  <div className="flex flex-wrap gap-2">
                    <CompanySide c={p.a} keep={keep === p.a.id} />
                    <CompanySide c={p.b} keep={keep === p.b.id} />
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button variant="secondary" onClick={() => setKeepOf({ ...keepOf, [pairKey(p)]: keep === p.a.id ? p.b.id : p.a.id })}>
                      Keep the other one
                    </Button>
                    <Button onClick={() => void preview(choiceFor(p))}>Preview merge</Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      <Card>
        <h2 className="text-sm font-semibold text-ink">Merge two companies by ID</h2>
        <p className="mt-1 text-xs text-muted-foreground">For a pair the list doesn't show. Platform company IDs are on each product's organisations page.</p>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className="block text-xs text-ink">
            Duplicate (merged away)
            <input value={manual.duplicate} onChange={(e) => setManual({ ...manual, duplicate: e.target.value })} placeholder="00000000-0000-0000-0000-000000000000"
              className="block mt-1 w-80 rounded-lg border border-border px-2 py-1 font-mono text-xs" />
          </label>
          <label className="block text-xs text-ink">
            Company to keep
            <input value={manual.keep} onChange={(e) => setManual({ ...manual, keep: e.target.value })} placeholder="00000000-0000-0000-0000-000000000000"
              className="block mt-1 w-80 rounded-lg border border-border px-2 py-1 font-mono text-xs" />
          </label>
          <Button disabled={!manualOk} onClick={() => void preview({ duplicate: { id: manual.duplicate.trim(), name: 'the duplicate' }, keep: { id: manual.keep.trim(), name: 'the company to keep' } })}>
            Preview merge
          </Button>
        </div>
      </Card>

      <Modal open={!!choice} onClose={() => !busy && setChoice(null)} title={choice ? `Merge ${choice.duplicate.name} into ${choice.keep.name}?` : ''} size="md" closeOnBackdrop={!busy}>
        {choice && (
          <div className="space-y-4">
            {!report ? (
              <FigbloomLoader label="Working out what would change" size={36} />
            ) : 'error' in report ? (
              <p className="text-sm text-ink" role="alert">{report.error}</p>
            ) : report.already_merged ? (
              <p className="text-sm text-ink">This company is already merged into the one to keep. Nothing to do.</p>
            ) : (
              <>
                <div>
                  <h3 className="text-xs font-semibold text-ink">What would change (nothing has changed yet)</h3>
                  <ul className="mt-1 list-disc space-y-1 pl-5 text-xs text-ink">
                    {planLines(report).map((l) => <li key={l}>{l}</li>)}
                  </ul>
                </div>
                {report.plan?.notes.filter(Boolean).length ? (
                  <div>
                    <h3 className="text-xs font-semibold text-ink">Check first</h3>
                    <ul className="mt-1 list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                      {report.plan.notes.filter(Boolean).map((n) => <li key={n}>{n}</li>)}
                    </ul>
                  </div>
                ) : null}
                {(report.plan?.pending_deliveries.length ?? 0) > 0 && (
                  <div>
                    <h3 className="text-xs font-semibold text-ink">Deliveries still waiting (they carry the duplicate's old ID)</h3>
                    <ul className="mt-1 list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                      {report.plan!.pending_deliveries.map((d, i) => (
                        <li key={i}>{productLabel(d.module)}: {d.type ?? 'an event'}, {d.attempts} attempt(s){d.blocking ? ' (blocks the merge)' : ''}</li>
                      ))}
                    </ul>
                    <label className="mt-2 flex items-center gap-2 text-xs text-ink">
                      <input type="checkbox" checked={supersede} onChange={(e) => void preview(choice, e.target.checked)} />
                      Drop these deliveries when merging (they are marked superseded and never arrive)
                    </label>
                  </div>
                )}
                {report.blockers.length > 0 && (
                  <div role="alert">
                    <h3 className="text-xs font-semibold text-ink">Can't merge yet</h3>
                    <ul className="mt-1 list-disc space-y-1 pl-5 text-xs text-ink">
                      {report.blockers.map((b) => <li key={b.code + b.message}>{b.message}</li>)}
                    </ul>
                  </div>
                )}
                {report.can_merge && (
                  <>
                    <label className="block text-xs text-ink">
                      Why these are one company (recorded on the platform)
                      <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} maxLength={MAX_MERGE_REASON}
                        className="block mt-1 w-full rounded-lg border border-border px-2 py-1 text-sm" />
                    </label>
                    <label className="flex items-center gap-2 text-xs text-ink">
                      <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
                      I checked these are the same company. {choice.duplicate.name} will be marked merged.
                    </label>
                  </>
                )}
              </>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setChoice(null)} disabled={busy}>{ready?.can_merge ? 'Cancel' : 'Close'}</Button>
              {ready?.can_merge && (
                <Button onClick={() => void merge()} disabled={busy || !confirmed || !reason.trim()}>
                  {busy ? 'Merging…' : 'Merge'}
                </Button>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
