import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Button, Modal, StatusPill } from '../UI';
import {
  MODULE_NAMES, SWITCHABLE_MODULES, WITH_ACCOUNTING, getProductModules, noAdminMessage, setProductModule, switchExplain,
  type ProductModules, type SwitchableModule,
} from '../../lib/platformProductModules';

// "Products" in an organisation's detail panel (Accounting organisations): POS, Projects and Operations, On or Off, with
// "Switch on" / "Switch off" for Owner/Admin (canManage) and a confirm dialog. Switching POS or Operations on switches Accounting on
// too (the dialog says so), and sends the organisation's admin for the product to invite: with no admin email, the
// switch-on is refused here with a plain message. On but not set up by the product yet (its set-up failed, or is still
// on its way): "Not set up" with "Set up again", which asks the platform to tell the product again. A refusal from the
// platform is shown with its own message.

interface Props {
  /** the page's product on the platform ("accounting") */
  product: string;
  name: string;
  platformTenantId: string | null | undefined;
  canManage: boolean;
  /** whether the organisation has an admin with an email address, for the product to invite */
  hasAdmin: boolean;
}

type Asking = { module: SwitchableModule; on: boolean; again?: boolean };

export default function ProductModulesCard({ product, name, platformTenantId, canManage, hasAdmin }: Props) {
  const [modules, setModules] = useState<ProductModules | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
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

  const ask = (a: Asking) => {
    // POS, Projects and Operations can't set up a company without an admin: say so instead of asking the platform
    if (a.on && !hasAdmin) {
      toast.error(noAdminMessage(name, a.module));
      return;
    }
    setAsking(a);
  };

  const confirm = async () => {
    if (!asking) return;
    setBusy(true);
    try {
      const now = await setProductModule(product, platformTenantId, asking.module, asking.on);
      setModules(now);
      const label = MODULE_NAMES[asking.module];
      toast.success(asking.again
        ? `${name}: Figbloom ${label} was asked to set it up again.`
        : asking.on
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
  const title = (a: Asking) => (a.again ? `Set up ${MODULE_NAMES[a.module]} again for ${name}?` : `${verb(a.on)} ${MODULE_NAMES[a.module]} for ${name}?`);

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
            const { on, set_up: setUp } = modules[m];
            return (
              <div key={m} className="flex items-center justify-between gap-4 border-t border-border/60 py-1.5 text-xs">
                <dt className="text-muted-foreground">{MODULE_NAMES[m]}</dt>
                <dd className="inline-flex items-center gap-2">
                  <StatusPill label={on ? 'On' : 'Off'} tone={on ? 'success' : 'neutral'} />
                  {on && !setUp && <StatusPill label="Not set up" tone="warning" />}
                  {canManage && on && !setUp && (
                    <button type="button" onClick={() => ask({ module: m, on: true, again: true })} className="font-semibold text-brand"
                      aria-label={`Set up ${MODULE_NAMES[m]} again for ${name}`}>
                      Set up again
                    </button>
                  )}
                  {canManage && (
                    <button type="button" onClick={() => ask({ module: m, on: !on })}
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
      <Modal open={!!asking} onClose={() => !busy && setAsking(null)} size="sm" closeOnBackdrop={!busy} title={asking ? title(asking) : ''}>
        {asking && (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">{switchExplain(asking.module, asking.on, asking.again)}</p>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setAsking(null)} disabled={busy}>Cancel</Button>
              <Button onClick={() => void confirm()} disabled={busy}>{busy ? 'Saving…' : asking.again ? 'Set up again' : verb(asking.on)}</Button>
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}
