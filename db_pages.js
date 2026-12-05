// db_pages.js: reads every row of a Supabase (PostgREST) query, a page at a time. PostgREST caps each answer at its
// max-rows setting whatever range is asked for, so one range(0, 9999) can silently stop short. readAll() asks for the
// next page until a page comes back shorter than asked. The query must have a stable order (order by a unique key).
export const PAGE_SIZE = 1000;

/**
 * makeQuery: () => a fresh query builder (select ... order ...), without range. what: named in the error. Resolves all
 * rows.
 */
export async function readAll(makeQuery, what, pageSize = PAGE_SIZE) {
  const rows = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await makeQuery().range(from, from + pageSize - 1);
    if (error) throw new Error(`${what}: ${error.message || "failed"}`);
    const page = data ?? [];
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}
