/**
 * People Data Labs Person Enrichment API — https://docs.peopledatalabs.com/docs/reference-person-enrichment-api
 *
 *  GET https://api.peopledatalabs.com/v5/person/enrich?profile=<url>&min_likelihood=…&required=…&data_include=…   header: X-Api-Key
 *  -> { status: 200, likelihood: 1–10, data: { full_name, job_title, work_email, recommended_personal_email, personal_emails, … } }
 *  404 = no match (free). Cost: 1 credit per match. `required` makes profiles without an email count as no match.
 *  Plans without contact data answer `true` / `false` in place of the values.
 *  `emails[]` holds historical addresses that PDL says not to use for outreach, so it isn't requested.
 *
 *  Credits: there is no balance endpoint, but responses carry `x-totallimit-remaining`. PDL's docs read it from a
 *  request without parameters, which matches nobody and so isn't billed.
 *  Errors: { status, error: { type, message } } — 400, 401 bad key, 402 out of credits, 429 rate limit.
 */
import { ProviderError, httpJson } from '../http';
import type { Provider } from '../types';
import { SKIPPED, SKIP_WHEN_EMAIL_FOUND, emailCollector } from './emails';

const URL_ENRICH = 'https://api.peopledatalabs.com/v5/person/enrich';
const FIELDS = [
  'full_name', 'job_title', 'job_company_name', 'location_name', 'linkedin_url',
  'work_email', 'recommended_personal_email', 'personal_emails',
];

function apiError(status: number, body: any) {
  const detail = String(body?.error?.message || body?.message || body?._text || `HTTP ${status}`);
  let code = 'PROVIDER_ERROR';
  if (status === 401) code = 'INVALID_API_KEY';
  else if (status === 402) code = 'NO_CREDITS';
  else if (status === 403) code = 'ACCOUNT_DISABLED';
  else if (status === 429) code = 'RATE_LIMITED';
  else if (status === 400) code = 'INVALID_REQUEST';
  const messages: Record<string, string> = {
    INVALID_API_KEY: 'Invalid API key — check it in Settings',
    NO_CREDITS: 'Not enough People Data Labs credits',
    RATE_LIMITED: 'People Data Labs rate limit exceeded',
  };
  return new ProviderError(code, messages[code] || `People Data Labs error ${status}: ${detail}`, { status, body });
}

function creditsLeft(headers: Headers): number | null {
  const v = headers.get('x-totallimit-remaining');
  const n = v?.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : null;
}

const text = (v: unknown) => (typeof v === 'string' && v ? v : null);

const peopledatalabs: Provider = {
  id: 'peopledatalabs',
  name: 'People Data Labs',
  website: 'https://www.peopledatalabs.com',
  docs: 'https://docs.peopledatalabs.com/docs/reference-person-enrichment-api',
  keyHelp: 'People Data Labs dashboard → API keys. The free plan hides email addresses, so it needs a plan with contact data',
  options: [
    SKIP_WHEN_EMAIL_FOUND,
    {
      key: 'requireEmail',
      label: 'Only match (and pay for) profiles that have an email',
      type: 'boolean',
      default: true,
    },
    {
      key: 'allPersonalEmails',
      label: 'Return every known personal email',
      type: 'boolean',
      default: false,
      help: 'Off: only the personal email People Data Labs recommends. Older addresses are more likely to be dead.',
    },
    {
      key: 'minLikelihood',
      label: 'Minimum match likelihood (1–10)',
      type: 'number',
      default: 6,
      min: 1,
      max: 10,
      help: 'People Data Labs suggests 6 or more when accuracy matters.',
    },
  ],

  async lookup({ linkedinUrl, apiKey, options, need }) {
    if ((options.skipWhenEmailFound ?? true) && !need.email) return SKIPPED;

    const query = new URLSearchParams({
      profile: linkedinUrl,
      min_likelihood: String(Math.round(Number(options.minLikelihood ?? 6))),
      data_include: FIELDS.join(','),
      titlecase: 'true',
    });
    if (options.requireEmail ?? true) query.set('required', 'work_email OR personal_emails');
    const res = await httpJson(`${URL_ENRICH}?${query}`, { headers: { 'X-Api-Key': apiKey } });
    const body = res.body || {};
    const left = creditsLeft(res.headers);
    if (res.status === 404) return { found: false, emails: [], phones: [], creditsLeft: left, raw: body };
    if (res.status !== 200) throw apiError(res.status, body);

    const d = body.data || {};
    const all: unknown[] = Array.isArray(d.personal_emails) ? d.personal_emails : [];
    const best = text(d.recommended_personal_email) ?? all[0];
    const emails = emailCollector();
    emails.add(d.work_email, 'work');
    emails.add(best, 'personal');
    if (options.allPersonalEmails) for (const value of all) emails.add(value, 'personal');

    const list = emails.list();
    const hidden = !list.length && [d.work_email, d.recommended_personal_email, d.personal_emails].includes(true);
    return {
      found: list.length > 0,
      person: {
        fullName: text(d.full_name),
        headline: text(d.job_title),
        company: text(d.job_company_name),
        location: text(d.location_name),
      },
      emails: list,
      phones: [],
      creditsLeft: left,
      message: hidden ? 'An email exists, but this People Data Labs plan doesn’t include contact data' : null,
      raw: body,
    };
  },

  async credits(apiKey) {
    const res = await httpJson(URL_ENRICH, { headers: { 'X-Api-Key': apiKey }, retries: 0 });
    // 400 is the expected answer: the request names nobody.
    if (![200, 400, 404].includes(res.status)) throw apiError(res.status, res.body);
    const credits = creditsLeft(res.headers);
    if (credits === null) {
      throw new ProviderError('PROVIDER_ERROR', 'People Data Labs didn’t report the remaining credits', { status: res.status, body: res.body });
    }
    return { credits };
  },
};

export default peopledatalabs;
