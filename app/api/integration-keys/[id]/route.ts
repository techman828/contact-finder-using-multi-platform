import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { getIntegrationKeySecret, revokeIntegrationKey } from '@/lib/integration-keys';
import { handle, intParam } from '@/lib/route';

const headers = { 'Cache-Control': 'no-store' };

/** The full key, so its owner can view or copy it again. */
export const GET = handle(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const user = await requireUser(req);
  const secret = await getIntegrationKeySecret(user.id, intParam((await params).id));
  if (!secret) return NextResponse.json({ error: 'This key can’t be shown.' }, { status: 404, headers });
  return NextResponse.json({ secret }, { headers });
});

export const DELETE = handle(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const user = await requireUser(req);
  const key = await revokeIntegrationKey(user.id, intParam((await params).id));
  if (!key) return NextResponse.json({ error: 'Key not found.' }, { status: 404 });
  return NextResponse.json(key, { headers });
});
