import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

// The SMS Center's balance is what the provider says is left, never a made-up number.
const balance = vi.hoisted(() => ({ answer: (): Promise<number | null> => Promise.resolve(null) }));
vi.mock('../../lib/smsApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/smsApi')>()),
  getSmsBalance: () => balance.answer(),
}));
vi.mock('../../lib/supabase', () => {
  const b: Record<string, unknown> = {};
  for (const k of ['select', 'eq', 'gte', 'order', 'range', 'limit']) b[k] = () => b;
  b.single = b.maybeSingle = () => Promise.resolve({ data: null, error: null });
  b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(ok);
  return { supabase: { from: () => b, auth: { getUser: () => Promise.resolve({ data: { user: { id: 'u1' } } }) } } };
});

import { SMSCenter } from './Sms';
import { SmsNotConnectedError } from '../../lib/smsApi';

const tile = (label: string) => screen.getAllByText(label).map((el) => el.parentElement?.textContent);

beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(cleanup);

describe('SMS Center balance', () => {
  it("says SMS isn't set up, with no number of messages left", async () => {
    balance.answer = () => Promise.reject(new SmsNotConnectedError());
    render(<SMSCenter />);
    expect((await screen.findAllByText('Not set up')).length).toBeGreaterThan(0);
    expect(tile('SMS Balance').every((t) => t === 'SMS BalanceNot set up')).toBe(true);
    expect(document.body.textContent).not.toContain('30,000');
    expect(screen.queryByText('Remaining SMS')).toBeNull();
  });

  it("shows the provider's own figure once connected", async () => {
    balance.answer = () => Promise.resolve(1234.5);
    render(<SMSCenter />);
    await screen.findAllByText('1,234.5');
    expect(tile('SMS Balance').every((t) => t === 'SMS Balance1,234.5')).toBe(true);
  });
});
