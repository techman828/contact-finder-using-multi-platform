/**
 * emailvalidation.io — https://emailvalidation.io/docs/
 *
 *  GET https://api.emailvalidation.io/v1/info?email=<email>[&catch_all=1][&timeout=<3-60>]   header: apikey
 *  -> { email, state: deliverable|undeliverable|unknown, reason, status, sub_status, recommended_action, score, ... }
 *     status: valid | invalid | catch_all | risky | do_not_mail | unknown (spamtrap, abuse reserved)
 *  Cost: 1 request for a definitive result (deliverable / undeliverable). "unknown" results are free
 *  within a fair-use allowance; 4xx errors are free.
 *  GET https://api.emailvalidation.io/v1/status -> { quotas: { month: { remaining }, credits?: { remaining } }, plan: { name } }  (free)
 *  Errors: 401 missing/invalid key, 403 plan_upgrade_required (catch_all=1 on a plan without it) or key/IP restrictions,
 *          422 validation error, 429 quota_exceeded | rate_limit_exceeded | concurrency_limit_exceeded.
 */
import { ProviderError, httpJson } from '../http';
import type { ValidationStatus, Validator } from '../types';

const BASE = 'https://api.emailvalidation.io/v1';

const STATUS: Record<string, ValidationStatus> = {
  valid: 'valid',
  catch_all: 'risky',
  risky: 'risky',
  invalid: 'invalid',
  do_not_mail: 'invalid',
  spamtrap: 'invalid',
  abuse: 'invalid',
  unknown: 'unknown',
};

function apiError(status: number, body: any) {
  const code = String(body?.error?.code || '');
  const msg = body?.message || body?.error?.message || body?._text || `HTTP ${status}`;
  let c: string;
  let m: string;
  if (status === 401) [c, m] = ['INVALID_API_KEY', 'Invalid API key — check it in Settings'];
  else if (status === 429 && /quota/.test(code)) [c, m] = ['NO_CREDITS', 'emailvalidation.io quota used up for this key'];
  else if (status === 429) [c, m] = ['RATE_LIMITED', 'emailvalidation.io rate limit exceeded'];
  else if (code === 'plan_upgrade_required') [c, m] = ['INVALID_REQUEST', 'Catch-all detection is not in your emailvalidation.io plan — turn it off in Settings'];
  else if (status === 403) [c, m] = ['ACCOUNT_DISABLED', `emailvalidation.io refused this key: ${msg}`];
  else if (status === 422) [c, m] = ['INVALID_REQUEST', `emailvalidation.io rejected the request: ${msg}`];
  else [c, m] = ['PROVIDER_ERROR', `emailvalidation.io error ${status}: ${msg}`];
  return new ProviderError(c, m, { status, body });
}

const emailvalidation: Validator = {
  id: 'emailvalidation',
  name: 'emailvalidation.io',
  website: 'https://emailvalidation.io',
  docs: 'https://emailvalidation.io/docs/info/',
  keyHelp: 'emailvalidation.io dashboard → API keys (app.emailvalidation.io)',
  options: [
    {
      key: 'catchAll',
      label: 'Detect catch-all domains',
      type: 'boolean',
      default: false,
      help: 'Needs a plan with catch-all detection. Catch-all addresses are shown as "risky".',
    },
    {
      key: 'timeoutSec',
      label: 'SMTP check time limit (seconds)',
      type: 'number',
      default: 20,
      min: 3,
      max: 60,
      help: 'A check that runs out of time gives "unknown" (free) and the next validator is tried.',
    },
  ],

  async validate(email, apiKey, options) {
    const timeout = Math.min(60, Math.max(3, Number(options.timeoutSec) || 20));
    const qs = new URLSearchParams({ email, timeout: String(timeout) });
    if (options.catchAll) qs.set('catch_all', '1');
    const res = await httpJson(`${BASE}/info?${qs}`, { headers: { apikey: apiKey }, timeoutMs: (timeout + 5) * 1000, retries: 0 });
    if (res.status !== 200) throw apiError(res.status, res.body);

    const b = res.body || {};
    const remaining = Number(res.headers.get('x-ratelimit-remaining-quota-month'));
    return {
      status: STATUS[String(b.status)] ?? (b.state === 'deliverable' ? 'valid' : b.state === 'undeliverable' ? 'invalid' : 'unknown'),
      detail: b.sub_status || b.reason || null,
      score: null, // emailvalidation.io's score is a fixed heuristic, not a deliverability score (see their docs)
      creditsLeft: res.headers.has('x-ratelimit-remaining-quota-month') && Number.isFinite(remaining) ? remaining : null,
      raw: b,
    };
  },

  async credits(apiKey) {
    const res = await httpJson(`${BASE}/status`, { headers: { apikey: apiKey }, retries: 0 });
    if (res.status !== 200) throw apiError(res.status, res.body);
    const b = res.body || {};
    const month = b.quotas?.month?.remaining;
    const packs = b.quotas?.credits?.remaining;
    const left = [month, packs].filter((n) => typeof n === 'number') as number[];
    return {
      credits: left.length ? left.reduce((a, n) => a + n, 0) : null,
      plan: [b.plan?.name, b.plan?.renews_at && `renews ${String(b.plan.renews_at).slice(0, 10)}`].filter(Boolean).join(', ') || null,
    };
  },
};

export default emailvalidation;
