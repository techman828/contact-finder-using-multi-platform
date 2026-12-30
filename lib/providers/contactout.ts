import { ProviderError, httpJson } from '../http';
import type { Contact, Provider } from '../types';

const BASE = 'https://api.contactout.com/v1';

/** An exhausted key still answers HTTP 200, but with these addresses instead of the person's real ones. */
const PLACEHOLDER_EMAILS = new Set(['email1@example.com', 'email2@gmail.com']);

function apiError(status: number, body: any) {
  const detail = String(body?.message || body?._text || `HTTP ${status}`);
  let code = 'PROVIDER_ERROR';
  if (status === 400 || status === 422) code = 'INVALID_REQUEST';
  else if (status === 401) code = 'INVALID_API_KEY';
  // NO_CREDITS disables the key, so only report it when ContactOut says so (not for any other 403).
  else if (status === 403) code = /credit|quota/i.test(detail) && !/no access|forbidden|permission/i.test(detail) ? 'NO_CREDITS' : 'ACCOUNT_DISABLED';
  else if (status === 429) code = 'RATE_LIMITED';
  return new ProviderError(code, `ContactOut: ${detail}`, { status, body });
}

function addresses(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return values.filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter((value) => /^[^\s@*]+@[^\s@*]+\.[^\s@*]+$/.test(value));
}

const contactout: Provider = {
  id: 'contactout',
  name: 'ContactOut',
  website: 'https://contactout.com',
  docs: 'https://contactout.com/api_docs/',
  keyHelp: 'ContactOut API token',
  options: [
    {
      key: 'skipWhenEmailFound',
      label: 'Skip when an earlier provider already found an email',
      type: 'boolean',
      default: true,
      help: 'ContactOut is configured for email lookups only.',
    },
  ],

  async lookup({ linkedinUrl, apiKey, options, need }) {
    if ((options.skipWhenEmailFound ?? true) && !need.email) {
      return { found: false, emails: [], phones: [], message: 'Skipped — an email was already found' };
    }

    const query = new URLSearchParams({ profile: linkedinUrl, email_type: 'personal,work', include_phone: 'false' });
    const res = await httpJson(`${BASE}/people/linkedin?${query}`, {
      headers: { token: apiKey },
      retries: 0,
    });
    const body = res.body || {};
    const status = res.status === 200 ? (body.status_code ?? res.status) : res.status;
    if (status === 404) return { found: false, emails: [], phones: [], raw: body };
    if (status !== 200) throw apiError(status, body);

    const profile = body.profile || {};
    const verification = new Map(Object.entries(profile.work_email_status || {}).map(([email, verdict]) => [email.toLowerCase(), verdict]));
    const emails = new Map<string, Contact>();
    for (const value of addresses(profile.work_email)) {
      const key = value.toLowerCase();
      emails.set(key, { value, type: 'work', verified: verification.get(key) === 'Verified' });
    }
    for (const value of addresses(profile.personal_email)) {
      const key = value.toLowerCase();
      if (!emails.has(key)) emails.set(key, { value, type: 'personal', verified: false });
    }
    for (const value of addresses(profile.email)) {
      const key = value.toLowerCase();
      if (!emails.has(key)) emails.set(key, { value, type: null, verified: false });
    }

    // NO_CREDITS disables this key and retries the lookup with the next one (see runStep in lib/waterfall.ts).
    if (emails.size && [...emails.keys()].every((email) => PLACEHOLDER_EMAILS.has(email))) {
      throw new ProviderError('NO_CREDITS', 'ContactOut: this key is out of credits (placeholder emails returned)', { status, body });
    }

    return { found: emails.size > 0, emails: [...emails.values()], phones: [], raw: body };
  },

  async credits(apiKey) {
    const res = await httpJson(`${BASE}/stats`, { headers: { token: apiKey, authorization: 'basic' }, retries: 0 });
    const status = res.status === 200 ? (res.body?.status_code ?? res.status) : res.status;
    if (status !== 200) throw apiError(status, res.body);
    // Postpaid keys report remaining; prepaid keys report their current balance as quota.
    const balance = res.body?.usage?.remaining ?? res.body?.usage?.quota;
    return { credits: typeof balance === 'number' && Number.isFinite(balance) ? Math.max(0, balance) : null };
  },
};

export default contactout;
