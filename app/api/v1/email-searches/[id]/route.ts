import { after, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { requireIntegrationKey } from '@/lib/integration-keys';
import { handle, intParam } from '@/lib/route';
import { isUsableEmail } from '@/lib/validation';
import { advance, reconcile } from '@/lib/waterfall';

export const maxDuration = 300;

export const GET = handle(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { keyId } = await requireIntegrationKey(req);
  const id = intParam((await params).id);
  const sql = await db();
  const [search] = await sql`
    SELECT id, linkedin_url AS url, status, emails
    FROM searches WHERE id = ${id} AND integration_key_id = ${keyId}`;
  if (!search) return NextResponse.json({ error: 'Search not found.' }, { status: 404 });

  if (search.status === 'running' && (await reconcile(id)).length) {
    after(() => advance(id).catch((err) => console.error(`[search ${id}] advance failed`, err)));
  }
  // Emails a validator found invalid are listed (marked) but don't make the search a success.
  const status = search.status === 'done' && !search.emails.some(isUsableEmail) ? 'not_found' : search.status;
  return NextResponse.json({ ...search, status }, { headers: { 'Cache-Control': 'no-store' } });
});
