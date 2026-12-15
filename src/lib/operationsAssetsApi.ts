import { supabase } from './supabase';

// Client for operations_assets_routes.js: the assets a leaving person still holds, across HR, Fleet and Operations,
// read live from Figbloom Operations by the server.
const API_URL =
  import.meta.env.VITE_API_URL || (import.meta.env.MODE === 'production' ? '/api' : 'http://localhost:3001/api');

export interface HeldAsset {
  id: string;
  /** the product that owns it: hr, fleet or operations */
  source: string;
  name: string;
  asset_tag: string;
  category: string;
  serial_number: string;
  plate_number: string;
  status: string;
  condition: string;
  assigned_at: string;
  source_url: string;
  purchase_cost: string;
  currency: string;
}

export type HeldAssets =
  | { connected: true; assets: HeldAsset[] }
  | { connected: false; reason: 'not_configured' | 'no_platform_tenant' | 'operations_off' | string };

export async function loadHeldAssets(exitId: string): Promise<HeldAssets> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('You are not signed in');
  let response: Response;
  try {
    response = await fetch(`${API_URL}/operations-assets/exits/${encodeURIComponent(exitId)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    throw new Error('Could not reach the server. Check your connection.');
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
  return payload as HeldAssets;
}

export const SOURCE_LABEL: Record<string, string> = { hr: 'HR', fleet: 'Fleet', operations: 'Operations' };
