import { NextResponse } from 'next/server';
import { deleteSession, SESSION_COOKIE, sessionToken } from '@/lib/auth';
import { handle } from '@/lib/route';

export const POST = handle(async (req: Request) => {
  await deleteSession(sessionToken(req));
  const res = new NextResponse(null, { status: 204 });
  res.cookies.delete(SESSION_COOKIE);
  return res;
});
