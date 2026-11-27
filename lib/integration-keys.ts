import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { db } from './db';

export interface IntegrationKey {
  id: number;
  label: string;
  preview: string;
  created_at: string;
  revoked_at: string | null;
}

const hash = (value: string) => createHash('sha256').update(value).digest();
const bearer = (req: Request) => /^Bearer (\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];

function fail(message: string, status: number): never {
  throw Object.assign(new Error(message), { status });
}

export function requireKeyAdmin(req: Request) {
  const expected = process.env.INTEGRATION_ADMIN_TOKEN;
  if (!expected) fail('Set INTEGRATION_ADMIN_TOKEN on the server to enable key management.', 503);
  const token = bearer(req);
  if (!token || !timingSafeEqual(hash(token), hash(expected))) fail('Invalid management token.', 401);
}

export async function requireIntegrationKey(req: Request): Promise<number> {
  const secret = bearer(req);
  if (!secret || !/^cf_[a-f0-9]{64}$/.test(secret)) fail('Invalid API key.', 401);
  const sql = await db();
  const [key] = await sql`SELECT id FROM integration_keys WHERE secret_hash = ${hash(secret).toString('hex')} AND revoked_at IS NULL`;
  if (!key) fail('Invalid API key.', 401);
  return key.id;
}

export async function listIntegrationKeys() {
  const sql = await db();
  return sql<IntegrationKey[]>`
    SELECT id, label, preview, created_at, revoked_at FROM integration_keys ORDER BY id DESC`;
}

export async function createIntegrationKey(label: string) {
  const secret = `cf_${randomBytes(32).toString('hex')}`;
  const sql = await db();
  const [key] = await sql<IntegrationKey[]>`
    INSERT INTO integration_keys (label, secret_hash, preview)
    VALUES (${label}, ${hash(secret).toString('hex')}, ${`cf_…${secret.slice(-6)}`})
    RETURNING id, label, preview, created_at, revoked_at`;
  return { key, secret };
}

export async function revokeIntegrationKey(id: number) {
  const sql = await db();
  const [key] = await sql<IntegrationKey[]>`
    UPDATE integration_keys SET revoked_at = coalesce(revoked_at, now()) WHERE id = ${id}
    RETURNING id, label, preview, created_at, revoked_at`;
  return key;
}
