import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { revokeIntegrationKey } from '@/lib/integration-keys';
import { handle, intParam } from '@/lib/route';

export const DELETE = handle(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const user = await requireUser(req);
  const key = await revokeIntegrationKey(user.id, intParam((await params).id));
  if (!key) return NextResponse.json({ error: 'Key not found.' }, { status: 404 });
  return NextResponse.json(key, { headers: { 'Cache-Control': 'no-store' } });
});
