/**
 * Findymail API — https://app.findymail.com/docs/
 *
 *  Header: Authorization: Bearer <token>
 *  POST https://app.findymail.com/api/search/business-profile  { linkedin_url }
 *       -> { contact: { name, email, domain } }        1 credit when an email is found, otherwise free
 *  POST https://app.findymail.com/api/search/phone             { linkedin_url }
 *       -> { phone, line_type } ({ phone: null } if none)  10 credits when found, otherwise free.
 *          US numbers only; EU citizens never return a result.
 *  GET  https://app.findymail.com/api/credits -> { credits, verifier_credits, has_capacity }
 *  Errors: 401 bad token, 402 not enough credits, 423 subscription paused, 429 concurrency / plan capacity.
 */
import { ProviderError, httpJson } from '../http';
import type { Contact, Person, Provider } from '../types';

const BASE = 'https://app.findymail.com/api';

function apiError(status: number, body: any) {
  const msg = body?.message || body?.error || body?._text || `HTTP ${status}`;
  const map: Record<number, [string, string]> = {
    401: ['INVALID_API_KEY', 'Invalid API token — check it in Settings'],
    402: ['NO_CREDITS', 'Not enough Findymail credits'],
    423: ['ACCOUNT_DISABLED', 'Findymail subscription is paused'],
    429: ['RATE_LIMITED', `Findymail limit reached: ${msg}`],
    422: ['INVALID_REQUEST', `Findymail rejected the request: ${msg}`],
  };
  const [code, message] = map[status] || ['PROVIDER_ERROR', `Findymail error ${status}: ${msg}`];
  return new ProviderError(code, message, { status, body });
}

/** POST with the token. 429s are not retried here: they can mean "wait 5 minutes", so the next key is tried instead. */
const post = (path: string, apiKey: string, body: unknown) =>
  httpJson(`${BASE}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body, timeoutMs: 90_000, retries: 0 });

const findymail: Provider = {
  id: 'findymail',
  name: 'Findymail',
  website: 'https://www.findymail.com',
  docs: 'https://app.findymail.com/docs/',
  keyHelp: 'Findymail → API (app.findymail.com/user/api-tokens)',
  options: [
    {
      key: 'findPhone',
      label: 'Find phone number when still missing (10 credits)',
      type: 'boolean',
      default: true,
      help: 'US numbers only. Free when nothing is found.',
    },
  ],

  async lookup({ linkedinUrl, apiKey, options, need }) {
    const res = await post('/search/business-profile', apiKey, { linkedin_url: linkedinUrl });
    if (res.status !== 200 && res.status !== 404) throw apiError(res.status, res.body);

    const c = res.status === 200 ? res.body?.contact : null;
    const emails: Contact[] = c?.email ? [{ value: String(c.email), type: 'work', verified: true, confidence: null }] : [];
    const person: Person | null = c?.name ? { fullName: c.name, headline: null, company: c.domain || null } : null;
    const raw: Record<string, unknown> = { email: res.body };

    const phones: Contact[] = [];
    let message: string | null = options.findPhone ? null : 'Phone not requested';
    if (options.findPhone && need.phone) {
      try {
        const p = await post('/search/phone', apiKey, { linkedin_url: linkedinUrl });
        raw.phone = p.body;
        if (p.status !== 200 && p.status !== 404) throw apiError(p.status, p.body);
        if (p.status === 200 && p.body?.phone) {
          const lineType = p.body.line_type ? String(p.body.line_type).toLowerCase() : null;
          phones.push({ value: String(p.body.phone), type: lineType, verified: false, confidence: null });
        }
      } catch (err: any) {
        if (!emails.length) throw err; // nothing to keep: let the engine fail over / record the error
        message = `Phone lookup failed: ${err?.message ?? err}`;
      }
    }

    return { found: emails.length + phones.length > 0, person, emails, phones, message, raw };
  },

  async credits(apiKey) {
    const res = await httpJson(`${BASE}/credits`, { headers: { Authorization: `Bearer ${apiKey}` }, retries: 0 });
    if (res.status !== 200) throw apiError(res.status, res.body);
    const b = res.body || {};
    // Usage-based plans report credits: 0 and use has_capacity instead; don't record that 0 (it would demote the key).
    if (b.has_capacity != null) return { credits: null, plan: `usage-based plan${b.has_capacity ? '' : ', capacity reached'}` };
    return { credits: typeof b.credits === 'number' ? b.credits : null, plan: null };
  },
};

export default findymail;
