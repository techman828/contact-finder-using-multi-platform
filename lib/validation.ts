/**
 * Email validation: every email a provider finds is checked by the user's validators before the
 * waterfall decides whether to stop (see advance() in waterfall.ts).
 *
 * Validators are tried in the user's order, each with its keys in order (same failover as providers):
 *   - a key-specific error (out of credits, invalid, disabled, rate limited) -> next key of the same validator
 *   - any other error, or an "unknown" verdict                               -> next validator
 * The first valid / risky / invalid verdict wins. If nobody can answer, the email is marked "unknown" so it
 * isn't retried forever; unknown emails still count as found (only "invalid" ones don't).
 * A validator that can check a list in one call (BounceZero's batch endpoint) gets all the emails at once.
 *
 * Also used by the integration API's /api/v1/email-validations, which checks addresses a client built itself.
 */
import { ProviderError } from './http';
import { FAILOVER_CODES, keysForUse, recordKeyError, recordKeySuccess } from './keys';
import type { KeyRow } from './keys';
import type { ProviderConfig } from './settings';
import type { EmailValidation, Validator, ValidatorResult } from './types';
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

/** Whether one of the user's validators can check a list of emails in one call (bulk validation). */
export const canValidateInBulk = (configs: ProviderConfig[]) => activeValidators(configs).some((c) => !!validatorById[c.id].validateBatch);

/**
 * Validate emails with the user's validators. Returns one outcome per email, keyed by the lower-cased address.
 * Returns an empty map when the user has no usable validator.
 *
 * Validators are tried in order; each one gets the emails no earlier validator gave a definite verdict for.
 * A validator that can check a list (validateBatch) gets them in one call per `batchLimit` emails, with
 * the same key failover; emails its answer leaves out are then checked one at a time like with any other.
 */
export async function validateEmails(userId: number, emails: string[], configs: ProviderConfig[]): Promise<Map<string, ValidationOutcome>> {
  const active = activeValidators(configs);
  const result = new Map<string, ValidationOutcome>();
  const unique = [...new Map(emails.map((e) => [e.toLowerCase(), e])).values()];
  if (!active.length || !unique.length) return result;

  const keys = await Promise.all(active.map((c) => keysForUse(userId, c.id)));
  const failedKeys = new Set<number>(); // keys that failed during this run: don't try them again for the other emails
  const checkedAt = new Date().toISOString();
  const trails = new Map<string, string[]>();
  const unknowns = new Map<string, ValidationOutcome>(); // the first "unknown" verdict of each email
  const trail = (email: string, line: string) => trails.set(email, [...(trails.get(email) ?? []), line]);

  /** Records a verdict; true when it is definite (valid / risky / invalid). */
  const settle = (email: string, v: Validator, label: string, r: ValidatorResult, batch: boolean): boolean => {
    const t = trails.get(email);
    const outcome: ValidationOutcome = {
      validation: { status: r.status, by: v.id, detail: r.detail ?? null, score: r.score ?? null, checkedAt },
      raw: { validator: v.id, key: label, ...(batch ? { batch: true } : {}), response: r.raw ?? null, ...(t?.length ? { trail: t } : {}) },
    };
    if (r.status !== 'unknown') {
      result.set(email.toLowerCase(), outcome);
      return true;
    }
    if (!unknowns.has(email)) unknowns.set(email, outcome);
    trail(email, `${v.name}: unknown${r.detail ? ` (${r.detail})` : ''}`);
    return false;
  };

  /** Records a failed call for these emails; true when the next key of the same validator should be tried. */
  const failed = async (list: string[], v: Validator, key: KeyRow, err: any): Promise<boolean> => {
    if (err instanceof ProviderError && FAILOVER_CODES.has(err.code)) {
      failedKeys.add(key.id);
      await recordKeyError(key.id, err.code);
      list.forEach((e) => trail(e, `${v.name} ${key.label}: ${err.code}`));
      return true;
    }
    list.forEach((e) => trail(e, `${v.name}: ${err?.code ? `[${err.code}] ` : ''}${err?.message ?? err}`));
    return false;
  };

  /** One validator, one email: its keys in order until one answers. */
  const checkOne = async (i: number, email: string) => {
    const cfg = active[i];
    const v = validatorById[cfg.id];
    for (const key of keys[i]) {
      if (failedKeys.has(key.id)) continue;
      try {
        const r = await v.validate(email, key.api_key, cfg.options);
        await recordKeySuccess(key.id, r.creditsLeft);
        settle(email, v, key.label, r, false);
        return; // an "unknown" verdict: the next validator may give a definite answer
      } catch (err: any) {
        if (!(await failed([email], v, key, err))) return;
      }
    }
  };

  /** One validator, a list of emails in one call per key until one answers. Returns the emails it answered for. */
  const checkBatch = async (i: number, list: string[]): Promise<Set<string>> => {
    const cfg = active[i];
    const v = validatorById[cfg.id];
    const answered = new Set<string>();
    for (const key of keys[i]) {
      if (failedKeys.has(key.id)) continue;
      try {
        const answers = await v.validateBatch!(list, key.api_key, cfg.options);
        await recordKeySuccess(key.id, null);
        for (const email of list) {
          const r = answers.get(email.toLowerCase());
          if (!r) continue;
          settle(email, v, key.label, r, true);
          answered.add(email);
        }
        return answered;
      } catch (err: any) {
        if (!(await failed(list, v, key, err))) return answered;
      }
    }
    return answered;
  };

  let remaining = unique;
  for (const [i, cfg] of active.entries()) {
    if (!remaining.length) break;
    const v = validatorById[cfg.id];
    let single = remaining;
    if (v.validateBatch && remaining.length > 1) {
      const size = Math.max(1, v.batchLimit ?? remaining.length);
      const answered = new Set<string>();
      for (let at = 0; at < remaining.length; at += size) {
        for (const email of await checkBatch(i, remaining.slice(at, at + size))) answered.add(email);
      }
      single = remaining.filter((e) => !answered.has(e));
    }
    await mapPool(single, CONCURRENCY, (email) => checkOne(i, email));
    remaining = remaining.filter((e) => !result.has(e.toLowerCase()));
  }

  for (const email of remaining) {
    const t = trails.get(email) ?? [];
    const unknown = unknowns.get(email);
    result.set(
      email.toLowerCase(),
      unknown
        ? { ...unknown, raw: { ...(unknown.raw as object), trail: t } }
        : {
            validation: { status: 'unknown', by: null, detail: t.join('; ') || 'No validator could check this email', score: null, checkedAt },
            raw: { trail: t },
          }
    );
  }
  return result;
}
