import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('old addresses', () => {
  it('/loanadmin goes to Loans', () => {
    const app = readFileSync(join(__dirname, '..', 'App.tsx'), 'utf8');
    expect(app).toContain('<Route path="/loanadmin" element={<Navigate to="/loans" replace />} />');
    expect(app).toContain("gate('/loans', <LoansAdmin />)");
  });
});
