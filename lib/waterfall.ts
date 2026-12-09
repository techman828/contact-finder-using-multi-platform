/**
 * The waterfall engine, built for serverless.
 *
 * All state lives in Postgres, so any function invocation can pick the work up:
 *
 *   POST /api/searches          createSearch() + after(advance)
 *   advance(searchId)           claims the next 'pending' step (row-locked), calls the provider, repeats.
 *                               If a provider answers via webhook the step becomes 'waiting' and advance stops.
 *   POST /api/callbacks/...     handleCallback() stores the result, then after(advance) continues the chain.
 *   GET  /api/searches/:id      reconcile() times out overdue 'waiting' steps / interrupted 'running' steps
 *                               and resumes searches that stalled, so nothing hangs forever.
 *
 * Email validation runs inside advance(): before the stop rule is checked, emails that no validator has
 * looked at yet are validated (searches.validating_at is the claim). Emails found invalid stay in the
 * results, marked, but don't count toward the stop rule.
 */
import { randomBytes } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import { db, jsonb } from './db';
import { ProviderError, phoneKey } from './http';
import { FAILOVER_CODES, getKey, keysForUse, recordKeyError, recordKeySuccess } from './keys';
import { providerById } from './providers';
import { type ProviderConfig, getGeneralSettings, getProviderConfigs, getValidatorConfigs, resolvePublicUrl } from './settings';
import type { CallbackContext, Contact, EmailValidation, MergedContact, Provider, ProviderResult, ProviderStep, StopRule } from './types';
import { activeValidators, isUsableEmail, validateEmails } from './validation';

type Q = Sql | TransactionSql;

/** A step 'running' longer than this was killed with its function (Vercel max duration is 300s). */
const STALE_RUNNING_SEC = 330;

// ------------------------------------------------------------------ merging

type StepLike = Pick<ProviderStep, 'provider' | 'emails' | 'phones' | 'person'>;

/** Merge provider results into one de-duplicated list, remembering which providers found each contact. */
export function mergeResults(steps: StepLike[]) {
  const emails = new Map<string, MergedContact>();
  const phones = new Map<string, MergedContact>();
  let fullName: string | null = null;
  let headline: string | null = null;

  for (const s of steps) {
    const source = providerById[s.provider]?.name || s.provider;
    fullName ||= s.person?.fullName || null;
    headline ||= s.person?.headline || null;
    const lists: [typeof s.emails, Map<string, MergedContact>, (v: string) => string][] = [
      [s.emails, emails, (v) => v.toLowerCase()],
      [s.phones, phones, phoneKey],
    ];
    for (const [list, map, keyOf] of lists) {
      for (const c of list || []) {
        const k = keyOf(c.value);
        const existing = map.get(k);
        if (existing) {
          if (!existing.sources.includes(source)) existing.sources.push(source);
          existing.verified ||= Boolean(c.verified);
          existing.type ||= c.type || null;
          if (!existing.validation && c.validation) existing.validation = c.validation;
        } else {
          map.set(k, {
            value: c.value,
            type: c.type || null,
            verified: Boolean(c.verified),
            sources: [source],
            ...(c.validation ? { validation: c.validation } : {}),
          });
        }
      }
    }
  }
  // Validated first, then provider-verified, risky, unchecked, and invalid last; otherwise waterfall order (Array.sort is stable).
  const sort = (arr: MergedContact[]) => arr.sort((a, b) => contactRank(a) - contactRank(b));
  return { fullName, headline, emails: sort([...emails.values()]), phones: sort([...phones.values()]) };
}

function contactRank(c: MergedContact) {
  const v = c.validation?.status;
  if (v === 'valid') return 0;
  if (v === 'risky') return 2;
  if (v === 'invalid') return 4;
  return c.verified ? 1 : 3;
}

/** Emails that count as found: everything except those a validator called invalid. */
export const usableEmails = (merged: { emails: MergedContact[] }) => merged.emails.filter(isUsableEmail);

function isSatisfied(stopWhen: StopRule, merged: ReturnType<typeof mergeResults>) {
  if (stopWhen === 'never') return false;
  const hasEmail = usableEmails(merged).length > 0;
  if (stopWhen === 'email') return hasEmail;
  return hasEmail && merged.phones.length > 0;
}

/** Recompute the search row's merged contacts/status from its steps. */
async function writeSearch(q: Q, searchId: number, final: boolean) {
  const steps = (await q`
    SELECT provider, status, emails, phones, person FROM provider_results
    WHERE search_id = ${searchId} ORDER BY position`) as unknown as (StepLike & { status: string })[];
  const merged = mergeResults(steps);
  const has = usableEmails(merged).length + merged.phones.length > 0;
  const anyError = steps.some((s) => s.status === 'error' || s.status === 'timeout');
  const status = !final ? 'running' : has ? 'done' : anyError ? 'error' : 'not_found';
  await q`
    UPDATE searches SET
      status = ${status},
      full_name = ${merged.fullName},
      headline = ${merged.headline},
      emails = ${jsonb(merged.emails)}::jsonb,
      phones = ${jsonb(merged.phones)}::jsonb,
      finished_at = CASE WHEN ${status}::text = 'running' THEN NULL ELSE COALESCE(finished_at, now()) END
    WHERE id = ${searchId}`;
}

const resultColumns = (r: ProviderResult) => ({
  status: r.found ? 'found' : 'not_found',
  message: r.message ?? null,
  emails: jsonb(r.emails ?? []),
  phones: jsonb(r.phones ?? []),
  person: jsonb(r.person ?? null),
  raw: jsonb(r.raw ?? null),
});

// ------------------------------------------------------------------ create

export class UserError extends Error {
  status = 400;
}

/**
 * Insert a search for a user plus one 'pending' step per provider the user has enabled with a key.
 * The search runs on that user's own API keys. Call advance() afterwards.
 */
export async function createSearch(userId: number, linkedinUrl: string, integrationKeyId?: number): Promise<number> {
  const [configs, general] = await Promise.all([getProviderConfigs(userId), getGeneralSettings(userId)]);
  const active = configs.filter((c) => c.enabled && c.activeKeys > 0);
  if (!active.length) throw new UserError('No provider is enabled with an API key. Add your API keys in Settings.');

  const sql = await db();
  return sql.begin(async (tx) => {
    const [s] = await tx`
      INSERT INTO searches (user_id, linkedin_url, status, stop_when, integration_key_id)
      VALUES (${userId}, ${linkedinUrl}, 'running', ${integrationKeyId === undefined ? general.stopWhen : 'email'}, ${integrationKeyId ?? null})
      RETURNING id`;
    for (const [i, c] of active.entries()) {
      await tx`INSERT INTO provider_results (search_id, provider, position, status) VALUES (${s.id}, ${c.id}, ${i}, 'pending')`;
    }
    return s.id as number;
  });
}

// ------------------------------------------------------------------ advance

interface Claim {
  stepId: number;
  userId: number;
  provider: string;
  linkedinUrl: string;
  need: { email: boolean; phone: boolean };
  token: string | null;
}

/**
 * Run pending steps in order until the search finishes or a step is waiting for a callback.
 * Safe to call concurrently / repeatedly: each step is claimed under a row lock on the search.
 */
export async function advance(searchId: number): Promise<void> {
  const sql = await db();
  const [owner] = await sql`SELECT user_id FROM searches WHERE id = ${searchId}`;
  if (!owner) return;
  const userId = owner.user_id as number;
  // A search without an owner (shouldn't happen) has no keys, so its steps are skipped.
  const [configs, validatorConfigs, general] = userId != null
    ? await Promise.all([getProviderConfigs(userId), getValidatorConfigs(userId), getGeneralSettings(userId)])
    : [[], [], { stopWhen: 'email' as StopRule, publicUrl: '' }];
  const publicUrl = resolvePublicUrl(general);
  const canValidate = activeValidators(validatorConfigs).length > 0;

  for (;;) {
    const claim: Claim | 'validate' | 'again' | null = await sql.begin(async (tx) => {
      const [s] = await tx`
        SELECT id, status, stop_when, linkedin_url,
          COALESCE(validating_at > now() - make_interval(secs => ${STALE_RUNNING_SEC}), false) AS validating
        FROM searches WHERE id = ${searchId} FOR UPDATE`;
      if (!s || s.validating) return null; // missing, or another call is validating its emails

      const steps = (await tx`
        SELECT id, provider, status, emails, phones, person FROM provider_results
        WHERE search_id = ${searchId} ORDER BY position`) as unknown as (StepLike & { id: number; status: string })[];
      if (steps.some((r) => r.status === 'running' || r.status === 'waiting')) return null; // someone else is on it

      // Validate new emails before deciding anything. This also runs for a finished search that got a late result.
      if (canValidate && steps.some((r) => (r.emails || []).some((c) => !c.validation))) {
        await tx`UPDATE searches SET validating_at = now() WHERE id = ${searchId}`;
        return 'validate';
      }
      if (s.status !== 'running') return null;

      const merged = mergeResults(steps);
      const next = steps.find((r) => r.status === 'pending');

      if (!next || isSatisfied(s.stop_when, merged)) {
        await tx`
          UPDATE provider_results SET status = 'skipped', message = 'Not needed — contacts already found'
          WHERE search_id = ${searchId} AND status = 'pending'`;
        await writeSearch(tx, searchId, true);
        return null;
      }

      const cfg = configs.find((c) => c.id === next.provider);
      const provider = providerById[next.provider];
      if (!cfg || !provider || !cfg.enabled || !cfg.activeKeys) {
        await tx`UPDATE provider_results SET status = 'skipped', message = 'Disabled or no enabled API key' WHERE id = ${next.id}`;
        return 'again';
      }

      const token = provider.parseCallback && publicUrl ? randomBytes(18).toString('hex') : null;
      await tx`
        UPDATE provider_results SET status = 'running', started_at = now(), callback_token = ${token}
        WHERE id = ${next.id}`;
      return {
        stepId: next.id,
        userId,
        provider: next.provider,
        linkedinUrl: s.linkedin_url,
        need: { email: usableEmails(merged).length === 0, phone: merged.phones.length === 0 },
        token,
      };
    });

    if (claim === null) return;
    if (claim === 'again') continue;
    if (claim === 'validate') {
      await validateSearchEmails(sql, searchId, userId, validatorConfigs);
      continue;
    }

    const waiting = await runStep(sql, claim, configs.find((c) => c.id === claim.provider)!, publicUrl);
    if (waiting) return; // the callback will resume the chain
    await writeSearch(sql, searchId, false); // let the UI show contacts as each provider answers
  }
}

/**
 * Validate every email of the search that has no verdict yet (claimed with searches.validating_at), store
 * the verdicts on the steps' emails and refresh the search row. An email found by several providers is checked once.
 */
async function validateSearchEmails(sql: Sql, searchId: number, userId: number, validatorConfigs: ProviderConfig[]) {
  try {
    const rows = (await sql`SELECT emails FROM provider_results WHERE search_id = ${searchId}`) as unknown as { emails: Contact[] }[];
    const known = new Map<string, EmailValidation>();
    const todo: string[] = [];
    for (const c of rows.flatMap((r) => r.emails || [])) {
      if (c.validation) known.set(c.value.toLowerCase(), c.validation);
    }
    for (const c of rows.flatMap((r) => r.emails || [])) {
      if (!c.validation && !known.has(c.value.toLowerCase())) todo.push(c.value);
    }

    const outcomes = await validateEmails(userId, todo, validatorConfigs);
    for (const [k, o] of outcomes) known.set(k, o.validation);
    // Every email gets a verdict, so advance() never claims the same work again (e.g. keys were deleted meanwhile).
    for (const e of todo) {
      if (!known.has(e.toLowerCase())) {
        known.set(e.toLowerCase(), { status: 'unknown', by: null, detail: 'No validator could check this email', score: null, checkedAt: new Date().toISOString() });
      }
    }

    await sql.begin(async (tx) => {
      await tx`SELECT id FROM searches WHERE id = ${searchId} FOR UPDATE`; // same lock order as advance(): search, then steps
      const steps = (await tx`
        SELECT id, emails FROM provider_results WHERE search_id = ${searchId} FOR UPDATE`) as unknown as { id: number; emails: Contact[] }[];
      for (const step of steps) {
        let changed = false;
        const emails = (step.emails || []).map((c) => {
          const v = c.validation ? null : known.get(c.value.toLowerCase());
          if (!v) return c;
          changed = true;
          return { ...c, validation: v };
        });
        if (changed) await tx`UPDATE provider_results SET emails = ${jsonb(emails)}::jsonb WHERE id = ${step.id}`;
      }
      if (outcomes.size) {
        const raw = Object.fromEntries([...outcomes].map(([k, o]) => [k, o.raw]));
        await tx`UPDATE searches SET validation_raw = COALESCE(validation_raw, '{}'::jsonb) || ${jsonb(raw)}::jsonb WHERE id = ${searchId}`;
      }
    });
  } finally {
    await sql`UPDATE searches SET validating_at = NULL WHERE id = ${searchId}`;
  }
  const [s] = await sql`SELECT status FROM searches WHERE id = ${searchId}`;
  if (s) await writeSearch(sql, searchId, s.status !== 'running');
}

const errorMessage = (err: any) => `${err?.code ? `[${err.code}] ` : ''}${err?.message ?? err}`;

/**
 * Execute one claimed step, trying the provider's API keys in order. A key-specific failure
 * (out of credits, invalid, disabled, rate limited) fails over to the next key.
 * Returns true if the step is now waiting for a callback.
 */
async function runStep(sql: Sql, claim: Claim, cfg: { options: Record<string, any> }, publicUrl: string | null): Promise<boolean> {
  const provider = providerById[claim.provider];
  const started = Date.now();
  const callbackUrl = claim.token && publicUrl ? `${publicUrl}/api/callbacks/${provider.id}/${claim.token}` : null;
  const keys = await keysForUse(claim.userId, provider.id);
  const notes: string[] = []; // failover trail, e.g. "Key 1: NO_CREDITS"
  const withNotes = (msg: string | null | undefined) => [notes.length ? `${notes.join(', ')} → switched key` : null, msg].filter(Boolean).join(' · ') || null;

  const fail = async (message: string, status: 'error' | 'timeout', key: { id: number; label: string } | null, raw: unknown) => {
    await sql`
      UPDATE provider_results SET
        status = ${status}, message = ${message}, raw = ${jsonb(raw)}::jsonb, duration_ms = ${Date.now() - started},
        api_key_id = ${key?.id ?? null}, api_key_label = ${key?.label ?? null}
      WHERE id = ${claim.stepId} AND status = 'running'`;
  };

  if (!keys.length) {
    await fail('No enabled API key', 'error', null, null);
    return false;
  }

  for (const [i, key] of keys.entries()) {
    try {
      const r = await provider.lookup({
        linkedinUrl: claim.linkedinUrl,
        apiKey: key.api_key,
        options: cfg.options,
        need: claim.need,
        callbackUrl,
      });
      await recordKeySuccess(key.id, r.creditsLeft);

      if ('waiting' in r) {
        if (!callbackUrl) throw new Error(`${provider.name} wants a callback but none was offered`);
        const timeoutSec = provider.callbackTimeoutSec?.(cfg.options) ?? 120;
        const updated = await sql`
          UPDATE provider_results SET
            status = 'waiting', message = ${withNotes(r.message)}, raw = ${jsonb(r.raw)}::jsonb,
            credits_left = ${r.creditsLeft ?? null}, api_key_id = ${key.id}, api_key_label = ${key.label},
            deadline_at = now() + make_interval(secs => ${timeoutSec})
          WHERE id = ${claim.stepId} AND status = 'running' RETURNING id`;
        if (!updated.length) {
          // The callback beat us to it and already stored the result; just attach the key used.
          await sql`UPDATE provider_results SET api_key_id = ${key.id}, api_key_label = ${key.label} WHERE id = ${claim.stepId}`;
        }
        return updated.length > 0;
      }

      const c = resultColumns(r);
      await sql`
        UPDATE provider_results SET
          status = ${c.status}, message = ${withNotes(c.message)}, emails = ${c.emails}::jsonb, phones = ${c.phones}::jsonb,
          person = ${c.person}::jsonb, raw = ${c.raw}::jsonb, credits_left = ${r.creditsLeft ?? null},
          duration_ms = ${Date.now() - started}, api_key_id = ${key.id}, api_key_label = ${key.label}
        WHERE id = ${claim.stepId} AND status = 'running'`;
      return false;
    } catch (err: any) {
      const keyProblem = err instanceof ProviderError && FAILOVER_CODES.has(err.code);
      if (keyProblem) await recordKeyError(key.id, err.code);
      if (keyProblem && i < keys.length - 1) {
        notes.push(`${key.label}: ${err.code}`);
        continue;
      }
      const prefix = keyProblem && keys.length > 1 ? `All ${keys.length} keys failed (${[...notes, `${key.label}: ${err.code}`].join(', ')}) — ` : '';
      await fail(prefix ? prefix + err.message : withNotes(errorMessage(err))!, err?.code === 'TIMEOUT' ? 'timeout' : 'error', key, err?.extra?.body ?? null);
      return false;
    }
  }
  return false;
}

// ------------------------------------------------------------------ callbacks

interface CallbackStep {
  id: number;
  search_id: number;
  status: string;
  started_at: Date | null;
  api_key_id: number | null;
  raw: unknown;
}

/**
 * Store a provider's webhook payload (per-step URL /api/callbacks/<provider>/<token>). Returns:
 *   { ok: false }                     unknown token (respond 404)
 *   { ok: true, resume: searchId }    the chain was waiting on this, or a late result arrived — call advance(searchId)
 *                                     (it continues the chain and/or validates the new emails)
 *   { ok: true }                      still waiting for a later stage, or already handled
 */
export async function handleCallback(providerId: string, token: string, body: unknown): Promise<{ ok: boolean; resume?: number }> {
  const provider = providerById[providerId];
  if (!provider?.parseCallback || !/^[0-9a-f]{36}$/.test(token)) return { ok: false };

  const sql = await db();
  const [step] = (await sql`
    SELECT id, search_id, status, started_at, api_key_id, raw FROM provider_results
    WHERE callback_token = ${token} AND provider = ${providerId}`) as unknown as CallbackStep[];
  if (!step) return { ok: false };
  return applyCallback(sql, provider, step, body);
}

async function callbackContext(sql: Sql, provider: Provider, step: CallbackStep): Promise<CallbackContext> {
  const [s] = await sql`SELECT user_id, linkedin_url, emails, phones FROM searches WHERE id = ${step.search_id}`;
  const key = step.api_key_id ? await getKey(step.api_key_id) : null;
  const cfg = s?.user_id != null ? (await getProviderConfigs(s.user_id)).find((c) => c.id === provider.id) : undefined;
  return {
    linkedinUrl: s?.linkedin_url ?? '',
    apiKey: key?.api_key ?? '',
    options: cfg?.options ?? {},
    need: { email: !(s?.emails ?? []).some(isUsableEmail), phone: !s?.phones?.length },
    previous: step.raw,
    final: step.status !== 'waiting',
  };
}

async function applyCallback(sql: Sql, provider: Provider, step: CallbackStep, body: unknown): Promise<{ ok: boolean; resume?: number }> {
  if (!['running', 'waiting', 'timeout'].includes(step.status)) return { ok: true };

  const durationMs = step.started_at ? Date.now() - new Date(step.started_at).getTime() : null;
  let updated;
  try {
    const ctx = await callbackContext(sql, provider, step);
    const r = await provider.parseCallback!(body, ctx);
    if (step.api_key_id) await recordKeySuccess(step.api_key_id, r.creditsLeft);

    if ('waiting' in r) {
      // Another stage is in flight: keep waiting for it, with a fresh deadline.
      if (ctx.final) throw new Error(`${provider.name} asked to keep waiting after the wait time was over`);
      const timeoutSec = provider.callbackTimeoutSec?.(ctx.options) ?? 120;
      await sql`
        UPDATE provider_results SET
          message = ${r.message ?? null}, raw = ${jsonb(r.raw)}::jsonb,
          credits_left = COALESCE(${r.creditsLeft ?? null}::int, credits_left),
          deadline_at = now() + make_interval(secs => ${timeoutSec})
        WHERE id = ${step.id} AND status = 'waiting'`;
      return { ok: true };
    }

    const c = resultColumns(r);
    const message = step.status === 'timeout' ? 'Result arrived after the wait time — saved anyway' : c.message;
    updated = await sql`
      UPDATE provider_results SET
        status = ${c.status}, message = ${message}, emails = ${c.emails}::jsonb, phones = ${c.phones}::jsonb,
        person = ${c.person}::jsonb, raw = ${c.raw}::jsonb, duration_ms = ${durationMs}
      WHERE id = ${step.id} AND status = ${step.status} RETURNING id`;
  } catch (err: any) {
    if (step.api_key_id && err instanceof ProviderError && FAILOVER_CODES.has(err.code)) {
      await recordKeyError(step.api_key_id, err.code);
    }
    updated = await sql`
      UPDATE provider_results SET
        status = ${err?.code === 'TIMEOUT' ? 'timeout' : 'error'}, message = ${errorMessage(err)},
        raw = ${jsonb(body)}::jsonb, duration_ms = ${durationMs}
      WHERE id = ${step.id} AND status = ${step.status} RETURNING id`;
  }
  if (!updated.length) return { ok: true }; // raced with a timeout/another delivery

  if (step.status === 'waiting') return { ok: true, resume: step.search_id };
  if (step.status === 'timeout') {
    // Late result: fold it into the (possibly finished) search, then let advance() validate its emails.
    const [s] = await sql`SELECT status FROM searches WHERE id = ${step.search_id}`;
    if (s) await writeSearch(sql, step.search_id, s.status !== 'running');
    return { ok: true, resume: step.search_id };
  }
  // 'running': advance() is still in flight for this step and will continue on its own.
  return { ok: true };
}

// ------------------------------------------------------------------ reconcile

/**
 * Time out overdue callbacks and interrupted steps. Returns ids of running searches that have
 * nothing in flight and should be resumed with advance().
 * Scope: one search, all of one user's running searches, or (neither given) every running search.
 */
export async function reconcile(searchId?: number, userId?: number): Promise<number[]> {
  const sql = await db();
  const ids: number[] = searchId != null
    ? [searchId]
    : userId != null
      ? (await sql`SELECT id FROM searches WHERE status = 'running' AND user_id = ${userId}`).map((r) => r.id as number)
      : (await sql`SELECT id FROM searches WHERE status = 'running'`).map((r) => r.id as number);
  if (!ids.length) return [];

  await sql`
    UPDATE provider_results SET status = 'timeout',
      message = 'No callback within the wait time — a late result will still be saved'
    WHERE status = 'waiting' AND deadline_at < now() AND search_id = ANY(${ids}::int[])`;
  await sql`
    UPDATE provider_results SET status = 'error', message = 'Interrupted (function was stopped) — search again'
    WHERE status = 'running' AND started_at < now() - make_interval(secs => ${STALE_RUNNING_SEC})
      AND search_id = ANY(${ids}::int[])`;

  const stalled = await sql`
    SELECT s.id FROM searches s
    WHERE s.status = 'running' AND s.id = ANY(${ids}::int[])
      AND (s.validating_at IS NULL OR s.validating_at < now() - make_interval(secs => ${STALE_RUNNING_SEC}))
      AND NOT EXISTS (
        SELECT 1 FROM provider_results p WHERE p.search_id = s.id AND p.status IN ('running', 'waiting'))`;
  return stalled.map((r) => r.id as number);
}
