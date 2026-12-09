import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { handle, intParam } from '@/lib/route';
import { getProviderRaw, getValidationRaw } from '@/lib/searches';

/** The provider's raw API response for one step, or with `validation` the email validators' answers (for debugging). */
export const GET = handle(async (req: Request, { params }: { params: Promise<{ id: string; provider: string }> }) => {
  const user = await requireUser(req);
  const { id, provider } = await params;
  if (provider === 'validation') return NextResponse.json(await getValidationRaw(user.id, intParam(id)));
  return NextResponse.json(await getProviderRaw(user.id, intParam(id), provider));
});
