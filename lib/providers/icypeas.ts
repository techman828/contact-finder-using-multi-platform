/**
 * Icypeas — https://api-doc.icypeas.com/
 *
 * Icypeas has no "LinkedIn URL → email" call, so a lookup chains three calls (header: Authorization: <API key>,
 * no "Bearer"; base https://app.icypeas.com/api):
 *
 *  1. GET  /scrape/profile?url=<profile>            synchronous
 *     -> { success, status: FOUND|NOT_FOUND, result: { firstname, lastname, headline, address,
 *          worksFor: [{ name, jobTitle, endDate, company: { name, website } }], ContactInfo?: { linkedinEmail, phoneNumber } } }
 *     Cost: 1.5 credits per profile found.
 *  2. POST /email-search { firstname, lastname, domainOrCompany }   asynchronous
 *     -> { success, item: { _id, status: 'NONE' } }
 *     POST /bulk-single-searchs/read { id }   (≤ 30 calls/min, ≥ 3 s apart) until status is not NONE|SCHEDULED|IN_PROGRESS
 *     -> { items: [{ status: FOUND|DEBITED|NOT_FOUND|DEBITED_NOT_FOUND|BAD_INPUT|INSUFFICIENT_FUNDS|ABORTED,
 *                    results: { emails: [{ email, certainty: ultra_sure|very_sure|probable|... }] } }] }
 *     Cost: 1 credit when an email is found.
 *  3. POST /sync/phone-search { profileUrl }   synchronous, only when a phone is still missing and the option is on
 *     -> { success, status: FOUND|NOT_FOUND, phones: ['+33…', …] }   Cost: 20 credits when found.
 *
 *  Errors: 401 bad key / API access off, 429 rate limit. Business errors come back as HTTP 200
 *  { success: false, validationErrors: [{ type: InsufficientCredits|UnpaidSubscriptionError|WrongLinkedinUrl|… }] }.
 *  Credits: the only endpoint (POST /a/actions/subscription-information) needs the account email, not just the key,
 *  so "Check credits" is not offered.
 */
import { ProviderError, httpJson } from '../http';
import type { Contact, Person, Provider } from '../types';

const BASE = 'https://app.icypeas.com/api';
const PENDING = new Set(['NONE', 'SCHEDULED', 'IN_PROGRESS']);
const CERTAINTY: Record<string, { verified: boolean; confidence: number }> = {
  ultra_sure: { verified: true, confidence: 99 },
  very_sure: { verified: true, confidence: 99 },
  probable: { verified: false, confidence: 95 },
};
/** Polling of the email search. Exported so tests can shorten it. */
export const polling = { intervalMs: 3000, maxWaitMs: 60_000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function apiError(status: number, body: any) {
  const v = Array.isArray(body?.validationErrors) ? body.validationErrors[0] : null;
  const type = String(v?.type || body?.error || '');
  const details = v?.message || body?.message || body?._text || `HTTP ${status}`;
  let code: string;
  if (status === 401 || /unauthorized/i.test(type)) code = 'INVALID_API_KEY';
  else if (/insufficient|credit|funds/i.test(type)) code = 'NO_CREDITS';
  else if (/unpaid/i.test(type)) code = 'ACCOUNT_DISABLED';
  else if (status === 429) code = 'RATE_LIMITED';
  else if (status === 400 || status === 422 || v) code = 'INVALID_REQUEST';
  else code = 'PROVIDER_ERROR';
  const messages: Record<string, string> = {
    INVALID_API_KEY: 'Invalid API key, or API access is off — check it in Settings and on the Icypeas API page',
    NO_CREDITS: 'Not enough Icypeas credits',
    ACCOUNT_DISABLED: 'Icypeas subscription unpaid',
    RATE_LIMITED: 'Icypeas rate limit exceeded',
  };
  return new ProviderError(code, messages[code] || `Icypeas error ${status}: ${type ? `${type}: ` : ''}${details}`, { status, body });
}

async function call(path: string, apiKey: string, body?: unknown) {
  const res = await httpJson(`${BASE}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: apiKey },
    body,
    timeoutMs: 45_000,
  });
  if (res.status !== 200 || res.body?.success === false) {
    // /sync/phone-search answers success: false with no validationErrors when its service is down (nothing charged).
    if (res.status === 200 && !res.body?.validationErrors?.length) {
      throw new ProviderError('PROVIDER_ERROR', 'Icypeas service temporarily unavailable', { status: 200, body: res.body });
    }
    throw apiError(res.status, res.body);
  }
  return res.body;
}

/** The current job: no end date (Icypeas uses 0000-01-01 for "present"), else the first listed. */
function currentJob(worksFor: any[]): any {
  const jobs = Array.isArray(worksFor) ? worksFor : [];
  return jobs.find((j) => !j?.endDate || String(j.endDate).startsWith('0000')) ?? jobs[0] ?? null;
}

export function companyDomain(website: unknown): string | null {
  if (typeof website !== 'string' || !website.trim()) return null;
  const s = website.trim();
  try {
    const host = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`).hostname.toLowerCase().replace(/^www\./, '');
    return host.includes('.') && !/(^|\.)linkedin\.com$/.test(host) ? host : null;
  } catch {
    return null;
  }
}

/** Start an email search and poll it until it finishes (or the wait budget runs out). */
async function emailSearch(apiKey: string, firstname: string, lastname: string, domainOrCompany: string) {
  const started = await call('/email-search', apiKey, { firstname, lastname, domainOrCompany });
  const id = started?.item?._id;
  if (!id) throw new ProviderError('PROVIDER_ERROR', 'Icypeas did not return a search id', { body: started });

  const deadline = Date.now() + polling.maxWaitMs;
  let item: any = started.item;
  while (PENDING.has(String(item?.status ?? 'NONE'))) {
    if (Date.now() >= deadline) return { item, pending: true };
    await sleep(polling.intervalMs);
    const read = await call('/bulk-single-searchs/read', apiKey, { id });
    item = read?.items?.[0] ?? item;
  }
  if (item.status === 'INSUFFICIENT_FUNDS') throw new ProviderError('NO_CREDITS', 'Not enough Icypeas credits', { body: item });
  return { item, pending: false };
}

const icypeas: Provider = {
  id: 'icypeas',
  name: 'Icypeas',
  website: 'https://www.icypeas.com',
  docs: 'https://api-doc.icypeas.com/',
  keyHelp: 'Icypeas app → API (turn on "Activate API Access"); the API key alone, no secret needed',
  options: [
    {
      key: 'findPhone',
      label: 'Find phone number when still missing (20 credits)',
      type: 'boolean',
      default: false,
      help: 'Icypeas phone search, charged only when a number is found.',
    },
    { key: 'onlySure', label: 'Only keep emails rated "very sure" or better', type: 'boolean', default: false },
  ],

  async lookup({ linkedinUrl, apiKey, options, need }) {
    const wantPhone = Boolean(options.findPhone && need.phone);
    if (!need.email && !wantPhone) {
      return { found: false, emails: [], phones: [], message: 'Skipped — nothing left to find' };
    }

    const raw: Record<string, unknown> = {};
    const notes: string[] = [];
    const emails: Contact[] = [];
    const phones: Contact[] = [];
    let person: Person | null = null;

    if (need.email) {
      // 1. Profile → name + employer (1.5 credits when found).
      const scraped = await call(`/scrape/profile?${new URLSearchParams({ url: linkedinUrl })}`, apiKey);
      raw.profile = scraped;
      const p = scraped?.status === 'FOUND' ? scraped.result || {} : null;
      if (!p) notes.push('Profile not found');
      else {
        const job = currentJob(p.worksFor);
        const company = job?.company || {};
        person = {
          fullName: [p.firstname, p.lastname].filter(Boolean).join(' ') || null,
          headline: p.headline || job?.jobTitle || null,
          company: company.name || job?.name || null,
          location: p.address?.country || p.address?.city || null,
        };

        const linkedinEmail = p.ContactInfo?.linkedinEmail || p.linkedinEmail;
        if (linkedinEmail) emails.push({ value: String(linkedinEmail), type: null, verified: false, confidence: null });
        if (p.ContactInfo?.phoneNumber) phones.push({ value: String(p.ContactInfo.phoneNumber), type: null, verified: false, confidence: null });

        // 2. Email search on name + company domain (falls back to the company name).
        const target = companyDomain(company.website) || company.name || job?.name || null;
        if (!target) notes.push('No current company on the profile — email search skipped');
        else if (!p.firstname && !p.lastname) notes.push('No name on the profile — email search skipped');
        else {
          const { item, pending } = await emailSearch(apiKey, p.firstname || '', p.lastname || '', target);
          raw.emailSearch = item;
          if (pending) notes.push('Icypeas is still processing the email search — try again later');
          else if (item.status === 'BAD_INPUT' || item.status === 'ABORTED') notes.push(`Email search ended: ${item.status}`);
          for (const e of item.results?.emails || []) {
            const c = CERTAINTY[e?.certainty];
            if (!e?.email || !c) continue;
            if (options.onlySure && !c.verified) {
              notes.push(`Email dropped: certainty "${e.certainty}"`);
              continue;
            }
            emails.push({ value: e.email, type: 'work', verified: c.verified, confidence: c.confidence });
          }
        }
      }
    }

    // 3. Phone from the profile URL (20 credits when found).
    if (wantPhone && !phones.length) {
      try {
        const r = await call('/sync/phone-search', apiKey, { profileUrl: linkedinUrl });
        raw.phoneSearch = r;
        for (const n of r?.phones || []) phones.push({ value: String(n), type: null, verified: false, confidence: null });
      } catch (err) {
        // Keep an email that was already paid for; only fail the step when there is nothing to show.
        if (!emails.length) throw err;
        raw.phoneSearch = err instanceof ProviderError ? err.extra.body ?? null : null;
        notes.push(`Phone search failed: ${err instanceof Error ? err.message : err}`);
      }
    }

    return {
      found: emails.length + phones.length > 0,
      person,
      emails,
      phones,
      message: notes.join(' · ') || null,
      raw,
    };
  },
};

export default icypeas;
