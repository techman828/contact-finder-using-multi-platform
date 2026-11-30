/** Server components: the signed-in user, read from the session cookie. */
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { SESSION_COOKIE, type User, userForSession } from './auth';

export async function currentUser(): Promise<User | null> {
  return userForSession((await cookies()).get(SESSION_COOKIE)?.value);
}

/** For pages that need an approved user: sends everyone else to /login or /pending. */
export async function approvedUserOrRedirect(): Promise<User> {
  const user = await currentUser();
  if (!user) redirect('/login');
  if (user.status !== 'approved') redirect('/pending');
  return user;
}
