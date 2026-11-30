import { NextResponse } from 'next/server';
import { createSession, registerUser, sessionCookie } from '@/lib/auth';
import { handle } from '@/lib/route';

/** Create an account and sign in. New accounts wait for an admin's approval (except the very first one). */
export const POST = handle(async (req: Request) => {
  const body = await req.json().catch(() => ({}));
  const user = await registerUser(body ?? {});
  const { token, expires } = await createSession(user.id);
  const res = NextResponse.json({ user }, { status: 201 });
  res.cookies.set(sessionCookie(token, expires));
  return res;
});
