/**
 * BounceZero — https://docs.bouncezero.io/
 *
 *  POST https://api.bouncezero.io/api/v1/verify  { email }   header: X-API-Key (live keys bz_live_…, sandbox keys bz_test_…)
 *  -> { email, score: 0-100, classification: valid|invalid, is_deliverable, risk_level: low|medium|high,
 *       checks: { ... }, metadata: { internal_classification, refunded, catch_all_unresolved } }
 *     classification is binary; metadata.internal_classification has the detail:
 *       verified, likely_valid -> valid · catch_all -> valid (unresolved) · invalid, disposable, spamtrap, risky -> invalid
 *       unknown, error -> invalid with metadata.refunded = true (credit refunded, retry later)
 *  Cost: 1 credit per verification, refunded when the address could not be verified.
 *  POST https://api.bouncezero.io/api/v1/verify/batch  { emails: [...] }  (synchronous, up to 100 addresses)
 *  -> { results: [ <one verify answer per address> ], summary: { ... } }   1 credit per address, same refunds
 *  GET https://api.bouncezero.io/api/v1/user/balance -> { credits_remaining, free_credits, paid_credits }
 *    Documented as X-API-Key, but in practice every /user/* endpoint answers 401 {"detail":"Not authenticated"}
 *    to an API key (it wants a dashboard session). So the key check uses POST /analyze/list instead: free,
 *    accepts X-API-Key, 401 {"detail":"Invalid API key"} for a wrong key. The balance is still asked for, and
 *    shown when BounceZero returns it.
 *  Errors: 400/422 bad input, 401 invalid key, 402 not enough credits, 403 key disabled / expired / IP-restricted, 429 rate limit.
 */
import { ProviderError, httpJson } from '../http';
import type { ValidationStatus, Validator } from '../types';

const BASE = 'https://api.bouncezero.io/api/v1';

const INTERNAL: Record<string, ValidationStatus> = {
  verified: 'valid',
  likely_valid: 'valid',
  catch_all: 'risky',
  risky: 'risky', // BounceZero's binary verdict says invalid; we keep "may work" addresses apart from sure bounces
  invalid: 'invalid',
  disposable: 'invalid',
  spamtrap: 'invalid',
  unknown: 'unknown',
  error: 'unknown',
};

function apiError(status: number, body: any) {
  const msg = body?.error || body?.detail || body?.message || body?._text || `HTTP ${status}`;
  const map: Record<number, [string, string]> = {
    401: ['INVALID_API_KEY', 'Invalid API key — check it in Settings'],
    402: ['NO_CREDITS', 'Not enough BounceZero credits'],
    403: ['ACCOUNT_DISABLED', `BounceZero refused this key: ${msg}`],
    429: ['RATE_LIMITED', 'BounceZero rate limit exceeded'],
    400: ['INVALID_REQUEST', `BounceZero rejected the request: ${msg}`],
    422: ['INVALID_REQUEST', `BounceZero rejected the request: ${msg}`],
  };
  const [code, message] = map[status] || ['PROVIDER_ERROR', `BounceZero error ${status}: ${msg}`];
  return new ProviderError(code, message, { status, body });
}

/** One verify answer (single or batch) as a normalised verdict. */
function verdict(b: any) {
  const internal = String(b?.metadata?.internal_classification || '');
  const status: ValidationStatus =
    INTERNAL[internal] ?? (b?.metadata?.refunded ? 'unknown' : b?.classification === 'valid' ? 'valid' : 'invalid');
  return {
    status,
    detail: internal || b?.risk_level || null,
    score: typeof b?.score === 'number' ? b.score : null,
    raw: b,
  };
}

const bouncezero: Validator = {
  id: 'bouncezero',
  name: 'BounceZero',
  website: 'https://bouncezero.io',
  docs: 'https://docs.bouncezero.io/',
  keyHelp: 'BounceZero dashboard → API key (starts with bz_live_)',
  options: [],

  async validate(email, apiKey) {
    const res = await httpJson(`${BASE}/verify`, {
      method: 'POST',
      headers: { 'X-API-Key': apiKey },
      body: { email },
      timeoutMs: 45_000,
      retries: 0,
    });
    if (res.status !== 200) throw apiError(res.status, res.body);
    return verdict(res.body || {});
  },

  batchLimit: 100,

  async validateBatch(emails, apiKey) {
    const res = await httpJson(`${BASE}/verify/batch`, {
      method: 'POST',
      headers: { 'X-API-Key': apiKey },
      body: { emails },
      // The call returns once every address is checked.
      timeoutMs: 120_000,
      retries: 0,
    });
    if (res.status !== 200) throw apiError(res.status, res.body);
    const results = Array.isArray(res.body?.results) ? res.body.results : [];
    const out = new Map<string, ReturnType<typeof verdict>>();
    for (const item of results) {
      const email = typeof item?.email === 'string' ? item.email.trim().toLowerCase() : '';
      if (email) out.set(email, verdict(item));
    }
    return out;
  },

  async credits(apiKey) {
    // Free call that accepts the API key: proves the key works (or throws INVALID_API_KEY etc.).
    const check = await httpJson(`${BASE}/analyze/list`, {
      method: 'POST',
      headers: { 'X-API-Key': apiKey },
      body: { emails: ['check@example.com'] },
      retries: 0,
    });
    if (check.status !== 200) throw apiError(check.status, check.body);

    // Best effort: the balance endpoint currently rejects API keys, so a failure here says nothing about the key.
    const res = await httpJson(`${BASE}/user/balance`, { headers: { 'X-API-Key': apiKey }, retries: 0 }).catch(() => null);
    const b = res?.status === 200 ? res.body || {} : {};
    // Credits are bought in packs and don't reset, so there is no reset date.
    return { credits: typeof b.credits_remaining === 'number' ? b.credits_remaining : null, plan: null, resetsAt: null };
  },
};

export default bouncezero;
