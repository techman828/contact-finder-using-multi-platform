/**
 * Email validation: every email a provider finds is checked by the user's validators before the
 * waterfall decides whether to stop (see advance() in waterfall.ts).
 *
 * Validators are tried in the user's order, each with its keys in order (same failover as providers):
 *   - a key-specific error (out of credits, invalid, disabled, rate limited) -> next key of the same validator
 *   - any other error, or an "unknown" verdict                               -> next validator
 * The first valid / risky / invalid verdict wins. If nobody can answer, the email is marked "unknown" so it
 * isn't retried forever; unknown emails still count as found (only "invalid" ones don't).
 */
import { ProviderError } from './http';
import { FAILOVER_CODES, keysForUse, recordKeyError, recordKeySuccess } from './keys';
import type { ProviderConfig } from './settings';
import type { EmailValidation } from './types';
import { validatorById } from './validators';

/** At most this many emails are validated at the same time (free plans allow few concurrent requests). */
const CONCURRENCY = 3;

/** An email counts toward the stop rule unless a validator said it is invalid. */
export const isUsableEmail = (c: { validation?: EmailValidation | null }) => c.validation?.status !== 'invalid';

/** Validators the user can actually call: enabled, with at least one enabled key. */
export const activeValidators = (configs: ProviderConfig[]) =>
  configs.filter((c) => c.enabled && c.activeKeys > 0 && validatorById[c.id]);

export interface ValidationOutcome {
  validation: EmailValidation;
  /** Raw API answer (or the error trail), kept for the "raw" view. */
  raw: unknown;
}

async function mapPool<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

/**
 * Validate emails with the user's validators. Returns one outcome per email, keyed by the lower-cased address.
 * Returns an empty map when the user has no usable validator.
 */
export async function validateEmails(userId: number, emails: string[], configs: ProviderConfig[]): Promise<Map<string, ValidationOutcome>> {
  const active = activeValidators(configs);
  const result = new Map<string, ValidationOutcome>();
  const unique = [...new Map(emails.map((e) => [e.toLowerCase(), e])).values()];
  if (!active.length || !unique.length) return result;

  const keys = await Promise.all(active.map((c) => keysForUse(userId, c.id)));
  const failedKeys = new Set<number>(); // keys that failed during this run: don't try them again for the other emails

  const validateOne = async (email: string): Promise<ValidationOutcome> => {
    const checkedAt = new Date().toISOString();
    const trail: string[] = [];
    let unknown: ValidationOutcome | null = null;

    for (const [i, cfg] of active.entries()) {
      const v = validatorById[cfg.id];
      for (const key of keys[i]) {
        if (failedKeys.has(key.id)) continue;
        try {
          const r = await v.validate(email, key.api_key, cfg.options);
          await recordKeySuccess(key.id, r.creditsLeft);
          const outcome: ValidationOutcome = {
            validation: { status: r.status, by: v.id, detail: r.detail ?? null, score: r.score ?? null, checkedAt },
            raw: { validator: v.id, key: key.label, response: r.raw ?? null, ...(trail.length ? { trail } : {}) },
          };
          if (r.status !== 'unknown') return outcome;
          unknown ??= outcome;
          trail.push(`${v.name}: unknown${r.detail ? ` (${r.detail})` : ''}`);
          break; // the next validator may give a definite answer
        } catch (err: any) {
          if (err instanceof ProviderError && FAILOVER_CODES.has(err.code)) {
            failedKeys.add(key.id);
            await recordKeyError(key.id, err.code);
            trail.push(`${v.name} ${key.label}: ${err.code}`);
            continue;
          }
          trail.push(`${v.name}: ${err?.code ? `[${err.code}] ` : ''}${err?.message ?? err}`);
          break;
        }
      }
    }

    if (unknown) return { ...unknown, raw: { ...(unknown.raw as object), trail } };
    return {
      validation: { status: 'unknown', by: null, detail: trail.join('; ') || 'No validator could check this email', score: null, checkedAt },
      raw: { trail },
    };
  };

  const outcomes = await mapPool(unique, CONCURRENCY, validateOne);
  unique.forEach((e, i) => result.set(e.toLowerCase(), outcomes[i]));
  return result;
}
