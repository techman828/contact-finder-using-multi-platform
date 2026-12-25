import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth';
import { revokeIntegrationKey } from '@/lib/integration-keys';
import { handle, intParam } from '@/lib/route';

/** Revoke a user's integration key. There is no GET: only the owner can view a full key again. */
export const DELETE = handle(async (req: Request, { params }: { params: Promise<{ id: string; keyId: string }> }) => {
  await requireAdmin(req);
  const { id, keyId } = await params;
  const key = await revokeIntegrationKey(intParam(id), intParam(keyId));
  if (!key) return NextResponse.json({ error: 'Key not found.' }, { status: 404 });
  return NextResponse.json(key, { headers: { 'Cache-Control': 'no-store' } });
});
