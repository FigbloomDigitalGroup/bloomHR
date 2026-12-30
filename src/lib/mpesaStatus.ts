import { ApiError, apiRequest } from './adminApi';

/** Whether the company's own M-Pesa is set up on the server (mpesa.js, GET /mpesa/status), and its paybill. */
export interface MpesaStatus {
  state: 'checking' | 'connected' | 'not-set-up' | 'unknown';
  paybill: string | null;
}

export async function loadMpesaStatus(): Promise<MpesaStatus> {
  try {
    const { connected, paybill } = await apiRequest<{ connected: boolean; paybill: string | null }>('GET', '/mpesa/status');
    return connected ? { state: 'connected', paybill } : { state: 'not-set-up', paybill: null };
  } catch (err) {
    // a server without M-Pesa has no /mpesa addresses at all (app.js mounts them only where payments run)
    return { state: err instanceof ApiError && err.status === 404 ? 'not-set-up' : 'unknown', paybill: null };
  }
}
