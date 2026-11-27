import { NextResponse } from 'next/server';
import { createIntegrationKey, listIntegrationKeys, requireKeyAdmin } from '@/lib/integration-keys';
import { handle } from '@/lib/route';

const headers = { 'Cache-Control': 'no-store' };

export const GET = handle(async (req: Request) => {
  requireKeyAdmin(req);
  return NextResponse.json(await listIntegrationKeys(), { headers });
});

export const POST = handle(async (req: Request) => {
  requireKeyAdmin(req);
  const body = await req.json().catch(() => null);
  const label = typeof body?.label === 'string' ? body.label.trim() : '';
  if (!label || label.length > 80) {
    return NextResponse.json({ error: 'Enter a label of 1–80 characters.' }, { status: 400 });
  }
  return NextResponse.json(await createIntegrationKey(label), { status: 201, headers });
});
