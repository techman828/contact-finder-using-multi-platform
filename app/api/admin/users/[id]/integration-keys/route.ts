import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth';
import { createIntegrationKey, integrationKeyLabel, listIntegrationKeys } from '@/lib/integration-keys';
import { handle, intParam } from '@/lib/route';
import { getUser } from '@/lib/users';

type Ctx = { params: Promise<{ id: string }> };

const headers = { 'Cache-Control': 'no-store' };

/** Any user's integration keys, for admins. */
export const GET = handle(async (req: Request, { params }: Ctx) => {
  await requireAdmin(req);
  const user = await getUser(intParam((await params).id));
  return NextResponse.json(await listIntegrationKeys(user.id), { headers });
});

/** Create a key that belongs to the user. This response is the only time the admin sees the full key. */
export const POST = handle(async (req: Request, { params }: Ctx) => {
  await requireAdmin(req);
  const user = await getUser(intParam((await params).id));
  const body = await req.json().catch(() => null);
  return NextResponse.json(await createIntegrationKey(user.id, integrationKeyLabel(body?.label)), { status: 201, headers });
});
