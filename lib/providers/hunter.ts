/**
 * Hunter.io Email Finder API — https://hunter.io/api-documentation/v2#email-finder
 *
 *  GET https://api.hunter.io/v2/email-finder?linkedin_handle=<slug>   header: X-API-KEY
 *  -> { data: { email, score, verification: { status }, first_name, last_name, position, company, phone_number, ... } }
 *  202 = still processing (retry with the same parameters). No email found: data.email = null.
 *  Cost: 1 credit, only when an email is found.
 *  GET https://api.hunter.io/v2/account -> { data: { plan_name, reset_date: 'YYYY-MM-DD', requests: { credits|searches: { used, available } } } }
 */
import { ProviderError, httpJson, toIsoDate } from '../http';
import { profileSlug } from '../linkedin';
import type { Contact, Provider } from '../types';

const BASE = 'https://api.hunter.io/v2';
const PENDING_RETRIES = 2;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function apiError(status: number, body: any) {
  const e = Array.isArray(body?.errors) ? body.errors[0] : null;
  const id = String(e?.id || '');
  const details = e?.details || body?.message || body?._text || `HTTP ${status}`;
  let code: string;
  if (status === 401 || /authentication|api_key/i.test(id)) code = 'INVALID_API_KEY';
  // Hunter: 429 = monthly usage limit reached, 403 = too many requests per second.
  else if (/usage|credit|quota/i.test(id) || (status === 429 && !/rate|too_many/i.test(id))) code = 'NO_CREDITS';
  else if (status === 403 || status === 429) code = 'RATE_LIMITED';
  else if (status === 400 || status === 422) code = 'INVALID_REQUEST';
  else code = 'PROVIDER_ERROR';
  const messages: Record<string, string> = {
    INVALID_API_KEY: 'Invalid API key — check it in Settings',
    NO_CREDITS: 'Hunter usage limit reached for this key',
    RATE_LIMITED: 'Hunter rate limit exceeded',
  };
  return new ProviderError(code, messages[code] || `Hunter error ${status}: ${details}`, { status, body });
}

const hunter: Provider = {
  id: 'hunter',
  name: 'Hunter.io',
  website: 'https://hunter.io',
  docs: 'https://hunter.io/api-documentation/v2#email-finder',
  keyHelp: 'Hunter dashboard → API',
  options: [
    {
      key: 'skipWhenEmailFound',
      label: 'Skip when an earlier provider already found an email',
      type: 'boolean',
      default: true,
      help: 'Hunter finds work emails only (phone numbers are rare), so it rarely helps once you have an email.',
    },
    { key: 'onlyValid', label: 'Only keep emails Hunter verified as valid', type: 'boolean', default: false },
  ],

  async lookup({ linkedinUrl, apiKey, options, need }) {
    if (options.skipWhenEmailFound && !need.email) {
      return { found: false, emails: [], phones: [], message: 'Skipped — an email was already found' };
    }

    const qs = new URLSearchParams({ linkedin_handle: profileSlug(linkedinUrl), max_duration: '20' });
    let res;
    for (let attempt = 0; ; attempt++) {
      res = await httpJson(`${BASE}/email-finder?${qs}`, { headers: { 'X-API-KEY': apiKey }, timeoutMs: 30_000, retries: 0 });
      if (res.status !== 202 || attempt >= PENDING_RETRIES) break;
      await sleep(3000);
    }

    const body = res.body || {};
    if (res.status === 202) {
      return { found: false, emails: [], phones: [], message: 'Hunter is still processing this profile — try again later', raw: body };
    }
    // 404: unknown handle. 451: the person asked Hunter not to process their data.
    if (res.status === 404 || res.status === 451) return { found: false, emails: [], phones: [], raw: body };
    if (res.status !== 200) throw apiError(res.status, body);

    const d = body.data || {};
    const status: string | null = d.verification?.status ?? null;
    const emails: Contact[] = [];
    if (d.email && (!options.onlyValid || status === 'valid')) {
      emails.push({ value: d.email, type: 'work', verified: status === 'valid', confidence: d.score ?? null });
    }
    const phones: Contact[] = d.phone_number ? [{ value: String(d.phone_number), type: null, verified: false, confidence: null }] : [];

    return {
      found: emails.length + phones.length > 0,
      person: {
        fullName: [d.first_name, d.last_name].filter(Boolean).join(' ') || null,
        headline: d.position || null,
        company: d.company || null,
      },
      emails,
      phones,
      message: d.email && !emails.length ? `Email dropped: verification status "${status ?? 'unknown'}"` : null,
      raw: body,
    };
  },

  async credits(apiKey) {
    const res = await httpJson(`${BASE}/account`, { headers: { 'X-API-KEY': apiKey }, retries: 0 });
    if (res.status !== 200) throw apiError(res.status, res.body);
    const d = res.body?.data || {};
    const bucket = d.requests?.credits ?? d.requests?.searches;
    const left = bucket && Number.isFinite(bucket.available - bucket.used) ? Math.max(0, bucket.available - bucket.used) : null;
    return { credits: left, plan: d.plan_name || null, resetsAt: toIsoDate(d.reset_date) };
  },
};

export default hunter;
