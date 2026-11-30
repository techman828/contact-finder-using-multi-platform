/** Admin-side user management: approve, disable, change role, delete. */
import { AuthError, USER_COLS, type Role, type User, type UserStatus } from './auth';
import { db } from './db';

export async function listUsers(): Promise<User[]> {
  const sql = await db();
  return (await sql`
    SELECT ${sql.unsafe(USER_COLS)} FROM users
    ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, id`) as unknown as User[];
}

export interface UserUpdate {
  status?: UserStatus;
  role?: Role;
}

/**
 * Change a user's status and/or role. An admin can't lock themselves out, and there is always
 * at least one approved admin left.
 */
export async function updateUser(actor: User, id: number, input: UserUpdate): Promise<User> {
  const status = input.status;
  const role = input.role;
  if (status !== undefined && !['pending', 'approved', 'disabled'].includes(status)) throw new AuthError('Invalid status.', 400);
  if (role !== undefined && !['user', 'admin'].includes(role)) throw new AuthError('Invalid role.', 400);
  if (id === actor.id && ((status && status !== 'approved') || role === 'user')) {
    throw new AuthError("You can't remove your own access. Ask another admin.", 400);
  }

  const sql = await db();
  return sql.begin(async (tx) => {
    const [current] = await tx`SELECT ${tx.unsafe(USER_COLS)} FROM users WHERE id = ${id} FOR UPDATE`;
    if (!current) throw new AuthError('User not found.', 404);

    const nextStatus = status ?? current.status;
    const nextRole = role ?? current.role;
    // Only approved users can be admins.
    if (nextRole === 'admin' && nextStatus !== 'approved') throw new AuthError('Approve the user before making them an admin.', 400);

    const [user] = await tx`
      UPDATE users SET
        status = ${nextStatus},
        role = ${nextRole},
        approved_at = CASE WHEN ${nextStatus}::text = 'approved' THEN COALESCE(approved_at, now()) ELSE approved_at END
      WHERE id = ${id}
      RETURNING ${tx.unsafe(USER_COLS)}`;
    // Signing out a disabled user is not needed for security (every request re-checks the status),
    // but it keeps the sessions table tidy.
    if (nextStatus === 'disabled') await tx`DELETE FROM sessions WHERE user_id = ${id}`;
    return user as unknown as User;
  });
}

/** Delete an account and everything it owns (API keys, settings, searches, integration keys). */
export async function deleteUser(actor: User, id: number) {
  if (id === actor.id) throw new AuthError("You can't delete your own account.", 400);
  const sql = await db();
  const [row] = await sql`DELETE FROM users WHERE id = ${id} RETURNING id`;
  if (!row) throw new AuthError('User not found.', 404);
}
