/**
 * Integration keys (cf_...) let a user's own backend call the versioned email-finder API.
 * Each key belongs to one user; searches made with it run on that user's provider API keys,
 * and stop working as soon as the user is no longer approved.
 *
 * Requests are matched by the key's SHA-256. The full key is also kept so its owner can view it
 * again on the API Keys page; it is never included in a list, only returned for one key on request,
 * and it is erased when the key is revoked. Admins can list, create and revoke any user's keys, but
 * only see the full key of one they create, once.
 */
import { createHash, randomBytes } from 'node:crypto';
import { db } from './db';

export interface IntegrationKey {
  id: number;
  label: string;
  preview: string;
  created_at: string;
  revoked_at: string | null;
  /** The full key can be shown again (false for revoked keys and keys created before keys were stored). */
  viewable: boolean;
}

const COLUMNS = 'id, label, preview, created_at, revoked_at, (secret IS NOT NULL AND revoked_at IS NULL) AS viewable';

const hash = (value: string) => createHash('sha256').update(value).digest();
const bearer = (req: Request) => /^Bearer (\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];

function fail(message: string, status: number): never {
  throw Object.assign(new Error(message), { status });
}

/** Validate the Bearer key. Returns the key id and its owner. */
export async function requireIntegrationKey(req: Request): Promise<{ keyId: number; userId: number }> {
  const secret = bearer(req);
  if (!secret || !/^cf_[a-f0-9]{64}$/.test(secret)) fail('Invalid API key.', 401);
  const sql = await db();
  const [key] = await sql`
    SELECT k.id, k.user_id, u.status FROM integration_keys k LEFT JOIN users u ON u.id = k.user_id
    WHERE k.secret_hash = ${hash(secret).toString('hex')} AND k.revoked_at IS NULL`;
  if (!key) fail('Invalid API key.', 401);
  if (key.user_id == null || key.status !== 'approved') fail('The account that owns this API key is not authorized.', 403);
  return { keyId: key.id, userId: key.user_id };
}

export async function listIntegrationKeys(userId: number) {
  const sql = await db();
  return sql<IntegrationKey[]>`
    SELECT ${sql.unsafe(COLUMNS)} FROM integration_keys WHERE user_id = ${userId} ORDER BY id DESC`;
}

/** Validate the label of a new key (from a request body). */
export function integrationKeyLabel(value: unknown): string {
  const label = typeof value === 'string' ? value.trim() : '';
  if (!label || label.length > 80) fail('Enter a label of 1–80 characters.', 400);
  return label;
}

export async function createIntegrationKey(userId: number, label: string) {
  const secret = `cf_${randomBytes(32).toString('hex')}`;
  const sql = await db();
  const [key] = await sql<IntegrationKey[]>`
    INSERT INTO integration_keys (user_id, label, secret_hash, preview, secret)
    VALUES (${userId}, ${label}, ${hash(secret).toString('hex')}, ${`cf_…${secret.slice(-6)}`}, ${secret})
    RETURNING ${sql.unsafe(COLUMNS)}`;
  return { key, secret };
}

/** The full key of one of the user's active keys, or null if it can't be shown. */
export async function getIntegrationKeySecret(userId: number, id: number): Promise<string | null> {
  const sql = await db();
  const [key] = await sql`
    SELECT secret FROM integration_keys WHERE id = ${id} AND user_id = ${userId} AND revoked_at IS NULL`;
  return key?.secret ?? null;
}

export async function revokeIntegrationKey(userId: number, id: number) {
  const sql = await db();
  const [key] = await sql<IntegrationKey[]>`
    UPDATE integration_keys SET revoked_at = coalesce(revoked_at, now()), secret = NULL WHERE id = ${id} AND user_id = ${userId}
    RETURNING ${sql.unsafe(COLUMNS)}`;
  return key;
}
