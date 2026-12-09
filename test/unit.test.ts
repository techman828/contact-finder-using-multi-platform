import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeLinkedinUrl } from '@/lib/linkedin';
import prospeo from '@/lib/providers/prospeo';
import signalhire from '@/lib/providers/signalhire';
import apify, { buildInput, parseItems } from '@/lib/providers/apify';
import findymail from '@/lib/providers/findymail';
import hunter from '@/lib/providers/hunter';
import type { CallbackContext, ProviderResult } from '@/lib/types';
import { mergeResults, usableEmails } from '@/lib/waterfall';
import emailvalidation from '@/lib/validators/emailvalidation';
import bouncezero from '@/lib/validators/bouncezero';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function mockFetch(fn: (url: string, init: RequestInit & { json: any }) => Response) {
  const calls: { url: string; body: any; headers: any }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body, headers: init.headers });
    return fn(url, { ...init, json: body });
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

const base = { apiKey: 'K', options: {}, need: { email: true, phone: true }, callbackUrl: null };
const cbCtx: CallbackContext = { linkedinUrl: 'u', apiKey: 'K', options: {}, need: { email: true, phone: true }, previous: null, final: false };

describe('normalizeLinkedinUrl', () => {
  it.each([
    ['linkedin.com/in/jane-doe-123/?originalSubdomain=uk', 'https://www.linkedin.com/in/jane-doe-123'],
    ['https://uk.linkedin.com/in/jane-doe/details/experience/', 'https://www.linkedin.com/in/jane-doe'],
    ['  https://www.linkedin.com/in/J%C3%B6rg  ', 'https://www.linkedin.com/in/J%C3%B6rg'],
    ['https://www.linkedin.com/company/acme', null],
    ['https://evil.com/in/jane', null],
    ['notlinkedin.com/in/jane', null],
    ['', null],
  ])('%s', (input, expected) => expect(normalizeLinkedinUrl(input)).toBe(expected));
});

describe('mergeResults', () => {
  it('de-duplicates and records sources', () => {
    const m = mergeResults([
      {
        provider: 'signalhire',
        person: { fullName: 'Jane', headline: null },
        emails: [{ value: 'Jane@Acme.com', type: 'work', verified: false }],
        phones: [{ value: '+1 415-555-0100', type: null, verified: false }],
      },
      {
        provider: 'prospeo',
        person: null,
        emails: [{ value: 'jane@acme.com', type: null, verified: true }, { value: 'j@x.io', type: null, verified: false }],
        phones: [{ value: '+14155550100', type: 'mobile', verified: false }],
      },
    ]);
    expect(m.fullName).toBe('Jane');
    expect(m.emails).toHaveLength(2);
    expect(m.emails[0]).toEqual({ value: 'Jane@Acme.com', type: 'work', verified: true, sources: ['SignalHire', 'Prospeo'] });
    expect(m.phones).toEqual([{ value: '+1 415-555-0100', type: 'mobile', verified: false, sources: ['SignalHire', 'Prospeo'] }]);
  });
});

describe('signalhire', () => {
  const success = [{
    item: 'u',
    status: 'success',
    candidate: {
      fullName: 'Jane Doe',
      headLine: 'CTO',
      contacts: [
        { type: 'email', value: 'jane@acme.com', rating: 100, subType: 'work' },
        { type: 'phone', value: '+1 555', rating: 70, subType: 'work_phone' },
        { type: 'skype', value: 'jane.s' },
      ],
    },
  }];

  it('sync mode when no callback URL', async () => {
    const calls = mockFetch(() => json(200, success, { 'x-credits-left': '41' }));
    const r = await signalhire.lookup({ ...base, linkedinUrl: 'u', options: { useWaterfall: true } });
    expect(calls[0].body).toEqual({ items: ['u'], withoutWaterfall: true });
    expect(calls[0].headers.apikey).toBe('K');
    if ('waiting' in r) throw new Error('unexpected');
    expect(r.creditsLeft).toBe(41);
    expect(r.emails).toEqual([{ value: 'jane@acme.com', type: 'work', verified: true, confidence: 100 }]);
    expect(r.phones).toEqual([{ value: '+1 555', type: 'work', verified: false, confidence: 70 }]);
    expect(r.person?.fullName).toBe('Jane Doe');
    expect(r.message).toMatch(/Sync mode/);
  });

  it('waterfall mode returns waiting and posts callbackUrl', async () => {
    const calls = mockFetch(() => json(201, { requestId: 7 }));
    const r = await signalhire.lookup({ ...base, linkedinUrl: 'u', options: { useWaterfall: true }, callbackUrl: 'https://x.app/cb' });
    expect(calls[0].body).toEqual({ items: ['u'], callbackUrl: 'https://x.app/cb' });
    expect(r).toMatchObject({ waiting: true });
    expect(((await signalhire.parseCallback!(success, cbCtx)) as ProviderResult).emails[0].value).toBe('jane@acme.com');
  });

  it('maps errors and statuses', async () => {
    mockFetch(() => json(401, { error: 'bad' }));
    await expect(signalhire.lookup({ ...base, linkedinUrl: 'u' })).rejects.toMatchObject({ code: 'INVALID_API_KEY' });
    mockFetch(() => json(200, [{ item: 'u', status: 'failed' }]));
    expect(await signalhire.lookup({ ...base, linkedinUrl: 'u' })).toMatchObject({ found: false });
    expect(() => signalhire.parseCallback!([{ status: 'credits_are_over' }], cbCtx)).toThrow(/credits/);
  });
});

describe('prospeo', () => {
  it('parses email + mobile', async () => {
    const calls = mockFetch(() =>
      json(200, {
        error: false,
        person: {
          full_name: 'Jane Doe',
          email: { status: 'VERIFIED', revealed: true, email: 'jane@acme.com' },
          mobile: { status: 'VERIFIED', revealed: true, mobile: '+1 415-555-0100', mobile_international: '+1 415-555-0100' },
        },
        company: { name: 'Acme' },
      })
    );
    const r = await prospeo.lookup({ ...base, linkedinUrl: 'u', options: { revealMobile: true } });
    expect(calls[0].headers['X-KEY']).toBe('K');
    expect(calls[0].body).toMatchObject({ enrich_mobile: true, data: { linkedin_url: 'u' } });
    if ('waiting' in r) throw new Error('unexpected');
    expect(r.emails[0]).toMatchObject({ value: 'jane@acme.com', verified: true });
    expect(r.phones[0]).toMatchObject({ value: '+1 415-555-0100', type: 'mobile' });
    expect(r.person?.company).toBe('Acme');
  });

  it('does not pay for a mobile when a phone is already known, ignores masked values', async () => {
    const calls = mockFetch(() =>
      json(200, { error: false, person: { email: { email: 'j***@acme.com', revealed: false }, mobile: { mobile: '+1 4**', revealed: false } } })
    );
    const r = await prospeo.lookup({ ...base, linkedinUrl: 'u', options: { revealMobile: true }, need: { email: true, phone: false } });
    expect(calls[0].body.enrich_mobile).toBe(false);
    expect(r).toMatchObject({ found: false, emails: [], phones: [] });
  });

  it('NO_MATCH is a miss, INSUFFICIENT_CREDITS is an error', async () => {
    mockFetch(() => json(400, { error: true, error_code: 'NO_MATCH' }));
    expect(await prospeo.lookup({ ...base, linkedinUrl: 'u' })).toMatchObject({ found: false });
    mockFetch(() => json(400, { error: true, error_code: 'INSUFFICIENT_CREDITS' }));
    await expect(prospeo.lookup({ ...base, linkedinUrl: 'u' })).rejects.toMatchObject({ code: 'NO_CREDITS' });
  });
});

describe('hunter', () => {
  const li = { ...base, linkedinUrl: 'https://www.linkedin.com/in/jane-doe' };
  const found = { data: { first_name: 'Jane', last_name: 'Doe', email: 'jane@acme.com', score: 97, position: 'CTO', company: 'Acme', phone_number: null, verification: { status: 'valid' } } };

  it('finds by LinkedIn handle with the key in a header', async () => {
    const calls = mockFetch(() => json(200, found));
    const r = (await hunter.lookup(li)) as ProviderResult;
    const u = new URL(calls[0].url);
    expect(u.pathname).toBe('/v2/email-finder');
    expect(u.searchParams.get('linkedin_handle')).toBe('jane-doe');
    expect(u.searchParams.has('api_key')).toBe(false);
    expect((calls[0].headers as any)['X-API-KEY']).toBe('K');
    expect(r).toMatchObject({ found: true, person: { fullName: 'Jane Doe', headline: 'CTO', company: 'Acme' } });
    expect(r.emails).toEqual([{ value: 'jane@acme.com', type: 'work', verified: true, confidence: 97 }]);
  });

  it('skips when an email is known, and handles no result', async () => {
    const calls = mockFetch(() => json(200, { data: { email: null } }));
    expect(await hunter.lookup({ ...li, options: { skipWhenEmailFound: true }, need: { email: false, phone: true } })).toMatchObject({ found: false, message: expect.stringMatching(/Skipped/) });
    expect(calls).toHaveLength(0);
    expect(await hunter.lookup(li)).toMatchObject({ found: false });
    mockFetch(() => json(404, { errors: [{ id: 'not_found', code: 404 }] }));
    expect(await hunter.lookup(li)).toMatchObject({ found: false });
  });

  it('drops unverified emails when asked', async () => {
    mockFetch(() => json(200, { data: { ...found.data, verification: { status: 'accept_all' } } }));
    const r = (await hunter.lookup({ ...li, options: { onlyValid: true } })) as ProviderResult;
    expect(r).toMatchObject({ found: false, message: expect.stringMatching(/accept_all/) });
  });

  it('maps errors and reads credits', async () => {
    mockFetch(() => json(401, { errors: [{ id: 'authentication_failed', code: 401, details: 'No user found' }] }));
    await expect(hunter.lookup(li)).rejects.toMatchObject({ code: 'INVALID_API_KEY' });
    mockFetch(() => json(429, { errors: [{ id: 'too_many_requests', code: 429, details: 'Too many requests' }] }));
    await expect(hunter.lookup(li)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    mockFetch(() => json(429, { errors: [{ id: 'usage_exceeded', code: 429 }] }));
    await expect(hunter.lookup(li)).rejects.toMatchObject({ code: 'NO_CREDITS' });
    mockFetch(() => json(200, { data: { plan_name: 'Starter', reset_date: '2026-12-01', requests: { credits: { used: 120, available: 500 } } } }));
    expect(await hunter.credits!('K')).toEqual({ credits: 380, plan: 'Starter, resets 2026-12-01' });
  });
});

describe('findymail', () => {
  const li = { ...base, linkedinUrl: 'https://www.linkedin.com/in/jane', options: { findPhone: true } };

  it('finds email, then phone when still needed', async () => {
    const calls = mockFetch((url) =>
      url.endsWith('/business-profile') ? json(200, { contact: { name: 'Jane Doe', email: 'jane@acme.com', domain: 'acme.com' } }) : json(200, { phone: '+14155550100', line_type: 'Mobile' })
    );
    const r = (await findymail.lookup(li)) as ProviderResult;
    expect(calls.map((c) => c.url)).toEqual(['https://app.findymail.com/api/search/business-profile', 'https://app.findymail.com/api/search/phone']);
    expect(calls[0].body).toEqual({ linkedin_url: li.linkedinUrl });
    expect((calls[0].headers as any).Authorization).toBe('Bearer K');
    expect(r).toMatchObject({ found: true, person: { fullName: 'Jane Doe', company: 'acme.com' } });
    expect(r.emails.map((e) => e.value)).toEqual(['jane@acme.com']);
    expect(r.phones).toEqual([{ value: '+14155550100', type: 'mobile', verified: false, confidence: null }]);
  });

  it('does not pay for a phone that is already known', async () => {
    const calls = mockFetch(() => json(200, { contact: null }));
    expect(await findymail.lookup({ ...li, need: { email: true, phone: false } })).toMatchObject({ found: false });
    expect(calls).toHaveLength(1);
  });

  it('keeps the email when the phone lookup fails, and maps errors', async () => {
    mockFetch((url) => (url.endsWith('/business-profile') ? json(200, { contact: { email: 'jane@acme.com' } }) : json(402, { error: 'Not enough credits' })));
    expect(await findymail.lookup(li)).toMatchObject({ found: true, message: expect.stringMatching(/Phone lookup failed/) });
    mockFetch(() => json(402, { error: 'Not enough credits' }));
    await expect(findymail.lookup(li)).rejects.toMatchObject({ code: 'NO_CREDITS' });
    mockFetch(() => json(423, { error: 'Subscription is paused' }));
    await expect(findymail.lookup(li)).rejects.toMatchObject({ code: 'ACCOUNT_DISABLED' });
    mockFetch(() => json(401, { message: 'Unauthenticated.' }));
    await expect(findymail.lookup(li)).rejects.toMatchObject({ code: 'INVALID_API_KEY' });
  });

  it('reads credits', async () => {
    mockFetch(() => json(200, { email: 'me@x.io', credits: 150, has_capacity: null, verifier_credits: 100 }));
    expect(await findymail.credits!('K')).toEqual({ credits: 150, plan: null });
    mockFetch(() => json(200, { credits: 0, has_capacity: true }));
    expect(await findymail.credits!('K')).toEqual({ credits: null, plan: 'usage-based plan' });
  });
});

describe('apify', () => {
  const li = { ...base, linkedinUrl: 'https://www.linkedin.com/in/jane', options: { actorId: 'dev_fusion/linkedin-profile-scraper', timeoutSec: 120 } };
  const item = {
    linkedinUrl: 'https://www.linkedin.com/in/jane', fullName: 'Jane Doe', headline: 'CTO at Acme', companyName: 'Acme',
    jobLocation: 'Berlin', email: 'jane@acme.com', mobileNumber: '+49 151 0000000',
  };

  it('builds the input from the template', () => {
    expect(buildInput(undefined, 'https://www.linkedin.com/in/j"x')).toEqual({ profileUrls: ['https://www.linkedin.com/in/j"x'] });
    expect(buildInput('{"username": "{{slug}}", "includeEmail": true}', 'https://www.linkedin.com/in/jane')).toEqual({ username: 'jane', includeEmail: true });
    expect(() => buildInput('{nope', 'u')).toThrow(/not valid JSON/);
  });

  it('parses common output shapes', () => {
    const r = parseItems([item]);
    expect(r).toMatchObject({ found: true, person: { fullName: 'Jane Doe', headline: 'CTO at Acme', company: 'Acme', location: 'Berlin' } });
    expect(r.emails).toEqual([{ value: 'jane@acme.com', type: null, verified: false, confidence: null }]);
    expect(r.phones).toEqual([{ value: '+49 151 0000000', type: 'mobile', verified: false, confidence: null }]);

    const r2 = parseItems([{ firstName: 'J', lastName: 'D', emails: [{ email: 'a@b.co' }, 'a@b.co', 'not-an-email'], phoneNumbers: [{ number: '+1 415 555 0100', type: 'WORK' }] }]);
    expect(r2.emails.map((e) => e.value)).toEqual(['a@b.co']);
    expect(r2.phones).toEqual([{ value: '+1 415 555 0100', type: 'work', verified: false, confidence: null }]);
    expect(r2.person?.fullName).toBe('J D');

    expect(parseItems([{ inputUrl: 'u', succeeded: false, error: 'Profile is private' }])).toMatchObject({ found: false, message: expect.stringMatching(/private/) });
    expect(parseItems([])).toMatchObject({ found: false });
  });

  it('sync mode without a public URL', async () => {
    const calls = mockFetch(() => json(201, [item]));
    const r = await apify.lookup(li);
    const u = new URL(calls[0].url);
    expect(u.pathname).toBe('/v2/acts/dev_fusion~linkedin-profile-scraper/run-sync-get-dataset-items');
    expect(u.searchParams.get('timeout')).toBe('120');
    expect(u.searchParams.get('maxItems')).toBe('1');
    expect(calls[0].body).toEqual({ profileUrls: [li.linkedinUrl] });
    expect((calls[0].headers as any).Authorization).toBe('Bearer K');
    expect(r).toMatchObject({ found: true });
  });

  it('async run with an ad-hoc webhook, then reads the dataset', async () => {
    const calls = mockFetch((url) =>
      url.includes('/runs?') ? json(201, { data: { id: 'run1', status: 'READY', defaultDatasetId: 'ds1' } }) : json(200, [item])
    );
    const w = await apify.lookup({ ...li, callbackUrl: 'https://x.app/cb' });
    expect(w).toMatchObject({ waiting: true, raw: { runId: 'run1', datasetId: 'ds1' } });
    const hooks = JSON.parse(Buffer.from(new URL(calls[0].url).searchParams.get('webhooks')!, 'base64').toString());
    expect(hooks[0]).toMatchObject({ requestUrl: 'https://x.app/cb', eventTypes: expect.arrayContaining(['ACTOR.RUN.SUCCEEDED', 'ACTOR.RUN.FAILED']) });

    const r = (await apify.parseCallback!({ eventType: 'ACTOR.RUN.SUCCEEDED', resource: { id: 'run1', defaultDatasetId: 'other' } }, { ...cbCtx, previous: (w as any).raw })) as ProviderResult;
    expect(calls.at(-1)!.url).toMatch(/\/v2\/datasets\/ds1\/items\?/);
    expect(r.emails[0].value).toBe('jane@acme.com');

    await expect(apify.parseCallback!({ eventType: 'ACTOR.RUN.TIMED_OUT', resource: {} }, cbCtx)).rejects.toMatchObject({ code: 'TIMEOUT' });
    await expect(apify.parseCallback!({ eventType: 'ACTOR.RUN.FAILED', resource: { statusMessage: 'boom' } }, cbCtx)).rejects.toMatchObject({ code: 'ACTOR_FAILED' });
  });

  it('maps errors and reads usage', async () => {
    mockFetch(() => json(401, { error: { type: 'invalid-token', message: 'Authentication token is not valid.' } }));
    await expect(apify.lookup(li)).rejects.toMatchObject({ code: 'INVALID_API_KEY' });
    mockFetch(() => json(403, { error: { type: 'not-enough-usage-to-run-paid-actor', message: 'Not enough usage' } }));
    await expect(apify.lookup(li)).rejects.toMatchObject({ code: 'NO_CREDITS' });
    mockFetch(() => json(404, { error: { type: 'record-not-found', message: 'Actor was not found' } }));
    await expect(apify.lookup(li)).rejects.toMatchObject({ code: 'ACTOR_NOT_FOUND' });
    mockFetch(() => json(408, { error: { type: 'run-timeout-exceeded', message: 'timeout' } }));
    await expect(apify.lookup(li)).rejects.toMatchObject({ code: 'TIMEOUT' });
    mockFetch(() => json(200, { data: { limits: { maxMonthlyUsageUsd: 5 }, current: { monthlyUsageUsd: 4.5 } } }));
    expect(await apify.credits!('K')).toEqual({ credits: 1, plan: '$0.50 of $5 monthly usage left' });
  });
});

describe('mergeResults with email validation', () => {
  const v = (status: any, by = 'bouncezero') => ({ status, by, detail: null, score: null, checkedAt: '2026-01-01T00:00:00Z' });
  it('keeps the verdict, puts valid first and invalid last', () => {
    const m = mergeResults([
      {
        provider: 'signalhire',
        person: null,
        emails: [
          { value: 'bad@acme.com', type: null, verified: true, validation: v('invalid') },
          { value: 'maybe@acme.com', type: null, verified: false, validation: v('risky') },
        ],
        phones: [],
      },
      {
        provider: 'prospeo',
        person: null,
        emails: [{ value: 'good@acme.com', type: null, verified: false, validation: v('valid') }, { value: 'MAYBE@acme.com', type: null, verified: false }],
        phones: [],
      },
    ]);
    expect(m.emails.map((e) => [e.value, e.validation?.status])).toEqual([
      ['good@acme.com', 'valid'],
      ['maybe@acme.com', 'risky'],
      ['bad@acme.com', 'invalid'],
    ]);
    expect(usableEmails(m).map((e) => e.value)).toEqual(['good@acme.com', 'maybe@acme.com']);
  });
});

describe('emailvalidation.io', () => {
  it('validates with the key in a header and maps the status', async () => {
    const calls = mockFetch(() =>
      json(200, { email: 'j@acme.com', state: 'deliverable', status: 'catch_all', sub_status: 'accept_all', score: 0.64 }, { 'X-RateLimit-Remaining-Quota-Month': '41' })
    );
    const r = await emailvalidation.validate('j@acme.com', 'K', { catchAll: true, timeoutSec: 99 });
    expect(r).toMatchObject({ status: 'risky', detail: 'accept_all', score: null, creditsLeft: 41 });
    expect(calls[0].url).toBe('https://api.emailvalidation.io/v1/info?email=j%40acme.com&timeout=60&catch_all=1');
    expect(calls[0].headers.apikey).toBe('K');
  });

  it.each([
    ['valid', null, 'valid'],
    ['invalid', 'invalid_mailbox', 'invalid'],
    ['do_not_mail', 'disposable', 'invalid'],
    ['unknown', 'timeout', 'unknown'],
  ])('status %s -> %s', async (status, sub, expected) => {
    mockFetch(() => json(200, { status, sub_status: sub, reason: 'r' }));
    expect((await emailvalidation.validate('a@b.co', 'K', {})).status).toBe(expected);
  });

  it('maps errors and reads the quota', async () => {
    const err = async (status: number, body: unknown) => {
      mockFetch(() => json(status, body));
      return emailvalidation.validate('a@b.co', 'K', {}).catch((e) => e.code);
    };
    expect(await err(401, { message: 'Unauthorized', error: { code: 'invalid_api_key' } })).toBe('INVALID_API_KEY');
    expect(await err(429, { message: 'used', error: { code: 'quota_exceeded' } })).toBe('NO_CREDITS');
    expect(await err(429, { message: 'slow', error: { code: 'rate_limit_exceeded' } })).toBe('RATE_LIMITED');
    expect(await err(403, { message: 'x', error: { code: 'plan_upgrade_required' } })).toBe('INVALID_REQUEST');
    expect(await err(403, { message: 'x', error: { code: 'referrer_not_allowed' } })).toBe('ACCOUNT_DISABLED');

    mockFetch(() => json(200, { quotas: { month: { total: 100, used: 72, remaining: 28 }, credits: { remaining: 500 } }, plan: { name: 'free', renews_at: '2026-11-01T00:00:00+00:00' } }));
    expect(await emailvalidation.credits!('K')).toEqual({ credits: 528, plan: 'free, renews 2026-11-01' });
  });
});

describe('bouncezero', () => {
  it('posts the email with X-API-Key and maps the detailed verdict', async () => {
    const calls = mockFetch(() =>
      json(200, { email: 'j@acme.com', score: 98, classification: 'valid', metadata: { internal_classification: 'verified', refunded: null } })
    );
    expect(await bouncezero.validate('j@acme.com', 'bz_live_1', {})).toMatchObject({ status: 'valid', detail: 'verified', score: 98 });
    expect(calls[0]).toMatchObject({ url: 'https://api.bouncezero.io/api/v1/verify', body: { email: 'j@acme.com' } });
    expect(calls[0].headers['X-API-Key']).toBe('bz_live_1');
  });

  it.each([
    ['catch_all', 'valid', 'risky'],
    ['disposable', 'invalid', 'invalid'],
    ['unknown', 'invalid', 'unknown'],
    ['', 'invalid', 'invalid'],
  ])('internal %s -> %s', async (internal, classification, expected) => {
    mockFetch(() => json(200, { classification, metadata: { internal_classification: internal || undefined } }));
    expect((await bouncezero.validate('a@b.co', 'K', {})).status).toBe(expected);
  });

  it('maps errors and reads the balance', async () => {
    for (const [status, code] of [[401, 'INVALID_API_KEY'], [402, 'NO_CREDITS'], [403, 'ACCOUNT_DISABLED'], [429, 'RATE_LIMITED'], [400, 'INVALID_REQUEST'], [500, 'PROVIDER_ERROR']] as const) {
      mockFetch(() => json(status, { error: 'nope', code: status }));
      expect(await bouncezero.validate('a@b.co', 'K', {}).catch((e) => e.code)).toBe(code);
    }
    mockFetch((url) => json(200, url.endsWith('/user/balance') ? { credits_remaining: 7650, free_credits: 42, paid_credits: 7608 } : { quality_score: 100 }));
    expect(await bouncezero.credits!('K')).toEqual({ credits: 7650, plan: null });
  });

  it('accepts a working key even when the balance endpoint rejects API keys', async () => {
    const calls = mockFetch((url) =>
      url.endsWith('/user/balance') ? json(401, { detail: 'Not authenticated' }) : json(200, { quality_score: 100 })
    );
    expect(await bouncezero.credits!('bz_live_1')).toEqual({ credits: null, plan: null });
    expect(calls[0].url).toBe('https://api.bouncezero.io/api/v1/analyze/list');
    expect(calls[0].headers['X-API-Key']).toBe('bz_live_1');
  });

  it('reports a wrong key from the key check', async () => {
    mockFetch(() => json(401, { detail: 'Invalid API key' }));
    expect(await bouncezero.credits!('bad').catch((e) => e.code)).toBe('INVALID_API_KEY');
  });
});
