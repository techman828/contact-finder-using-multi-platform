import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { handle } from '@/lib/route';
import { publicSettings, saveSettings } from '@/lib/settings';

/** The signed-in user's own settings and API keys. */
export const GET = handle(async (req: Request) => NextResponse.json(await publicSettings(await requireUser(req))));

export const PUT = handle(async (req: Request) => {
  const user = await requireUser(req);
  return NextResponse.json(await saveSettings(user, await req.json()));
});
