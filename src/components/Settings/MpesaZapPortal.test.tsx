import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

// Mpesa Zap says whether the company's own M-Pesa is set up, and shows no paybill but the company's own.
const api = vi.hoisted(() => ({ answer: (): Promise<unknown> => Promise.resolve({}) }));
vi.mock('../../lib/adminApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/adminApi')>()),
  apiRequest: () => api.answer(),
}));
vi.mock('../ProtectedRoutes/UserContext', () => ({ useUser: () => ({ user: { email: 'admin@acme.co' } }) }));
vi.mock('../../lib/supabase', () => {
  const b: Record<string, unknown> = {};
  for (const k of ['select', 'neq', 'gt', 'order', 'limit', 'or']) b[k] = () => b;
  b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(ok);
  const channel = { on: () => channel, subscribe: () => channel };
  return { supabase: { from: () => b, channel: () => channel, removeChannel: () => {} } };
});

import MpesaZapPortal from './MpesaZapPortal';
import { ApiError } from '../../lib/adminApi';

const send = () => screen.getByRole('button', { name: /Send Payment/ }) as HTMLButtonElement;

beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(cleanup);

describe('Mpesa Zap', () => {
  it.each([
    ['the server has no M-Pesa at all', () => Promise.reject(new ApiError('Not found', 404))],
    ["the server's M-Pesa isn't this company's", () => Promise.resolve({ connected: false, paybill: null })],
  ])("says M-Pesa isn't set up when %s", async (_why, answer) => {
    api.answer = answer;
    render(<MpesaZapPortal />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe("M-Pesa isn't set up"));
    expect(screen.queryByText(/Paybill/)).toBeNull();
    expect(screen.queryByText(/Stream Active/)).toBeNull();
    expect(send().disabled).toBe(true);
  });

  it("shows the company's own paybill once connected", async () => {
    api.answer = () => Promise.resolve({ connected: true, paybill: '600111' });
    render(<MpesaZapPortal />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('M-Pesa connected'));
    expect(screen.getByText('Paybill: 600111')).toBeTruthy();
    expect(send().disabled).toBe(false);
  });

  it('does not guess when the check fails', async () => {
    api.answer = () => Promise.reject(new Error('Could not reach the server.'));
    render(<MpesaZapPortal />);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe("Couldn't check M-Pesa"));
    expect(screen.queryByText(/Paybill/)).toBeNull();
  });
});
