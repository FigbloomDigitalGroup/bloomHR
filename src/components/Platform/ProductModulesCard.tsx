import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Button, Modal, StatusPill } from '../UI';
import {
  MODULE_NAMES, SWITCHABLE_MODULES, WITH_ACCOUNTING, getProductModules, setProductModule, switchExplain,
  type ProductModules, type SwitchableModule,
} from '../../lib/platformProductModules';

// "Products" in an organisation's detail panel (Accounting organisations): POS, Projects and Operations, On or Off, with
// "Switch on" / "Switch off" for Owner/Admin (canManage) and a confirm dialog. Switching POS or Operations on switches Accounting on
// too (the dialog says so). A refusal from the platform is shown with its own message.

interface Props {
  /** the page's product on the platform ("accounting") */
  product: string;
  name: string;
  platformTenantId: string | null | undefined;
  canManage: boolean;
}

export default function ProductModulesCard({ product, name, platformTenantId, canManage }: Props) {
  const [modules, setModules] = useState<ProductModules | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ module: SwitchableModule; on: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!platformTenantId) return;
    let live = true;
    setModules(null);
    setProblem(null);
    getProductModules(product, platformTenantId).then(
      (m) => live && setModules(m),
      (err) => live && setProblem(err instanceof Error ? err.message : 'Could not read the products.'),
    );
    return () => {
      live = false;
    };
  }, [product, platformTenantId]);

  if (!platformTenantId) return null;

  const confirm = async () => {
    if (!asking) return;
    setBusy(true);
    try {
      const now = await setProductModule(product, platformTenantId, asking.module, asking.on);
      setModules(now);
      const label = MODULE_NAMES[asking.module];
      toast.success(asking.on
        ? `${name}: ${label} is on${WITH_ACCOUNTING.includes(asking.module) ? ', and Accounting with it' : ''}.`
        : `${name}: ${label} is off.`);
      setAsking(null);
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : 'Nothing was changed.');
    } finally {
      setBusy(false);
    }
  };

  const verb = (on: boolean) => (on ? 'Switch on' : 'Switch off');

  return (
    <section aria-label="Products" className="space-y-1">
      <h3 className="text-xs font-semibold text-ink">Products</h3>
      {problem ? (
        <p className="text-xs text-muted-foreground">{problem}</p>
      ) : !modules ? (
        <p className="text-xs text-muted-foreground">Loading…</p>
      ) : (
        <dl>
          {SWITCHABLE_MODULES.map((m) => {
            const on = modules[m].on;
            return (
              <div key={m} className="flex items-center justify-between gap-4 border-t border-border/60 py-1.5 text-xs">
                <dt className="text-muted-foreground">{MODULE_NAMES[m]}</dt>
                <dd className="inline-flex items-center gap-2">
                  <StatusPill label={on ? 'On' : 'Off'} tone={on ? 'success' : 'neutral'} />
                  {canManage && (
                    <button type="button" onClick={() => setAsking({ module: m, on: !on })}
                      className={`font-semibold ${on ? 'text-status-danger' : 'text-brand'}`}
                      aria-label={`${verb(!on)} ${MODULE_NAMES[m]} for ${name}`}>
                      {verb(!on)}
                    </button>
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
      )}
      <Modal open={!!asking} onClose={() => !busy && setAsking(null)} size="sm" closeOnBackdrop={!busy}
        title={asking ? `${verb(asking.on)} ${MODULE_NAMES[asking.module]} for ${name}?` : ''}>
        {asking && (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">{switchExplain(asking.module, asking.on)}</p>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setAsking(null)} disabled={busy}>Cancel</Button>
              <Button onClick={() => void confirm()} disabled={busy}>{busy ? 'Saving…' : verb(asking.on)}</Button>
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}
