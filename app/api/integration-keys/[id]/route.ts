import { NextResponse } from 'next/server';
import { requireKeyAdmin, revokeIntegrationKey } from '@/lib/integration-keys';
import { handle, intParam } from '@/lib/route';

export const DELETE = handle(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  requireKeyAdmin(req);
  const key = await revokeIntegrationKey(intParam((await params).id));
  if (!key) return NextResponse.json({ error: 'Key not found.' }, { status: 404 });
  return NextResponse.json(key, { headers: { 'Cache-Control': 'no-store' } });
});
