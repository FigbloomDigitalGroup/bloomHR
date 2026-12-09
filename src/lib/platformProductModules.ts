import { apiRequest } from './adminApi';

// Figbloom POS, Figbloom Projects and Figbloom Operations per organisation (its platform account), switched on and off from the console's
// Accounting organisations page: /platform/<product>/modules/:tenantId (their state) and
// /platform/<product>/modules/:tenantId/:module (switch one, body { on }). See platform_product_modules.js.
// Switching POS or Operations on switches Accounting on too; the platform refuses to switch Accounting off while either
// is on, and its message is shown as it is.

export type SwitchableModule = 'pos' | 'projects' | 'operations';
export const SWITCHABLE_MODULES: SwitchableModule[] = ['pos', 'projects', 'operations'];
/** The products that always come with Accounting (the platform's WITH_ACCOUNTING). */
export const WITH_ACCOUNTING: SwitchableModule[] = ['pos', 'operations'];

export const MODULE_NAMES: Record<SwitchableModule | 'accounting', string> = {
  accounting: 'Accounting',
  pos: 'POS',
  projects: 'Projects',
  operations: 'Operations',
};

export interface ModuleState {
  on: boolean;
  /** the platform's status (trial, active, past_due, suspended, cancelled), or null when never switched on */
  status: string | null;
}

export type ProductModules = Record<SwitchableModule | 'accounting', ModuleState>;

const NOT_UNDERSTOOD = 'The Figbloom platform sent something the console does not understand.';

const modulesOf = (result: { organization?: { modules?: ProductModules } } | null | undefined): ProductModules => {
  const m = result?.organization?.modules;
  if (!m || !m.accounting || SWITCHABLE_MODULES.some((x) => !m[x])) throw new Error(NOT_UNDERSTOOD);
  return m;
};

/** POS, Projects, Operations and Accounting for an organisation's platform account. */
export async function getProductModules(product: string, platformTenantId: string): Promise<ProductModules> {
  return modulesOf(await apiRequest('GET', `/platform/${product}/modules/${encodeURIComponent(platformTenantId)}`));
}

/** Switches POS, Projects or Operations on or off; returns them all, and Accounting, as they are now. */
export async function setProductModule(product: string, platformTenantId: string, module: SwitchableModule, on: boolean): Promise<ProductModules> {
  return modulesOf(await apiRequest('PUT', `/platform/${product}/modules/${encodeURIComponent(platformTenantId)}/${module}`, { on }));
}

/** What the confirm dialog says. */
export function switchExplain(module: SwitchableModule, on: boolean): string {
  const name = MODULE_NAMES[module];
  if (!on) return `The organisation's people can't use Figbloom ${name} until it is switched on again. Recorded on the Figbloom platform with your email.`;
  const withAccounting = WITH_ACCOUNTING.includes(module) ? ` Accounting is switched on too, because ${name} needs it.` : '';
  return `Figbloom ${name} sets itself up for this organisation from its company profile.${withAccounting} Recorded on the Figbloom platform with your email.`;
}
