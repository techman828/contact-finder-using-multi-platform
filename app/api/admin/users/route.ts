import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth';
import { handle } from '@/lib/route';
import { listUsers } from '@/lib/users';

export const GET = handle(async (req: Request) => {
  await requireAdmin(req);
  return NextResponse.json(await listUsers(), { headers: { 'Cache-Control': 'no-store' } });
});
