import { supabase } from './supabase';

// Bloom Loan, for HR (migration 20261218200000, docs/BLOOM_LOAN_API.md): the company's API keys for Bloom Loan, what
// HR has sent it (the outbox) and the calls it made. Making and revoking keys needs an administrator who manages loans;
// the rest, anyone who manages loans. The database checks both.

export type BloomScope = 'loans:read' | 'loans:decide';

export interface BloomLoanKey {
  id: string;
  name: string;
  key_prefix: string;
  scopes: BloomScope[];
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

/** A key just made: `key` is shown this once and never stored. */
export interface NewBloomLoanKey {
  id: string;
  name: string;
  key: string;
  key_prefix: string;
  scopes: BloomScope[];
}

export type DeliveryStatus = 'pending' | 'sending' | 'sent' | 'failed';

export interface BloomLoanDelivery {
  id: string;
  loan_id: string | null;
  event_type: string;
  status: DeliveryStatus;
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  last_status_code: number | null;
  sent_at: string | null;
  created_at: string;
}

export interface BloomLoanCall {
  id: string;
  method: string;
  route: string;
  loan_id: string | null;
  status_code: number;
  error_code: string | null;
  created_at: string;
}

const friendly = (error: { message?: string } | null) => new Error(error?.message || 'Not saved. Please try again.');

export async function loadBloomLoanKeys(): Promise<BloomLoanKey[]> {
  const { data, error } = await supabase.rpc('bloom_loan_api_key_list');
  if (error) throw friendly(error);
  return (data ?? []) as BloomLoanKey[];
}

export async function createBloomLoanKey(name: string, scopes: BloomScope[]): Promise<NewBloomLoanKey> {
  const { data, error } = await supabase.rpc('bloom_loan_api_key_create', { p_name: name.trim(), p_scopes: scopes });
  if (error) throw friendly(error);
  return data as NewBloomLoanKey;
}

export async function revokeBloomLoanKey(id: string): Promise<void> {
  const { error } = await supabase.rpc('bloom_loan_api_key_revoke', { p_id: id });
  if (error) throw friendly(error);
}

/** The latest deliveries, failed ones first. */
export async function loadBloomLoanDeliveries(limit = 50): Promise<BloomLoanDelivery[]> {
  const { data, error } = await supabase
    .from('bloom_loan_outbox')
    .select('id, loan_id, event_type, status, attempts, next_attempt_at, last_error, last_status_code, sent_at, created_at')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw friendly(error);
  const rows = (data ?? []) as BloomLoanDelivery[];
  return [...rows.filter((d) => d.status === 'failed'), ...rows.filter((d) => d.status !== 'failed')];
}

export async function retryBloomLoanDelivery(id: string): Promise<void> {
  const { error } = await supabase.rpc('bloom_loan_retry_event', { p_id: id });
  if (error) throw friendly(error);
}

export async function loadBloomLoanCalls(limit = 50): Promise<BloomLoanCall[]> {
  const { data, error } = await supabase.rpc('bloom_loan_recent_calls', { p_limit: limit });
  if (error) throw friendly(error);
  return (data ?? []) as BloomLoanCall[];
}

/** In words, for the deliveries list. */
export const deliveryStatusText = (d: Pick<BloomLoanDelivery, 'status' | 'attempts' | 'next_attempt_at'>): string =>
  d.status === 'sent'
    ? 'Delivered'
    : d.status === 'failed'
      ? 'Failed: not sent again unless you retry'
      : d.attempts === 0
        ? 'Waiting to send'
        : `Retrying (attempt ${d.attempts + 1} from ${new Date(d.next_attempt_at).toLocaleString()})`;
