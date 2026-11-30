/**
 * Accounts and sessions.
 *
 * - Passwords: scrypt (node:crypto), stored as "scrypt$<salt hex>$<hash hex>".
 * - Sessions: a random token in an HttpOnly cookie; only its SHA-256 is stored in the sessions table.
 * - A signed-in user may use the app only when an admin has approved them (status = 'approved').
 */
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { db } from './db';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export const SESSION_COOKIE = 'cf_session';
export const SESSION_DAYS = 30;

export type Role = 'user' | 'admin';
export type UserStatus = 'pending' | 'approved' | 'disabled';

export interface User {
  id: number;
  email: string;
  name: string;
  role: Role;
  status: UserStatus;
  created_at: string;
  approved_at: string | null;
  last_login_at: string | null;
}

export const USER_COLS = 'id, email, name, role, status, created_at, approved_at, last_login_at';

export class AuthError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

// ------------------------------------------------------------------ passwords

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algo, saltHex, hashHex] = stored.split('$');
  if (algo !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length);
  return timingSafeEqual(actual, expected);
}

/** Used for unknown emails so a login takes the same time whether or not the account exists. */
const DUMMY_HASH = `scrypt$${'00'.repeat(16)}$${'00'.repeat(64)}`;

// ------------------------------------------------------------------ sessions

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

export async function createSession(userId: number): Promise<{ token: string; expires: Date }> {
  const token = randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000);
  const sql = await db();
  await sql`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (${sha256(token)}, ${userId}, ${expires})`;
  // Housekeeping: drop expired sessions now and then.
  if (Math.random() < 0.05) await sql`DELETE FROM sessions WHERE expires_at < now()`;
  return { token, expires };
}

export async function deleteSession(token: string | undefined) {
  if (!token) return;
  const sql = await db();
  await sql`DELETE FROM sessions WHERE token_hash = ${sha256(token)}`;
}

/** The user a session token belongs to (any status), or null if the token is unknown or expired. */
export async function userForSession(token: string | undefined | null): Promise<User | null> {
  if (!token || token.length > 100) return null;
  const sql = await db();
  const [u] = await sql`
    SELECT ${sql.unsafe(USER_COLS.split(', ').map((c) => `u.${c}`).join(', '))}
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ${sha256(token)} AND s.expires_at > now()`;
  return (u as unknown as User) ?? null;
}

export function sessionCookie(token: string, expires: Date) {
  return {
    name: SESSION_COOKIE,
    value: token,
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    path: '/',
    expires,
  };
}

function cookieFrom(req: Request, name: string): string | undefined {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

export const sessionToken = (req: Request) => cookieFrom(req, SESSION_COOKIE);

// ------------------------------------------------------------------ guards for route handlers

/**
 * Cookie-authenticated state-changing requests must come from this site.
 * (SameSite=Lax already blocks most cross-site requests; this also covers same-site subdomains.)
 */
function checkOrigin(req: Request) {
  if (req.method === 'GET' || req.method === 'HEAD') return;
  const origin = req.headers.get('origin');
  if (!origin) return;
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host');
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    throw new AuthError('Bad origin.', 403);
  }
  if (host && originHost !== host) throw new AuthError('Cross-site request blocked.', 403);
}

/** Signed in, any status (for the auth routes themselves). */
export async function requireSession(req: Request): Promise<User> {
  checkOrigin(req);
  const user = await userForSession(sessionToken(req));
  if (!user) throw new AuthError('Sign in to continue.', 401);
  return user;
}

/** Signed in and approved by an admin. */
export async function requireUser(req: Request): Promise<User> {
  const user = await requireSession(req);
  if (user.status === 'pending') throw new AuthError('Your account is waiting for an administrator to approve it.', 403);
  if (user.status !== 'approved') throw new AuthError('Your account has been disabled by an administrator.', 403);
  return user;
}

export async function requireAdmin(req: Request): Promise<User> {
  const user = await requireUser(req);
  if (user.role !== 'admin') throw new AuthError('Administrators only.', 403);
  return user;
}

// ------------------------------------------------------------------ register / login

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateRegistration(input: { email?: unknown; name?: unknown; password?: unknown }) {
  const email = String(input.email ?? '').trim().toLowerCase();
  const name = String(input.name ?? '').trim();
  const password = String(input.password ?? '');
  if (!EMAIL_RE.test(email) || email.length > 254) throw new AuthError('Enter a valid email address.', 400);
  if (!name || name.length > 80) throw new AuthError('Enter your name (up to 80 characters).', 400);
  if (password.length < 8) throw new AuthError('Use a password of at least 8 characters.', 400);
  if (password.length > 200) throw new AuthError('That password is too long.', 400);
  return { email, name, password };
}

/**
 * Create an account. The first account (or the one matching ADMIN_EMAIL, if set) becomes an approved
 * admin and takes over any data saved before accounts existed. Everyone else starts as 'pending'.
 */
export async function registerUser(input: { email?: unknown; name?: unknown; password?: unknown }): Promise<User> {
  const { email, name, password } = validateRegistration(input);
  const passwordHash = await hashPassword(password);
  const adminEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const sql = await db();

  return sql.begin(async (tx) => {
    // Serialise registrations so two simultaneous "first" sign-ups can't both become admin.
    await tx`LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE`;
    const [{ admins }] = await tx`SELECT count(*)::int AS admins FROM users WHERE role = 'admin'`;
    const [taken] = await tx`SELECT 1 FROM users WHERE email = ${email}`;
    if (taken) throw new AuthError('An account with this email already exists. Sign in instead.', 409);

    const makeAdmin = adminEmail ? email === adminEmail : admins === 0;
    const [user] = await tx`
      INSERT INTO users (email, name, password_hash, role, status, approved_at)
      VALUES (${email}, ${name}, ${passwordHash}, ${makeAdmin ? 'admin' : 'user'},
              ${makeAdmin ? 'approved' : 'pending'}, ${makeAdmin ? new Date() : null})
      RETURNING ${tx.unsafe(USER_COLS)}`;

    if (makeAdmin && admins === 0) await claimLegacyData(tx, user.id);
    return user as unknown as User;
  });
}

/** Hand data created before accounts existed (user_id NULL) to the first admin. */
async function claimLegacyData(tx: any, userId: number) {
  await tx`UPDATE api_keys SET user_id = ${userId} WHERE user_id IS NULL`;
  await tx`UPDATE searches SET user_id = ${userId} WHERE user_id IS NULL`;
  await tx`UPDATE integration_keys SET user_id = ${userId} WHERE user_id IS NULL`;
  await tx`
    INSERT INTO user_settings (user_id, key, value)
    SELECT ${userId}, key, value FROM settings WHERE key IN ('providers', 'general')
    ON CONFLICT DO NOTHING`;
}

export async function login(emailInput: unknown, passwordInput: unknown): Promise<User> {
  const email = String(emailInput ?? '').trim().toLowerCase();
  const password = String(passwordInput ?? '');
  const sql = await db();
  const [row] = await sql`SELECT ${sql.unsafe(USER_COLS)}, password_hash FROM users WHERE email = ${email}`;
  const ok = await verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
  if (!row || !ok) throw new AuthError('Wrong email or password.', 401);
  await sql`UPDATE users SET last_login_at = now() WHERE id = ${row.id}`;
  const { password_hash: _, ...user } = row;
  return user as unknown as User;
}
