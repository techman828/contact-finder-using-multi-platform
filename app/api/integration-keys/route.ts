import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { createIntegrationKey, integrationKeyLabel, listIntegrationKeys } from '@/lib/integration-keys';
import { handle } from '@/lib/route';

const headers = { 'Cache-Control': 'no-store' };

export const GET = handle(async (req: Request) => {
  const user = await requireUser(req);
  return NextResponse.json(await listIntegrationKeys(user.id), { headers });
});

export const POST = handle(async (req: Request) => {
  const user = await requireUser(req);
  const body = await req.json().catch(() => null);
  return NextResponse.json(await createIntegrationKey(user.id, integrationKeyLabel(body?.label)), { status: 201, headers });
});
