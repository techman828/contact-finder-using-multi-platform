import { NextResponse } from 'next/server';
import { createSession, login, sessionCookie } from '@/lib/auth';
import { handle } from '@/lib/route';

export const POST = handle(async (req: Request) => {
  const body = await req.json().catch(() => ({}));
  const user = await login(body?.email, body?.password);
  const { token, expires } = await createSession(user.id);
  const res = NextResponse.json({ user });
  res.cookies.set(sessionCookie(token, expires));
  return res;
});
