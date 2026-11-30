import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth';
import { handle, intParam } from '@/lib/route';
import { deleteUser, updateUser } from '@/lib/users';

type Ctx = { params: Promise<{ id: string }> };

/** Body: { status?: 'pending' | 'approved' | 'disabled', role?: 'user' | 'admin' } */
export const PATCH = handle(async (req: Request, { params }: Ctx) => {
  const admin = await requireAdmin(req);
  const body = await req.json().catch(() => ({}));
  return NextResponse.json(await updateUser(admin, intParam((await params).id), { status: body?.status, role: body?.role }));
});

export const DELETE = handle(async (req: Request, { params }: Ctx) => {
  const admin = await requireAdmin(req);
  await deleteUser(admin, intParam((await params).id));
  return new Response(null, { status: 204 });
});
