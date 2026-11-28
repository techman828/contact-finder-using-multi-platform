/**
 * Apify — runs a LinkedIn scraper Actor from the Apify Store. https://docs.apify.com/api/v2
 *
 *  Header: Authorization: Bearer <API token>
 *  Default Actor: dev_fusion~linkedin-profile-scraper (no LinkedIn cookies; ~$10 / 1,000 profiles,
 *  email + mobileNumber; mobile needs a paid Apify plan). Actor and input are configurable in Settings,
 *  and the output is read from the usual field names, so most LinkedIn profile Actors work.
 *
 *  - Async (public URL): POST /v2/acts/<actor>/runs?webhooks=<base64> -> 201 { data: { id, defaultDatasetId } };
 *    Apify POSTs { eventType, resource } to the callback URL when the run ends, then we read
 *    GET /v2/datasets/<id>/items.
 *  - Sync (no public URL, e.g. local dev): POST /v2/acts/<actor>/run-sync-get-dataset-items -> [items]
 *    (Apify waits at most 300s; 408 when the run takes longer).
 *  GET /v2/users/me/limits -> { data: { limits: { maxMonthlyUsageUsd }, current: { monthlyUsageUsd } } }
 */
import { ProviderError, httpJson } from '../http';
import { profileSlug } from '../linkedin';
import type { Contact, Options, Provider, ProviderResult } from '../types';

const BASE = 'https://api.apify.com/v2';
export const DEFAULT_ACTOR = 'dev_fusion~linkedin-profile-scraper';
export const DEFAULT_INPUT = '{"profileUrls": ["{{linkedinUrl}}"]}';
/** Apify's hard cap for run-sync-get-dataset-items, minus headroom for the Vercel function. */
const SYNC_MAX_SEC = 240;

function apiError(status: number, body: any) {
  const type = String(body?.error?.type || '');
  const msg = body?.error?.message || body?._text || `HTTP ${status}`;
  let code: string;
  if (status === 401 || /token/.test(type)) code = 'INVALID_API_KEY';
  else if (status === 402 || /usage|credit|payment|limit-reached|not-enough/.test(type)) code = 'NO_CREDITS';
  else if (status === 429 || /rate-limit|concurrent/.test(type)) code = 'RATE_LIMITED';
  else if (status === 408 || /timeout/.test(type)) code = 'TIMEOUT';
  else if (status === 404) code = 'ACTOR_NOT_FOUND';
  else if (status === 400) code = 'INVALID_REQUEST';
  else code = 'PROVIDER_ERROR';
  const messages: Record<string, string> = {
    INVALID_API_KEY: 'Invalid Apify API token — check it in Settings',
    NO_CREDITS: `Not enough Apify usage left: ${msg}`,
    TIMEOUT: 'The Apify run took longer than the wait time',
    ACTOR_NOT_FOUND: `Apify Actor not found — check the Actor ID in Settings (${msg})`,
  };
  return new ProviderError(code, messages[code] || `Apify error ${status}: ${msg}`, { status, body });
}

const auth = (apiKey: string) => ({ Authorization: `Bearer ${apiKey}` });
/** "user/actor" (as written in the Store URL) -> "user~actor" (as the API wants it). */
export const actorPath = (id: unknown) => encodeURIComponent(String(id || DEFAULT_ACTOR).trim().replace('/', '~'));

/** Fill {{linkedinUrl}} / {{slug}} into the JSON input template from Settings. */
export function buildInput(template: unknown, linkedinUrl: string): unknown {
  const esc = (v: string) => JSON.stringify(v).slice(1, -1);
  const text = String(template || DEFAULT_INPUT)
    .replaceAll('{{linkedinUrl}}', esc(linkedinUrl))
    .replaceAll('{{slug}}', esc(profileSlug(linkedinUrl)));
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError('INVALID_REQUEST', 'The Apify Actor input in Settings is not valid JSON');
  }
}

const runTimeout = (options: Options) => Math.max(30, Number(options.timeoutSec) || 180);

// ------------------------------------------------------------------ output parsing

const EMAIL_KEYS = ['email', 'emails', 'emailAddress', 'workEmail', 'businessEmail', 'personalEmail', 'personalEmails'];
const PHONE_KEYS = ['mobileNumber', 'mobile', 'phone', 'phones', 'phoneNumber', 'phoneNumbers', 'mobilePhone'];
const isEmail = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const isPhone = (v: string) => (v.match(/\d/g) || []).length >= 6;

/** Collect strings from a field that may be a string, an object ({ email | number | value }) or an array of either. */
function values(v: unknown): { value: string; type: string | null }[] {
  if (v == null || v === '') return [];
  if (Array.isArray(v)) return v.flatMap(values);
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const value = o.email ?? o.number ?? o.phone ?? o.value;
    return typeof value === 'string' || typeof value === 'number' ? [{ value: String(value), type: typeof o.type === 'string' ? o.type.toLowerCase() : null }] : [];
  }
  return typeof v === 'string' || typeof v === 'number' ? [{ value: String(v).trim(), type: null }] : [];
}

const str = (...vals: unknown[]) => {
  for (const v of vals) if (typeof v === 'string' && v.trim()) return v.trim();
  return null;
};

/** Turn the Actor's dataset items into the common result shape. */
export function parseItems(items: unknown): ProviderResult {
  const list = (Array.isArray(items) ? items : []).filter((i) => i && typeof i === 'object') as Record<string, any>[];
  const ok = list.filter((i) => i.succeeded !== false && !i.error);
  const item = ok[0];
  if (!item) {
    const failed = list.find((i) => i.error);
    return { found: false, emails: [], phones: [], message: failed ? `Actor could not scrape the profile: ${failed.error}` : null, raw: items };
  }

  const emails: Contact[] = [];
  const phones: Contact[] = [];
  const seen = new Set<string>();
  for (const key of EMAIL_KEYS) {
    for (const e of values(item[key])) {
      if (!isEmail(e.value) || seen.has(e.value.toLowerCase())) continue;
      seen.add(e.value.toLowerCase());
      emails.push({ value: e.value, type: key.startsWith('personal') ? 'personal' : key === 'workEmail' || key === 'businessEmail' ? 'work' : e.type, verified: false, confidence: null });
    }
  }
  for (const key of PHONE_KEYS) {
    for (const p of values(item[key])) {
      const k = p.value.replace(/[^\d+]/g, '');
      if (!isPhone(p.value) || seen.has(k)) continue;
      seen.add(k);
      phones.push({ value: p.value, type: key.startsWith('mobile') ? 'mobile' : p.type, verified: false, confidence: null });
    }
  }

  const exp = Array.isArray(item.experiences) ? item.experiences[0] : Array.isArray(item.currentPosition) ? item.currentPosition[0] : null;
  return {
    found: emails.length + phones.length > 0,
    person: {
      fullName: str(item.fullName, item.name, [item.firstName, item.lastName].filter(Boolean).join(' ')),
      headline: str(item.headline, item.jobTitle, item.title),
      company: str(item.companyName, item.company, exp?.companyName, exp?.company),
      location: str(item.addressWithCountry, item.location, item.location?.linkedinText, item.jobLocation),
    },
    emails,
    phones,
    raw: items,
  };
}

// ------------------------------------------------------------------ provider

const apify: Provider = {
  id: 'apify',
  name: 'Apify',
  website: 'https://apify.com',
  docs: 'https://docs.apify.com/api/v2',
  keyHelp: 'Apify Console → Settings → API & Integrations',
  options: [
    {
      key: 'actorId',
      label: 'Actor ID',
      type: 'text',
      default: DEFAULT_ACTOR,
      placeholder: DEFAULT_ACTOR,
      help: 'From the Actor’s Store URL, e.g. apify.com/dev_fusion/linkedin-profile-scraper → dev_fusion/linkedin-profile-scraper.',
    },
    {
      key: 'input',
      label: 'Actor input (JSON)',
      type: 'text',
      default: DEFAULT_INPUT,
      placeholder: DEFAULT_INPUT,
      help: 'Use {{linkedinUrl}} or {{slug}} where the profile goes. Match the input format of the Actor you picked.',
    },
    { key: 'timeoutSec', label: 'Run time limit (seconds)', type: 'number', default: 180, min: 30, max: 900, help: 'Without a public URL the run is waited for directly, capped at 240s.' },
  ],

  // The run itself is capped at timeoutSec; leave a minute for start-up and the webhook delivery.
  callbackTimeoutSec: (options) => runTimeout(options) + 60,

  async lookup({ linkedinUrl, apiKey, options, callbackUrl }) {
    const input = buildInput(options.input, linkedinUrl);
    const actor = actorPath(options.actorId);

    if (callbackUrl) {
      const webhooks = Buffer.from(JSON.stringify([{
        eventTypes: ['ACTOR.RUN.SUCCEEDED', 'ACTOR.RUN.FAILED', 'ACTOR.RUN.ABORTED', 'ACTOR.RUN.TIMED_OUT'],
        requestUrl: callbackUrl,
        payloadTemplate: '{"eventType": {{eventType}}, "resource": {{resource}}}',
      }])).toString('base64');
      const qs = new URLSearchParams({ timeout: String(runTimeout(options)), maxItems: '1', webhooks });
      const res = await httpJson(`${BASE}/acts/${actor}/runs?${qs}`, { method: 'POST', headers: auth(apiKey), body: input });
      if (res.status !== 201 && res.status !== 200) throw apiError(res.status, res.body);
      const run = res.body?.data || {};
      return {
        waiting: true,
        message: `Actor run ${run.id ?? '?'} started — waiting for Apify webhook`,
        raw: { runId: run.id ?? null, datasetId: run.defaultDatasetId ?? null, run },
      };
    }

    const timeout = Math.min(runTimeout(options), SYNC_MAX_SEC);
    const qs = new URLSearchParams({ timeout: String(timeout), maxItems: '1', clean: 'true' });
    const res = await httpJson(`${BASE}/acts/${actor}/run-sync-get-dataset-items?${qs}`, {
      method: 'POST',
      headers: auth(apiKey),
      body: input,
      timeoutMs: (timeout + 30) * 1000,
    });
    if (res.status !== 201 && res.status !== 200) throw apiError(res.status, res.body);
    return parseItems(res.body);
  },

  async parseCallback(body: any, ctx) {
    const run = body?.resource || {};
    switch (body?.eventType) {
      case 'ACTOR.RUN.SUCCEEDED':
        break;
      case 'ACTOR.RUN.TIMED_OUT':
        throw new ProviderError('TIMEOUT', 'The Apify run hit its time limit', { body });
      case 'ACTOR.RUN.ABORTED':
        throw new ProviderError('ACTOR_FAILED', 'The Apify run was aborted', { body });
      case 'ACTOR.RUN.FAILED':
        throw new ProviderError('ACTOR_FAILED', `The Apify run failed${run.statusMessage ? `: ${run.statusMessage}` : ''}`, { body });
      default:
        throw new ProviderError('BAD_RESPONSE', `Unexpected Apify webhook event "${body?.eventType}"`, { body });
    }

    // Prefer the dataset id saved when the run was started over the one in the delivery.
    const datasetId = (ctx.previous as any)?.datasetId || run.defaultDatasetId;
    if (!datasetId) throw new ProviderError('BAD_RESPONSE', 'Apify webhook has no dataset id', { body });
    const res = await httpJson(`${BASE}/datasets/${encodeURIComponent(datasetId)}/items?clean=true&limit=10`, { headers: auth(ctx.apiKey) });
    if (res.status !== 200) throw apiError(res.status, res.body);
    return parseItems(res.body);
  },

  async credits(apiKey) {
    const res = await httpJson(`${BASE}/users/me/limits`, { headers: auth(apiKey), retries: 0 });
    if (res.status !== 200) throw apiError(res.status, res.body);
    const d = res.body?.data || {};
    const max = Number(d.limits?.maxMonthlyUsageUsd);
    const used = Number(d.current?.monthlyUsageUsd);
    if (!Number.isFinite(max) || !Number.isFinite(used)) return { credits: null };
    const left = Math.max(0, max - used);
    // Credits are stored as whole numbers: round up so a few cents left doesn't read as 0 (which demotes the key).
    return { credits: Math.ceil(left), plan: `$${left.toFixed(2)} of $${max} monthly usage left` };
  },
};

export default apify;
