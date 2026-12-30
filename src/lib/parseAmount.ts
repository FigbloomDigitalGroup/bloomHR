/** An amount as typed in a sheet: 85000, "85,000", "KSh 85,000.50". Empty or unreadable is null, never a wrong number. */
export function parseAmount(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/ksh|kes|[,\s]/gi, '');
  return /^\d+(\.\d+)?$/.test(cleaned) ? Number(cleaned) : null;
}
