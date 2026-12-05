// @vitest-environment node
//
// db_pages.js: readAll() reads every page of a query (PostgREST caps each answer at max-rows whatever range is asked),
// until a page comes back shorter than asked; an error stops it.
import { describe, expect, it } from 'vitest';
import { readAll } from '../db_pages.js';

const table = Array.from({ length: 2345 }, (_, i) => ({ id: i }));
// a fake query that, like PostgREST with max-rows 1000, never answers more than 1000 rows
const query = (rows: unknown[], cap = 1000, ranges: [number, number][] = []) => () => ({
  range: async (from: number, to: number) => {
    ranges.push([from, to]);
    return { data: rows.slice(from, Math.min(to + 1, from + cap)), error: null };
  },
});

describe('readAll()', () => {
  it('reads every row, a page at a time, until a short page', async () => {
    const ranges: [number, number][] = [];
    expect(await readAll(query(table, 1000, ranges), 'tenants')).toEqual(table);
    expect(ranges).toEqual([[0, 999], [1000, 1999], [2000, 2999]]);
  });
  it('an exact multiple of the page size asks once more and stops on the empty page', async () => {
    expect(await readAll(query(table.slice(0, 2000)), 'tenants')).toHaveLength(2000);
  });
  it('stops on an error, naming the table', async () => {
    const broken = () => ({ range: async () => ({ data: null, error: { message: 'down' } }) });
    await expect(readAll(broken, 'memberships')).rejects.toThrow('memberships: down');
  });
});
