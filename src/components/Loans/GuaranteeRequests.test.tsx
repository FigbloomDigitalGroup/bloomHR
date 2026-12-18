import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock('../../lib/loanFormApi', () => ({
  loadMyGuarantees: vi.fn(),
  loadGuarantorView: vi.fn(),
  loadGuaranteesAgain: vi.fn(),
  signAsGuarantor: vi.fn(),
  signAsGuarantorAgain: vi.fn(),
  declineGuarantee: vi.fn(),
  downloadLoanFormPdf: vi.fn(),
}));
vi.mock('../../lib/signatures', () => ({
  loadMySignature: vi.fn(async () => 'data:image/png;base64,SIG'),
  saveMySignature: vi.fn(),
  clearMySignature: vi.fn(),
}));
vi.mock('../../lib/supabase', () => ({ supabase: new Proxy({}, { get: () => { throw new Error('supabase used'); } }) }));

import * as formApi from '../../lib/loanFormApi';
import GuaranteeRequests from './GuaranteeRequests';

const asked = { loan_id: 't1', employee_number: 'E2', guarantor_name: 'Peter Otieno', status: 'asked' };
const view = { loan: { id: 't1', employee_name: 'Jane Wanjiru', principal: 30000, months: 6, product_name: null } };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(formApi.loadMyGuarantees).mockResolvedValue([asked] as never);
  vi.mocked(formApi.loadGuarantorView).mockResolvedValue(view as never);
  vi.mocked(formApi.signAsGuarantorAgain).mockResolvedValue(undefined);
});
afterEach(cleanup);

describe('guaranteeing a repeat loan', () => {
  it('confirms again in one tap, with the saved signature', async () => {
    vi.mocked(formApi.loadGuaranteesAgain).mockResolvedValue({
      t1: { loan_id: 't1', previous_loan_id: 'l1', previous_principal: 12000, settled_amount: 4000, relationship: 'Colleague', alternative_phone: null, residential_address: null },
    });
    render(<GuaranteeRequests employeeNumber="E2" />);
    expect((await screen.findByTestId('guarantee-again-t1')).textContent).toMatch(/earlier loan of KSh 12,000\. This is a top-up: it first clears the KSh 4,000/);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm again' }));
    await vi.waitFor(() => expect(formApi.signAsGuarantorAgain).toHaveBeenCalledWith('t1', 'data:image/png;base64,SIG'));
  });

  it('a loan they did not guarantee before has no one-tap confirm', async () => {
    vi.mocked(formApi.loadGuaranteesAgain).mockResolvedValue({});
    render(<GuaranteeRequests employeeNumber="E2" />);
    expect(await screen.findByRole('button', { name: 'Sign as guarantor' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm again' })).toBeNull();
  });
});
