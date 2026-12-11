/**
 * Daily credit check: asks each provider how many credits every saved key has left and stores the
 * answer with the time it was checked (shown next to each key in Settings).
 *
 * Runs from GET /api/cron/check-credits (Vercel Cron, see vercel.json). Covers every key whose
 * provider supports credit checks and whose owner is authorized, enabled or not. Keys checked in the
 * last RECHECK_HOURS (by this job or a manual "Check") are skipped, so a run can be repeated safely.
 */
import { ProviderError } from './http';
import { db } from './db';
import { FAILOVER_CODES, recordKeyCredits, recordKeyError, type KeyRow } from './keys';
import { providerById } from './providers';
import { validatorById } from './validators';

/** A bit under a day, so a daily run whose start time drifts still rechecks every key. */
const RECHECK_HOURS = 20;
/** Keys checked at the same time. */
const CONCURRENCY = 5;

export interface CreditCheckSummary {
  checked: number;
  failed: number;
  /** Keys left for the next run because the time budget ran out. */
  remaining: number;
}

const creditsFn = (provider: string) => (providerById[provider] ?? validatorById[provider])?.credits;

/** Keys due for a check, least recently checked first. */
export async function keysDueForCheck(): Promise<KeyRow[]> {
  const sql = await db();
  const providers = Object.keys({ ...providerById, ...validatorById }).filter((id) => creditsFn(id));
  return (await sql`
    SELECT k.* FROM api_keys k JOIN users u ON u.id = k.user_id
    WHERE u.status = 'approved'
      AND k.provider = ANY(${providers}::text[])
      AND (k.credits_checked_at IS NULL OR k.credits_checked_at < now() - make_interval(hours => ${RECHECK_HOURS}))
    ORDER BY k.credits_checked_at NULLS FIRST, k.id`) as unknown as KeyRow[];
}

/** Check one key and store the result. Returns false if the check failed. */
export async function checkKeyCredits(key: KeyRow): Promise<boolean> {
  const credits = creditsFn(key.provider);
  if (!credits) return false;
  try {
    const info = await credits(key.api_key);
    await recordKeyCredits(key.id, info.credits, info.resetsAt);
    return true;
  } catch (err) {
    // Out of credits / invalid / disabled: remember it, like a failed search would. Other errors
    // (provider down, timeout) say nothing about the key, so its last known state is kept.
    if (err instanceof ProviderError && FAILOVER_CODES.has(err.code)) await recordKeyError(key.id, err.code);
    else console.error(`Credit check failed for key ${key.id} (${key.provider}):`, err);
    return false;
  }
}

/** Check every due key. Stops starting new checks once `deadline` (ms timestamp) has passed. */
export async function checkAllKeyCredits(deadline = Infinity): Promise<CreditCheckSummary> {
  const queue = await keysDueForCheck();
  const summary: CreditCheckSummary = { checked: 0, failed: 0, remaining: 0 };
  const worker = async () => {
    for (let key = queue.shift(); key; key = queue.shift()) {
      if (Date.now() > deadline) {
        summary.remaining++;
        continue;
      }
      if (await checkKeyCredits(key)) summary.checked++;
      else summary.failed++;
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return summary;
}
