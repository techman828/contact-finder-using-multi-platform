/**
 * Emailable — https://emailable.com/docs/api/
 *
 *  GET https://api.emailable.com/v1/verify?email=<email>[&accept_all=true][&timeout=<2-10>]
 *      header: Authorization: Bearer <key>  (secret keys live_…; test_… keys return simulated answers, no credits)
 *  -> { email, state: deliverable|risky|undeliverable|unknown, reason, score: 0-100 (null when unknown),
 *       accept_all, disposable, role, free, did_you_mean, mailbox_full, no_reply, ... }
 *     reason: accepted_email · low_quality, low_deliverability · invalid_email, invalid_domain, rejected_email,
 *             invalid_smtp · no_connect, timeout, unavailable_smtp, unexpected_error
 *  HTTP 249: still verifying, send the same request again (free for 5 minutes). Single verification only.
 *  Cost: 1 credit per verification; unknown results (and duplicates) are refunded.
 *  Bulk: POST /v1/batch is asynchronous (callback or polling), so addresses are checked one at a time.
 *  GET https://api.emailable.com/v1/account -> { owner_email, available_credits }  (credits don't expire)
 *  Errors: { message }. 400 bad request, 401 no key, 402 not enough credits, 403 invalid key / IP not allowed,
 *          429 rate limit (verify 25/s, account 5/s), 500 / 503 server error or maintenance.
 */
import { ProviderError, httpJson } from '../http';
import type { ValidationStatus, Validator } from '../types';

const BASE = 'https://api.emailable.com/v1';

const STATE: Record<string, ValidationStatus> = {
  deliverable: 'valid',
  risky: 'risky',
  undeliverable: 'invalid',
  unknown: 'unknown',
};

/** How often a 249 ("still verifying") is retried, and how long to wait in between. */
export const retry249 = { attempts: 2, waitMs: 3_000 };

function apiError(status: number, body: any) {
  const msg = body?.message || body?._text || `HTTP ${status}`;
  const map: Record<number, [string, string]> = {
    401: ['INVALID_API_KEY', 'Invalid API key — check it in Settings'],
    402: ['NO_CREDITS', 'Not enough Emailable credits'],
    403: ['INVALID_API_KEY', `Emailable refused this key (invalid, public key, or IP not allowed): ${msg}`],
    429: ['RATE_LIMITED', 'Emailable rate limit exceeded'],
    400: ['INVALID_REQUEST', `Emailable rejected the request: ${msg}`],
  };
  const [code, message] = map[status] || ['PROVIDER_ERROR', `Emailable error ${status}: ${msg}`];
  return new ProviderError(code, message, { status, body });
}

/** The most telling reason: a flag that explains a risky / undeliverable state beats the generic reason. */
function detail(b: any): string | null {
  if (b.state !== 'deliverable') {
    if (b.disposable) return 'disposable';
    if (b.accept_all) return 'accept_all';
    if (b.role) return 'role';
  }
  return b.reason || null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const emailable: Validator = {
  id: 'emailable',
  name: 'Emailable',
  website: 'https://emailable.com',
  docs: 'https://emailable.com/docs/api/#verify-an-email',
  keyHelp: 'Emailable dashboard → API → secret API key (starts with live_; test_ keys give simulated results)',
  options: [
    {
      key: 'acceptAll',
      label: 'Detect accept-all (catch-all) domains',
      type: 'boolean',
      default: false,
      help: 'More accurate on catch-all domains, but much slower. Accept-all addresses are shown as "risky".',
    },
    {
      key: 'timeoutSec',
      label: 'Time limit (seconds)',
      type: 'number',
      default: 5,
      min: 2,
      max: 10,
      help: 'When Emailable needs longer it asks to try again; after two retries the result is "unknown" (free) and the next validator is tried.',
    },
  ],

  async validate(email, apiKey, options) {
    const timeout = Math.min(10, Math.max(2, Number(options.timeoutSec) || 5));
    const qs = new URLSearchParams({ email, timeout: String(timeout) });
    if (options.acceptAll) qs.set('accept_all', 'true');

    for (let attempt = 0; ; attempt++) {
      const res = await httpJson(`${BASE}/verify?${qs}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        timeoutMs: (timeout + 20) * 1000,
        retries: 0,
      });
      if (res.status === 249) {
        if (attempt < retry249.attempts) {
          await sleep(retry249.waitMs);
          continue;
        }
        return { status: 'unknown', detail: 'timeout', score: null, raw: res.body };
      }
      if (res.status !== 200) throw apiError(res.status, res.body);

      const b = res.body || {};
      return {
        status: STATE[String(b.state)] ?? 'unknown',
        detail: detail(b),
        score: typeof b.score === 'number' ? b.score : null,
        raw: b,
      };
    }
  },

  async credits(apiKey) {
    const res = await httpJson(`${BASE}/account`, { headers: { Authorization: `Bearer ${apiKey}` }, retries: 0 });
    if (res.status !== 200) throw apiError(res.status, res.body);
    const b = res.body || {};
    // Credits never expire (subscriptions add more each cycle, and the API doesn't say when), so no reset date.
    return { credits: typeof b.available_credits === 'number' ? b.available_credits : null, plan: null, resetsAt: null };
  },
};

export default emailable;
