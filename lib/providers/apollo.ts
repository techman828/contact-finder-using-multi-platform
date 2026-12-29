/**
 * Apollo.io People Enrichment API — https://docs.apollo.io/reference/people-enrichment
 *
 *  POST https://api.apollo.io/api/v1/people/match?linkedin_url=…&reveal_personal_emails=…   header: x-api-key
 *  -> { person: { name, title, headline, email, email_status, personal_emails?, match_confidence: high|medium|low|none,
 *                 city, state, country, organization: { name } } }
 *  No match: HTTP 200 with match_confidence "none" (free). Cost: 1 credit for demographics or an email.
 *  Phone numbers (8 more credits, delivered by webhook) are not requested.
 *
 *  POST https://api.apollo.io/api/v1/usage_stats/credit_usage_stats   (free; the key needs access to this endpoint)
 *  -> { credit_usage_stats: { lead_credit: { limit, consumed, left_over } }, current_credit_cycle: { end_date } }
 *
 *  Errors: { error_details: { code: 'AUTH.AUTHENTICATION.API_KEY_INVALID', message } }. The older root-level
 *  `error` / `message` fields are removed on 2027-02-16. Running out of credits has no documented code: it is
 *  recognised by its message (reported as HTTP 422 "… out of credits").
 */
import { ProviderError, httpJson, toIsoDate } from '../http';
import type { Provider } from '../types';
import { SKIPPED, SKIP_WHEN_EMAIL_FOUND, emailCollector } from './emails';

const BASE = 'https://api.apollo.io/api/v1';

function apiError(status: number, body: any) {
  const id = String(body?.error_details?.code || body?.error_code || '');
  const detail = String(body?.error_details?.message || body?.message || body?.error || body?._text || `HTTP ${status}`);
  let code = 'PROVIDER_ERROR';
  if (id === 'AUTH.AUTHENTICATION.WORKSPACE_DEACTIVATED') code = 'ACCOUNT_DISABLED';
  else if (status === 401) code = 'INVALID_API_KEY';
  else if (status === 429) code = 'RATE_LIMITED';
  else if (status === 402 || ((status === 403 || status === 422) && /credit/i.test(detail))) code = 'NO_CREDITS';
  else if (status === 403) code = 'ACCOUNT_DISABLED';
  else if (status === 400 || status === 422) code = 'INVALID_REQUEST';
  const messages: Record<string, string> = {
    INVALID_API_KEY: 'Invalid API key — check it in Settings',
    NO_CREDITS: 'Not enough Apollo credits',
    RATE_LIMITED: 'Apollo rate limit exceeded',
  };
  return new ProviderError(code, messages[code] || `Apollo error ${status}: ${detail}`, { status, body });
}

const apollo: Provider = {
  id: 'apollo',
  name: 'Apollo.io',
  website: 'https://www.apollo.io',
  docs: 'https://docs.apollo.io/reference/people-enrichment',
  keyHelp: 'Apollo → Settings → Integrations → API keys. Give the key access to people/match and usage_stats/credit_usage_stats, or make it a master key',
  options: [
    SKIP_WHEN_EMAIL_FOUND,
    {
      key: 'personalEmails',
      label: 'Also reveal personal emails',
      type: 'boolean',
      default: true,
      help: 'May use extra credits. Apollo never reveals personal emails of people in GDPR regions.',
    },
    { key: 'onlyVerified', label: 'Only keep work emails Apollo marks as verified', type: 'boolean', default: false },
  ],

  async lookup({ linkedinUrl, apiKey, options, need }) {
    if ((options.skipWhenEmailFound ?? true) && !need.email) return SKIPPED;

    const query = new URLSearchParams({
      linkedin_url: linkedinUrl,
      reveal_personal_emails: String(Boolean(options.personalEmails ?? true)),
      reveal_phone_number: 'false',
    });
    const res = await httpJson(`${BASE}/people/match?${query}`, { method: 'POST', headers: { 'x-api-key': apiKey } });
    const body = res.body || {};
    if (res.status === 404) return { found: false, emails: [], phones: [], raw: body };
    if (res.status !== 200) throw apiError(res.status, body);

    const p = body.person;
    if (!p || p.match_confidence === 'none') return { found: false, emails: [], phones: [], raw: body };

    const notes: string[] = [];
    if (p.match_confidence === 'low') notes.push('Low-confidence match — check that this is the right person');

    const emails = emailCollector();
    const personal: unknown[] = Array.isArray(p.personal_emails) ? p.personal_emails : [];
    const verified = p.email_status === 'verified';
    if (p.email && options.onlyVerified && !verified) notes.push(`Email dropped: status "${p.email_status ?? 'unknown'}"`);
    else emails.add(p.email, personal.includes(p.email) ? 'personal' : 'work', verified);
    for (const value of personal) {
      // The main email can be repeated here: don't bring back one that was just dropped.
      if (value !== p.email) emails.add(value, 'personal');
    }

    const list = emails.list();
    return {
      found: list.length > 0,
      person: {
        fullName: p.name || [p.first_name, p.last_name].filter(Boolean).join(' ') || null,
        headline: p.headline || p.title || null,
        company: p.organization?.name || null,
        location: [p.city, p.state, p.country].filter(Boolean).join(', ') || null,
      },
      emails: list,
      phones: [],
      message: notes.join(' · ') || null,
      raw: body,
    };
  },

  async credits(apiKey) {
    const res = await httpJson(`${BASE}/usage_stats/credit_usage_stats`, { method: 'POST', headers: { 'x-api-key': apiKey }, retries: 0 });
    if (res.status === 403 && res.body?.error_details?.code !== 'AUTH.AUTHORIZATION.API_ACCESS_NOT_ENABLED') {
      // The key may still work for lookups, so don't report a key problem (that would move it to the end of the order).
      throw new ProviderError(
        'NOT_PERMITTED',
        'This Apollo key can’t read credits — give it access to usage_stats/credit_usage_stats, or use a master key',
        { status: 403, body: res.body }
      );
    }
    if (res.status !== 200) throw apiError(res.status, res.body);
    // Lead credits pay for emails. On unified plans this is the shared pool.
    const left = res.body?.credit_usage_stats?.lead_credit?.left_over;
    return {
      credits: Number.isFinite(left) ? Math.max(0, Math.floor(left)) : null,
      resetsAt: toIsoDate(res.body?.current_credit_cycle?.end_date),
    };
  },
};

export default apollo;
