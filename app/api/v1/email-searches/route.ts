import { after, NextResponse } from 'next/server';
import { requireIntegrationKey } from '@/lib/integration-keys';
import { normalizeLinkedinUrl } from '@/lib/linkedin';
import { handle } from '@/lib/route';
import { advance, createSearch } from '@/lib/waterfall';

export const maxDuration = 300;

export const POST = handle(async (req: Request) => {
  const { keyId, userId } = await requireIntegrationKey(req);
  const body = await req.json().catch(() => null);
  const url = typeof body?.url === 'string' ? normalizeLinkedinUrl(body.url) : null;
  if (!url) {
    return NextResponse.json({ error: 'Enter a LinkedIn profile URL like https://www.linkedin.com/in/username' }, { status: 400 });
  }

  const id = await createSearch(userId, url, keyId);
  after(() => advance(id).catch((err) => console.error(`[search ${id}] advance failed`, err)));
  return NextResponse.json({ id, url, status: 'running' }, {
    status: 202,
    headers: { Location: `/api/v1/email-searches/${id}`, 'Cache-Control': 'no-store' },
  });
});
