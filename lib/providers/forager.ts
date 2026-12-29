/**
 * Forager.ai — https://www.forager.ai/docs/   (base https://api-v2.forager.ai, header: X-API-KEY)
 *
 *  1. GET  /api/users/current/                                       free
 *     -> { accounts: [{ id, subscription: { credits_balance: '123.00', is_active } }] }
 *     The other calls need the account id in their path. It is read from the key, so users only enter the key.
 *  2. POST /api/v2/{account}/datastorage/person_contacts_lookup/work_emails/ { linkedin_public_identifier }   asynchronous
 *     -> 202 { job_id, status }
 *     GET  …/work_emails/{job_id}/   (free) until status is completed or failed
 *     -> { status, result: found|not_found, error_code, emails }   Cost: 5 credits when found.
 *  3. POST /api/{account}/datastorage/person_contacts_lookup/personal_emails/ { linkedin_public_identifier }   synchronous
 *     -> [{ email, email_type, validation_status: valid|risky|invalid|unknown }]   Cost: 5 credits when found.
 *     Only when no work email was found and the option is on.
 *
 *  Errors: 402 not enough credits, 403 bad key (Forager never answers 401), 429 rate limit.
 *  Phone lookups (9–15 credits) are not used.
 */
import { ProviderError, httpJson } from '../http';
import { profileSlug } from '../linkedin';
import type { Provider } from '../types';
import { SKIPPED, SKIP_WHEN_EMAIL_FOUND, emailCollector } from './emails';

const BASE = 'https://api-v2.forager.ai';
/** Polling of the work email lookup. Exported so tests can shorten it. */
export const polling = { intervalMs: 5000, maxWaitMs: 60_000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function apiError(status: number, body: any) {
  const detail = String(body?.detail || body?.message || body?._text || (body ? JSON.stringify(body).slice(0, 300) : `HTTP ${status}`));
  let code = 'PROVIDER_ERROR';
  if (status === 401 || status === 403) code = 'INVALID_API_KEY';
  else if (status === 402) code = 'NO_CREDITS';
  else if (status === 429) code = 'RATE_LIMITED';
  else if (status === 400) code = 'INVALID_REQUEST';
  const messages: Record<string, string> = {
    INVALID_API_KEY: 'Invalid API key — check it in Settings',
    NO_CREDITS: 'Not enough Forager credits',
    RATE_LIMITED: 'Forager rate limit exceeded',
  };
  return new ProviderError(code, messages[code] || `Forager error ${status}: ${detail}`, { status, body });
}

async function call(path: string, apiKey: string, body?: unknown) {
  const res = await httpJson(`${BASE}${path}`, { method: body ? 'POST' : 'GET', headers: { 'X-API-KEY': apiKey }, body });
  if (res.status < 200 || res.status > 299) throw apiError(res.status, res.body);
  return res.body;
}

const balanceOf = (account: any): number | null => {
  const n = parseFloat(account?.subscription?.credits_balance);
  return Number.isFinite(n) ? n : null;
};

/** The account to charge: the one with the most credits when the user belongs to several. */
async function getAccount(apiKey: string): Promise<{ id: number; balance: number | null }> {
  const user = await call('/api/users/current/', apiKey);
  const accounts: any[] = (Array.isArray(user?.accounts) ? user.accounts : []).filter((a: any) => a?.id != null);
  if (!accounts.length) throw new ProviderError('ACCOUNT_DISABLED', 'This Forager key has no account', { body: user });
  const best = accounts.reduce((a, b) => ((balanceOf(b) ?? -1) > (balanceOf(a) ?? -1) ? b : a));
  return { id: best.id, balance: balanceOf(best) };
}

/**
 * One entry of a work email result. Forager's docs disagree on its shape: the schema says plain strings, the text
 * says each address comes with its own validation_status. Accept a string, a pair and an object.
 */
function workEmail(entry: any): { email: unknown; status: unknown } {
  if (Array.isArray(entry)) return { email: entry[0], status: entry[1] };
  if (entry && typeof entry === 'object') return { email: entry.email ?? entry.address, status: entry.validation_status };
  return { email: entry, status: null };
}

/** Start a work email lookup and poll it until it finishes (or the wait budget runs out). */
async function findWorkEmail(apiKey: string, account: number, slug: string) {
  const path = `/api/v2/${account}/datastorage/person_contacts_lookup/work_emails/`;
  let job = await call(path, apiKey, { linkedin_public_identifier: slug });
  const id = job?.job_id;
  if (!id) throw new ProviderError('PROVIDER_ERROR', 'Forager did not return a job id', { body: job });

  const deadline = Date.now() + polling.maxWaitMs;
  while (job?.status !== 'completed' && job?.status !== 'failed') {
    if (Date.now() >= deadline) return { job, pending: true };
    await sleep(polling.intervalMs);
    job = await call(`${path}${encodeURIComponent(id)}/`, apiKey);
  }
  return { job, pending: false };
}

/** Lookups that ended because of the person, not because something broke. */
const NO_RESULT: Record<string, string> = {
  person_not_found: 'Profile not found',
  no_current_employer: 'No current employer on the profile',
  input_unresolved: 'Forager could not resolve the profile',
};

const forager: Provider = {
  id: 'forager',
  name: 'Forager.ai',
  website: 'https://www.forager.ai',
  docs: 'https://www.forager.ai/docs/',
  keyHelp: 'app.forager.ai/keys. The API key alone: the account ID is looked up automatically',
  options: [
    SKIP_WHEN_EMAIL_FOUND,
    {
      key: 'personalEmails',
      label: 'Look for a personal email when there is no work email (5 credits)',
      type: 'boolean',
      default: true,
      help: 'A work email costs 5 credits. Both are charged only when an email is found.',
    },
  ],

  async lookup({ linkedinUrl, apiKey, options, need }) {
    if ((options.skipWhenEmailFound ?? true) && !need.email) return SKIPPED;

    const slug = profileSlug(linkedinUrl);
    const account = await getAccount(apiKey);
    const raw: Record<string, unknown> = {};
    const notes: string[] = [];
    const emails = emailCollector();
    const add = (email: unknown, status: unknown, type: string) => {
      if (status === 'invalid') notes.push(`${type === 'work' ? 'Work' : 'Personal'} email dropped: Forager marked it invalid`);
      else emails.add(email, type, status === 'valid');
    };

    // 1. Work email.
    const { job, pending } = await findWorkEmail(apiKey, account.id, slug);
    raw.workEmail = job;
    for (const entry of Array.isArray(job?.emails) ? job.emails : []) {
      const { email, status } = workEmail(entry);
      add(email, status, 'work');
    }
    const broken = job?.status === 'failed' && !NO_RESULT[job.error_code];
    if (pending) notes.push('Forager is still processing the work email lookup — try again later');
    else if (NO_RESULT[job?.error_code]) notes.push(NO_RESULT[job.error_code]);
    else if (broken) notes.push(`Work email lookup failed: ${job.error_code ?? 'unknown error'}`);

    // 2. Personal email.
    if (!emails.list().length && (options.personalEmails ?? true)) {
      const found = await call(`/api/${account.id}/datastorage/person_contacts_lookup/personal_emails/`, apiKey, { linkedin_public_identifier: slug });
      raw.personalEmails = found;
      for (const e of Array.isArray(found) ? found : []) add(e?.email, e?.validation_status, 'personal');
    }

    const list = emails.list();
    if (!list.length && broken) throw new ProviderError('PROVIDER_ERROR', `Forager: ${notes.join(' · ')}`, { body: raw });
    return { found: list.length > 0, emails: list, phones: [], message: notes.join(' · ') || null, raw };
  },

  async credits(apiKey) {
    const { balance } = await getAccount(apiKey);
    return { credits: balance === null ? null : Math.max(0, Math.floor(balance)) };
  },
};

export default forager;
