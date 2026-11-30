import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { createIntegrationKey, listIntegrationKeys } from '@/lib/integration-keys';
import { handle } from '@/lib/route';

const headers = { 'Cache-Control': 'no-store' };

export const GET = handle(async (req: Request) => {
  const user = await requireUser(req);
  return NextResponse.json(await listIntegrationKeys(user.id), { headers });
});

export const POST = handle(async (req: Request) => {
  const user = await requireUser(req);
  const body = await req.json().catch(() => null);
  const label = typeof body?.label === 'string' ? body.label.trim() : '';
  if (!label || label.length > 80) {
    return NextResponse.json({ error: 'Enter a label of 1–80 characters.' }, { status: 400 });
  }
  return NextResponse.json(await createIntegrationKey(user.id, label), { status: 201, headers });
});
