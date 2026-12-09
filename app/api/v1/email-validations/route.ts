/**
 * Email validation for integration keys: checks addresses the client already has (for example ones it
 * built from a person's name and company domain) with the key owner's validators (Settings → Email
 * validation), in their order and with the same key failover as searches. Nothing is stored.
 *
 *   GET  /api/v1/email-validations            → { validators: [{ id, name, bulk }], bulk, maxBatch }
 *   POST /api/v1/email-validations { emails } → { bulk, results: [{ email, validation }] }   (also { email })
 *
 * Bulk validation is available when one of the validators can check a list in one call (BounceZero):
 * up to MAX_BULK addresses per request. Otherwise addresses are checked one at a time: one per request.
 */
import { NextResponse } from 'next/server';
import { requireIntegrationKey } from '@/lib/integration-keys';
import { handle } from '@/lib/route';
import { getValidatorConfigs } from '@/lib/settings';
import { activeValidators, canValidateInBulk, validateEmails } from '@/lib/validation';
import type { EmailValidation } from '@/lib/types';
import { validatorById } from '@/lib/validators';

export const maxDuration = 300;

/** Addresses per request when bulk validation is available (kept small enough to finish within maxDuration
 *  even when the bulk validator fails and the others check them one by one). */
const MAX_BULK = 20;
const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/i;
const NO_HEADERS = { 'Cache-Control': 'no-store' };

function capabilities(configs: Awaited<ReturnType<typeof getValidatorConfigs>>) {
  const bulk = canValidateInBulk(configs);
  return {
    validators: activeValidators(configs).map((c) => ({ id: c.id, name: validatorById[c.id].name, bulk: !!validatorById[c.id].validateBatch })),
    bulk,
    maxBatch: bulk ? MAX_BULK : 1,
  };
}

export const GET = handle(async (req: Request) => {
  const { userId } = await requireIntegrationKey(req);
  return NextResponse.json(capabilities(await getValidatorConfigs(userId)), { headers: NO_HEADERS });
});

export const POST = handle(async (req: Request) => {
  const { userId } = await requireIntegrationKey(req);
  const body = await req.json().catch(() => null);
  const input: unknown = Array.isArray(body?.emails) ? body.emails : typeof body?.email === 'string' ? [body.email] : null;
  if (!Array.isArray(input) || !input.length || input.some((e) => typeof e !== 'string')) {
    return NextResponse.json({ error: 'Send { "emails": ["name@company.com", …] } or { "email": "name@company.com" }.' }, { status: 400 });
  }
  const emails = (input as string[]).map((e) => e.trim());

  const configs = await getValidatorConfigs(userId);
  const caps = capabilities(configs);
  if (!caps.validators.length) {
    return NextResponse.json({ error: 'No email validator is turned on with an API key. Set one up in Settings → Email validation.' }, { status: 400 });
  }
  if (emails.length > caps.maxBatch) {
    return NextResponse.json({
      error: caps.bulk
        ? `At most ${caps.maxBatch} emails can be validated in one request.`
        : 'Bulk validation needs a validator that checks lists (BounceZero). Send one email per request.',
      maxBatch: caps.maxBatch,
    }, { status: 400 });
  }

  // Malformed addresses get a verdict without spending credits.
  const checkedAt = new Date().toISOString();
  const wellFormed = emails.filter((e) => e.length <= 254 && EMAIL.test(e));
  const outcomes = await validateEmails(userId, wellFormed, configs);
  const results = emails.map((email) => {
    const validation: EmailValidation = outcomes.get(email.toLowerCase())?.validation
      ?? { status: 'invalid', by: null, detail: 'invalid_syntax', score: null, checkedAt };
    return { email, validation };
  });
  return NextResponse.json({ bulk: caps.bulk, results }, { headers: NO_HEADERS });
});
