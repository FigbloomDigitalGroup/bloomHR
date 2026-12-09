import { apiRequest } from './adminApi';

// Figbloom POS and Figbloom Projects per organisation (its platform account), switched on and off from the console's
// Accounting organisations page: /platform/<product>/modules/:tenantId (their state) and
// /platform/<product>/modules/:tenantId/:module (switch one, body { on }). See platform_product_modules.js.
// Switching POS on switches Accounting on too; the platform refuses to switch Accounting off while POS is on, and its
// message is shown as it is.

export type SwitchableModule = 'pos' | 'projects';
export const SWITCHABLE_MODULES: SwitchableModule[] = ['pos', 'projects'];

export const MODULE_NAMES: Record<SwitchableModule | 'accounting', string> = {
  accounting: 'Accounting',
  pos: 'POS',
  projects: 'Projects',
};

export interface ModuleState {
  on: boolean;
  /** the platform's status (trial, active, past_due, suspended, cancelled), or null when never switched on */
  status: string | null;
  /** the product has set the organisation up (linked its platform account); false while on means not set up yet */
  set_up: boolean;
}

export type ProductModules = Record<SwitchableModule | 'accounting', ModuleState>;

const NOT_UNDERSTOOD = 'The Figbloom platform sent something the console does not understand.';

const modulesOf = (result: { organization?: { modules?: ProductModules } } | null | undefined): ProductModules => {
  const m = result?.organization?.modules;
  if (!m || !m.pos || !m.projects || !m.accounting) throw new Error(NOT_UNDERSTOOD);
  return m;
};

/** POS, Projects and Accounting for an organisation's platform account. */
export async function getProductModules(product: string, platformTenantId: string): Promise<ProductModules> {
  return modulesOf(await apiRequest('GET', `/platform/${product}/modules/${encodeURIComponent(platformTenantId)}`));
}

/** Switches POS or Projects on or off; returns all three as they are now. */
export async function setProductModule(product: string, platformTenantId: string, module: SwitchableModule, on: boolean): Promise<ProductModules> {
  return modulesOf(await apiRequest('PUT', `/platform/${product}/modules/${encodeURIComponent(platformTenantId)}/${module}`, { on }));
}

/** What the confirm dialog says (again: "Set up again", for a product that is on but hasn't set the company up). */
export function switchExplain(module: SwitchableModule, on: boolean, again = false): string {
  const name = MODULE_NAMES[module];
  if (!on) return `The organisation's people can't use Figbloom ${name} until it is switched on again. Recorded on the Figbloom platform with your email.`;
  if (again) {
    return `Figbloom ${name} is on but hasn't set this organisation up yet. It is asked again to set it up from the company ` +
      "profile and to invite the organisation's admin. Recorded on the Figbloom platform with your email.";
  }
  const withAccounting = module === 'pos' ? ' Accounting is switched on too, because POS needs it.' : '';
  return `Figbloom ${name} sets itself up for this organisation from its company profile and invites the organisation's admin.` +
    `${withAccounting} Recorded on the Figbloom platform with your email.`;
}

/** Why a product can't be switched on for an organisation without an admin email. */
export const noAdminMessage = (organisation: string, module: SwitchableModule) =>
  `${organisation} has no admin with an email address, and Figbloom ${MODULE_NAMES[module]} needs one to set it up. ` +
  'Add an admin to the organisation first, then switch it on.';
