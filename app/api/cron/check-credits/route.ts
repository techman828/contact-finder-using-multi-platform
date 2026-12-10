import { createHash, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { checkAllKeyCredits } from '@/lib/credit-check';
import { handle } from '@/lib/route';

export const maxDuration = 300;
/** Stop starting new checks this long before maxDuration, so the last ones can finish (30s timeout each). */
const BUDGET_MS = (maxDuration - 45) * 1000;

const digest = (v: string) => createHash('sha256').update(v).digest();

/** Vercel Cron sends `Authorization: Bearer $CRON_SECRET`. Without CRON_SECRET the job can't be triggered. */
function authorized(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  return timingSafeEqual(digest(req.headers.get('authorization') ?? ''), digest(`Bearer ${secret}`));
}

/** Daily: check the remaining credits of every saved provider key (schedule in vercel.json). */
export const GET = handle(async (req: Request) => {
  if (!authorized(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const summary = await checkAllKeyCredits(Date.now() + BUDGET_MS);
  return NextResponse.json(summary, { headers: { 'Cache-Control': 'no-store' } });
});
