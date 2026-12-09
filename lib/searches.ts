/** Search history. Every query is limited to one user's searches. */
import { db } from './db';
import type { Search } from './types';

const SEARCH_COLS = 'id, linkedin_url, status, full_name, headline, emails, phones, created_at, finished_at';

export async function getSearch(userId: number, id: number): Promise<Search | null> {
  const sql = await db();
  const [s] = await sql`SELECT ${sql.unsafe(SEARCH_COLS)} FROM searches WHERE id = ${id} AND user_id = ${userId}`;
  if (!s) return null;
  const providers = await sql`
    SELECT provider, position, status, message, emails, phones, person, credits_left, duration_ms, api_key_label
    FROM provider_results WHERE search_id = ${id} ORDER BY position`;
  return { ...(s as unknown as Search), providers: providers as any };
}

export async function listSearches(userId: number, { q = '', limit = 50, offset = 0 } = {}) {
  const sql = await db();
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const where = q
    ? sql`WHERE user_id = ${userId} AND (linkedin_url ILIKE ${like} OR full_name ILIKE ${like} OR emails::text ILIKE ${like} OR phones::text ILIKE ${like})`
    : sql`WHERE user_id = ${userId}`;
  const [rows, [{ total }]] = await Promise.all([
    sql`SELECT ${sql.unsafe(SEARCH_COLS)} FROM searches ${where} ORDER BY id DESC LIMIT ${limit} OFFSET ${offset}`,
    sql`SELECT count(*)::int AS total FROM searches ${where}`,
  ]);
  return { rows: rows as unknown as Search[], total: total as number };
}

export async function getProviderRaw(userId: number, searchId: number, provider: string) {
  const sql = await db();
  const [row] = await sql`
    SELECT p.raw FROM provider_results p JOIN searches s ON s.id = p.search_id
    WHERE p.search_id = ${searchId} AND p.provider = ${provider} AND s.user_id = ${userId}`;
  return row?.raw ?? null;
}

/** The email validators' raw answers for a search, keyed by lower-cased email. */
export async function getValidationRaw(userId: number, searchId: number) {
  const sql = await db();
  const [row] = await sql`SELECT validation_raw FROM searches WHERE id = ${searchId} AND user_id = ${userId}`;
  return row?.validation_raw ?? null;
}

export async function deleteSearch(userId: number, id: number) {
  const sql = await db();
  await sql`DELETE FROM searches WHERE id = ${id} AND user_id = ${userId}`;
}

export async function clearSearches(userId: number) {
  const sql = await db();
  await sql`DELETE FROM searches WHERE user_id = ${userId}`;
}

/** Stream-friendly batches for CSV export. */
export async function* allSearches(userId: number, batch = 500) {
  const sql = await db();
  for (let lastId = 2 ** 31 - 1; ; ) {
    const rows = await sql`
      SELECT ${sql.unsafe(SEARCH_COLS)} FROM searches
      WHERE user_id = ${userId} AND id < ${lastId} ORDER BY id DESC LIMIT ${batch}`;
    if (!rows.length) return;
    yield rows as unknown as Search[];
    lastId = rows[rows.length - 1].id;
  }
}
