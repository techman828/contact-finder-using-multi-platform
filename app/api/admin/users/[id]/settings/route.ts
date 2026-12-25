import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth';
import { handle, intParam } from '@/lib/route';
import { publicSettings, saveSettings } from '@/lib/settings';
import { managedOwner } from '@/lib/users';

type Ctx = { params: Promise<{ id: string }> };

const headers = { 'Cache-Control': 'no-store' };

/** Any user's settings and provider API keys (masked), for admins. Same shape as /api/settings. */
export const GET = handle(async (req: Request, { params }: Ctx) => {
  await requireAdmin(req);
  return NextResponse.json(await publicSettings(await managedOwner(intParam((await params).id))), { headers });
});

export const PUT = handle(async (req: Request, { params }: Ctx) => {
  await requireAdmin(req);
  const owner = await managedOwner(intParam((await params).id));
  return NextResponse.json(await saveSettings(owner, await req.json()), { headers });
});
