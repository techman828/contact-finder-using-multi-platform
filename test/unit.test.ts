import { afterEach, describe, expect, it, vi } from 'vitest';
import { FAILOVER_CODES } from '@/lib/keys';
import { normalizeLinkedinUrl } from '@/lib/linkedin';
import prospeo from '@/lib/providers/prospeo';
import hunter from '@/lib/providers/hunter';
import contactout from '@/lib/providers/contactout';
import apollo from '@/lib/providers/apollo';
import forager, { polling as foragerPolling } from '@/lib/providers/forager';
import peopledatalabs from '@/lib/providers/peopledatalabs';
import { providerById } from '@/lib/providers';
import icypeas, { companyDomain, polling } from '@/lib/providers/icypeas';
import type { ProviderResult } from '@/lib/types';
import { mergeResults, usableEmails } from '@/lib/waterfall';
import emailvalidation from '@/lib/validators/emailvalidation';
import bouncezero from '@/lib/validators/bouncezero';
import emailable, { retry249 } from '@/lib/validators/emailable';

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
        provider: 'hunter',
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
    expect(m.emails[0]).toEqual({ value: 'Jane@Acme.com', type: 'work', verified: true, sources: ['Hunter.io', 'Prospeo'] });
    expect(m.phones).toEqual([{ value: '+1 415-555-0100', type: 'mobile', verified: false, sources: ['Hunter.io', 'Prospeo'] }]);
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

  it('credits include the quota renewal date', async () => {
    mockFetch(() => json(200, { error: false, response: { current_plan: 'STARTER', remaining_credits: 99, next_quota_renewal_days: 28, next_quota_renewal_date: '2026-12-26 21:23:39+00:00' } }));
    expect(await prospeo.credits!('K')).toEqual({ credits: 99, plan: 'STARTER', resetsAt: '2026-12-26T21:23:39.000Z' });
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
    expect(await hunter.credits!('K')).toEqual({ credits: 380, plan: 'Starter', resetsAt: '2026-12-01T00:00:00.000Z' });
  });
});

describe('contactout', () => {
  const li = { ...base, linkedinUrl: 'https://www.linkedin.com/in/jane-doe' };

  it('requests emails only and preserves types and verification without duplicates', async () => {
    const calls = mockFetch(() => json(200, { status_code: 200, profile: {
      email: ['Jane@Acme.com', 'jane@example.com', 'other@example.com', 'j***@acme.com'],
      work_email: ['jane@acme.com', 'jane@old.example'],
      work_email_status: { 'Jane@Acme.com': 'Verified', 'jane@old.example': 'Unverified' },
      personal_email: ['jane@example.com'],
      phone: ['+14155550100'],
    } }));
    expect(providerById.contactout).toBe(contactout);
    const result = await contactout.lookup(li);
    const url = new URL(calls[0].url);
    expect(url.pathname).toBe('/v1/people/linkedin');
    expect(url.searchParams.get('profile')).toBe(li.linkedinUrl);
    expect(url.searchParams.get('email_type')).toBe('personal,work');
    expect(url.searchParams.get('include_phone')).toBe('false');
    expect(calls[0].headers.token).toBe('K');
    expect(result).toMatchObject({ found: true, phones: [], emails: [
      { value: 'jane@acme.com', type: 'work', verified: true },
      { value: 'jane@old.example', type: 'work', verified: false },
      { value: 'jane@example.com', type: 'personal', verified: false },
      { value: 'other@example.com', type: null, verified: false },
    ] });
  });

  it('skips unnecessary lookups by default and handles empty results', async () => {
    const calls = mockFetch(() => json(200, { status_code: 200, profile: { email: [] } }));
    expect(await contactout.lookup({ ...li, need: { email: false, phone: true } })).toMatchObject({ found: false });
    expect(calls).toHaveLength(0);
    expect(await contactout.lookup({ ...li, need: { email: false, phone: true }, options: { skipWhenEmailFound: false } })).toMatchObject({ found: false });
    expect(calls).toHaveLength(1);
    mockFetch(() => json(404, { status_code: 404, message: 'Not Found' }));
    expect(await contactout.lookup(li)).toMatchObject({ found: false, emails: [], phones: [] });
  });

  it.each([
    [401, 'Bad credentials', 'INVALID_API_KEY'],
    [403, 'Out of credits', 'NO_CREDITS'],
    [403, 'No access to endpoint', 'ACCOUNT_DISABLED'],
    [403, 'Request blocked', 'ACCOUNT_DISABLED'],
    [429, 'Rate limit reached', 'RATE_LIMITED'],
  ])('maps HTTP %s (%s) to %s', async (status, message, code) => {
    mockFetch(() => json(status, { status_code: status, message }));
    await expect(contactout.lookup(li)).rejects.toMatchObject({ code });
  });

  it.each([
    [{ email: ['email1@example.com'] }],
    [{ email: ['email2@gmail.com'] }],
    [{ email: ['Email1@Example.com', 'email2@gmail.com'], work_email: ['email1@example.com'], personal_email: ['email2@gmail.com'] }],
  ])('treats placeholder emails as an exhausted key: %j', async (profile) => {
    mockFetch(() => json(200, { status_code: 200, profile }));
    await expect(contactout.lookup(li)).rejects.toMatchObject({ code: 'NO_CREDITS' });
  });

  it('reads postpaid and prepaid email balances', async () => {
    const calls = mockFetch(() => json(200, { status_code: 200, usage: { quota: 200, remaining: 100 } }));
    expect(await contactout.credits!('K')).toEqual({ credits: 100 });
    expect(new URL(calls[0].url).pathname).toBe('/v1/stats');
    expect(calls[0].headers.token).toBe('K');
    mockFetch(() => json(200, { status_code: 200, usage: { count: 100, quota: 200 } }));
    expect(await contactout.credits!('K')).toEqual({ credits: 200 });
  });
});

describe('icypeas', () => {
  const li = { ...base, linkedinUrl: 'https://www.linkedin.com/in/jane-doe' };
  const profile = {
    success: true,
    status: 'FOUND',
    result: {
      firstname: 'Jane',
      lastname: 'Doe',
      headline: 'CTO at Acme',
      worksFor: [
        { name: 'Old Co', endDate: '2020-01-01T00:00:00.000Z', company: { name: 'Old Co', website: 'https://old.example' } },
        { name: 'Acme', jobTitle: 'CTO', endDate: '0000-01-01T00:00:00.000Z', company: { name: 'Acme', website: 'https://www.acme.com/about' } },
      ],
    },
  };
  const done = (status: string, emails: unknown[]) => ({ success: true, items: [{ _id: 'S1', status, results: { emails } }], total: 1 });
  polling.intervalMs = 1;

  function icy(read: () => unknown, phone: unknown = { success: true, status: 'NOT_FOUND', phones: [] }) {
    return mockFetch((url) => {
      const path = new URL(url).pathname;
      if (path === '/api/scrape/profile') return json(200, profile);
      if (path === '/api/email-search') return json(200, { success: true, item: { _id: 'S1', status: 'NONE' } });
      if (path === '/api/bulk-single-searchs/read') return json(200, read());
      if (path === '/api/sync/phone-search') return json(200, phone);
      return json(404, {});
    });
  }

  it('scrapes the profile, then searches and polls the email on the current company domain', async () => {
    let reads = 0;
    const calls = icy(() => (++reads < 2 ? done('IN_PROGRESS', []) : done('DEBITED', [{ email: 'jane@acme.com', certainty: 'ultra_sure' }])));
    const r = (await icypeas.lookup({ ...li, need: { email: true, phone: false } })) as ProviderResult;
    expect(new URL(calls[0].url).searchParams.get('url')).toBe(li.linkedinUrl);
    expect((calls[0].headers as any).Authorization).toBe('K');
    expect(calls[1].body).toEqual({ firstname: 'Jane', lastname: 'Doe', domainOrCompany: 'acme.com' });
    expect(calls[2].body).toEqual({ id: 'S1' });
    expect(calls).toHaveLength(4);
    expect(r).toMatchObject({ found: true, person: { fullName: 'Jane Doe', headline: 'CTO at Acme', company: 'Acme' } });
    expect(r.emails).toEqual([{ value: 'jane@acme.com', type: 'work', verified: true, confidence: 99 }]);
    expect(r.phones).toEqual([]);
  });

  it('finds a phone only when asked and still missing', async () => {
    const calls = icy(() => done('NOT_FOUND', []), { success: true, status: 'FOUND', phones: ['+33600000000'] });
    const r = (await icypeas.lookup({ ...li, options: { findPhone: true }, need: { email: false, phone: true } })) as ProviderResult;
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(['/api/sync/phone-search']);
    expect(calls[0].body).toEqual({ profileUrl: li.linkedinUrl });
    expect(r).toMatchObject({ found: true, phones: [{ value: '+33600000000' }] });
    expect(await icypeas.lookup({ ...li, need: { email: false, phone: true } })).toMatchObject({ found: false, message: expect.stringMatching(/Skipped/) });
  });

  it('drops probable emails when asked, and handles no result', async () => {
    icy(() => done('FOUND', [{ email: 'jane@acme.com', certainty: 'probable' }]));
    expect(await icypeas.lookup({ ...li, options: { onlySure: true } })).toMatchObject({ found: false, message: expect.stringMatching(/probable/) });
    icy(() => done('NOT_FOUND', []));
    expect(await icypeas.lookup(li)).toMatchObject({ found: false, emails: [] });
    mockFetch(() => json(200, { success: true, status: 'NOT_FOUND', result: null }));
    expect(await icypeas.lookup(li)).toMatchObject({ found: false, message: 'Profile not found' });
  });

  it('keeps a found email when the phone search fails', async () => {
    icy(() => done('FOUND', [{ email: 'jane@acme.com', certainty: 'very_sure' }]), {
      success: false,
      validationErrors: [{ type: 'InsufficientCredits', message: 'insufficient_credits' }],
    });
    const r = (await icypeas.lookup({ ...li, options: { findPhone: true } })) as ProviderResult;
    expect(r).toMatchObject({ found: true, emails: [{ value: 'jane@acme.com' }], message: expect.stringMatching(/Phone search failed/) });
  });

  it('maps errors', async () => {
    mockFetch(() => json(401, { error: 'UnauthorizedAccessError', status: 401 }));
    await expect(icypeas.lookup(li)).rejects.toMatchObject({ code: 'INVALID_API_KEY' });
    mockFetch(() => json(200, { success: false, validationErrors: [{ type: 'InsufficientCredits', message: 'insufficient_credits' }] }));
    await expect(icypeas.lookup(li)).rejects.toMatchObject({ code: 'NO_CREDITS' });
    mockFetch(() => json(200, { success: false, validationErrors: [{ type: 'UnpaidSubscriptionError' }] }));
    await expect(icypeas.lookup(li)).rejects.toMatchObject({ code: 'ACCOUNT_DISABLED' });
    icy(() => done('INSUFFICIENT_FUNDS', []));
    await expect(icypeas.lookup(li)).rejects.toMatchObject({ code: 'NO_CREDITS' });
  });

  it('reads the company domain from its website', () => {
    expect(companyDomain('https://www.Acme.com/about')).toBe('acme.com');
    expect(companyDomain('acme.io')).toBe('acme.io');
    expect(companyDomain('https://www.linkedin.com/company/acme')).toBeNull();
    expect(companyDomain('')).toBeNull();
  });
});

describe('apollo', () => {
  const li = { ...base, linkedinUrl: 'https://www.linkedin.com/in/jane-doe' };
  const person = {
    name: 'Jane Doe', title: 'CTO', headline: 'CTO at Acme', email: 'jane@acme.com', email_status: 'verified', match_confidence: 'high',
    personal_emails: ['jane@example.com', 'Jane@Acme.com'], city: 'Paris', state: null, country: 'France', organization: { name: 'Acme' },
  };

  it('matches by LinkedIn URL without asking for phones', async () => {
    const calls = mockFetch(() => json(200, { person }));
    expect(providerById.apollo).toBe(apollo);
    const r = (await apollo.lookup(li)) as ProviderResult;
    const u = new URL(calls[0].url);
    expect(u.origin + u.pathname).toBe('https://api.apollo.io/api/v1/people/match');
    expect(Object.fromEntries(u.searchParams)).toEqual({ linkedin_url: li.linkedinUrl, reveal_personal_emails: 'true', reveal_phone_number: 'false' });
    expect(calls[0].headers['x-api-key']).toBe('K');
    expect(r).toMatchObject({ found: true, phones: [], person: { fullName: 'Jane Doe', headline: 'CTO at Acme', company: 'Acme', location: 'Paris, France' } });
    expect(r.emails).toEqual([
      { value: 'jane@acme.com', type: 'work', verified: true, confidence: null },
      { value: 'jane@example.com', type: 'personal', verified: false, confidence: null },
    ]);
  });

  it('skips when an email is known, and handles no match and locked emails', async () => {
    const calls = mockFetch(() => json(200, { person: { match_confidence: 'none' } }));
    expect(await apollo.lookup({ ...li, need: { email: false, phone: true } })).toMatchObject({ found: false, message: expect.stringMatching(/Skipped/) });
    expect(calls).toHaveLength(0);
    expect(await apollo.lookup(li)).toMatchObject({ found: false, emails: [] });
    mockFetch(() => json(200, { person: null }));
    expect(await apollo.lookup(li)).toMatchObject({ found: false, emails: [] });
    mockFetch(() => json(200, { person: { name: 'Jane Doe', email: 'email_not_unlocked@domain.com', match_confidence: 'low' } }));
    expect(await apollo.lookup(li)).toMatchObject({ found: false, emails: [], message: expect.stringMatching(/Low-confidence/) });
  });

  it('drops unverified emails when asked', async () => {
    mockFetch(() => json(200, { person: { ...person, email_status: 'unverified', personal_emails: ['jane@acme.com'] } }));
    expect(await apollo.lookup({ ...li, options: { onlyVerified: true } })).toMatchObject({ found: false, message: expect.stringMatching(/unverified/) });
  });

  it.each([
    [401, { error_details: { code: 'AUTH.AUTHENTICATION.API_KEY_INVALID', message: 'This API key is not valid.' } }, 'INVALID_API_KEY'],
    [401, { error_details: { code: 'AUTH.AUTHENTICATION.WORKSPACE_DEACTIVATED', message: 'x' } }, 'ACCOUNT_DISABLED'],
    [403, { error_details: { code: 'AUTH.AUTHORIZATION.API_ACCESS_NOT_ENABLED', message: 'Your plan does not include API access.' } }, 'ACCOUNT_DISABLED'],
    [422, { error: 'You are out of credits!' }, 'NO_CREDITS'],
    [422, { error: 'linkedin_url is not valid' }, 'INVALID_REQUEST'],
  ])('maps HTTP %s to a code (%#)', async (status, body, code) => {
    mockFetch(() => json(status, body));
    await expect(apollo.lookup(li)).rejects.toMatchObject({ code });
  });

  it('reads the email credits, and does not blame a key that may not read them', async () => {
    const calls = mockFetch(() => json(200, { credit_usage_stats: { lead_credit: { limit: 100, consumed: 25, left_over: 75 } }, current_credit_cycle: { end_date: '2027-01-01T00:00:00.000Z' } }));
    expect(await apollo.credits!('K')).toEqual({ credits: 75, resetsAt: '2027-01-01T00:00:00.000Z' });
    expect(new URL(calls[0].url).pathname).toBe('/api/v1/usage_stats/credit_usage_stats');
    mockFetch(() => json(403, { error_details: { code: 'AUTH.AUTHORIZATION.ENDPOINT_ACCESS_DENIED', message: 'x' } }));
    const err: any = await apollo.credits!('K').catch((e) => e);
    expect(FAILOVER_CODES.has(err.code)).toBe(false);
  });
});

describe('peopledatalabs', () => {
  const li = { ...base, linkedinUrl: 'https://www.linkedin.com/in/jane-doe' };
  const data = {
    full_name: 'Jane Doe', job_title: 'Cto', job_company_name: 'Acme', location_name: 'Paris, France',
    work_email: 'jane@acme.com', recommended_personal_email: 'jane@example.com', personal_emails: ['old@example.com', 'jane@example.com'],
  };

  it('enriches by profile URL and reads the credits left from the headers', async () => {
    const calls = mockFetch(() => json(200, { status: 200, likelihood: 9, data }, { 'x-totallimit-remaining': '41' }));
    expect(providerById.peopledatalabs).toBe(peopledatalabs);
    const r = (await peopledatalabs.lookup(li)) as ProviderResult;
    const u = new URL(calls[0].url);
    expect(u.pathname).toBe('/v5/person/enrich');
    expect(u.searchParams.get('profile')).toBe(li.linkedinUrl);
    expect(u.searchParams.get('min_likelihood')).toBe('6');
    expect(u.searchParams.get('required')).toBe('work_email OR personal_emails');
    expect(u.searchParams.has('api_key')).toBe(false);
    expect(calls[0].headers['X-Api-Key']).toBe('K');
    expect(r).toMatchObject({ found: true, creditsLeft: 41, phones: [], person: { fullName: 'Jane Doe', company: 'Acme' } });
    expect(r.emails.map((e) => [e.value, e.type])).toEqual([['jane@acme.com', 'work'], ['jane@example.com', 'personal']]);

    const all = (await peopledatalabs.lookup({ ...li, options: { allPersonalEmails: true, requireEmail: false } })) as ProviderResult;
    expect(all.emails.map((e) => e.value)).toEqual(['jane@acme.com', 'jane@example.com', 'old@example.com']);
    expect(new URL(calls[1].url).searchParams.has('required')).toBe(false);
  });

  it('handles no match, a known email, and plans that hide the values', async () => {
    const calls = mockFetch(() => json(404, { status: 404, error: { type: 'not_found', message: 'No records were found matching your request' } }));
    expect(await peopledatalabs.lookup({ ...li, need: { email: false, phone: true } })).toMatchObject({ found: false, message: expect.stringMatching(/Skipped/) });
    expect(calls).toHaveLength(0);
    expect(await peopledatalabs.lookup(li)).toMatchObject({ found: false, emails: [], creditsLeft: null });
    mockFetch(() => json(200, { status: 200, data: { full_name: 'Jane Doe', work_email: true, recommended_personal_email: false, personal_emails: true } }));
    expect(await peopledatalabs.lookup(li)).toMatchObject({ found: false, emails: [], message: expect.stringMatching(/plan/) });
  });

  it.each([[400, 'INVALID_REQUEST'], [401, 'INVALID_API_KEY'], [402, 'NO_CREDITS'], [500, 'PROVIDER_ERROR']])('maps HTTP %s to %s', async (status, code) => {
    mockFetch(() => json(status, { status, error: { type: ['x'], message: 'x' } }));
    await expect(peopledatalabs.lookup(li)).rejects.toMatchObject({ code });
  });

  it('reads credits from a request that names nobody', async () => {
    const calls = mockFetch(() => json(400, { status: 400 }, { 'x-totallimit-remaining': '0' }));
    expect(await peopledatalabs.credits!('K')).toEqual({ credits: 0 });
    expect(new URL(calls[0].url).search).toBe('');
    mockFetch(() => json(400, { status: 400 }));
    await expect(peopledatalabs.credits!('K')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    mockFetch(() => json(401, { status: 401 }));
    await expect(peopledatalabs.credits!('K')).rejects.toMatchObject({ code: 'INVALID_API_KEY' });
  });
});

describe('forager', () => {
  const li = { ...base, linkedinUrl: 'https://www.linkedin.com/in/jane-doe' };
  const user = { id: 1, accounts: [{ id: 7, subscription: { credits_balance: '0.00' } }, { id: 8, subscription: { credits_balance: '120.50' } }] };
  const WORK = '/api/v2/8/datastorage/person_contacts_lookup/work_emails/';
  const PERSONAL = '/api/8/datastorage/person_contacts_lookup/personal_emails/';
  foragerPolling.intervalMs = 1;

  function mock(job: () => unknown, personal: () => Response = () => json(200, [])) {
    const calls = mockFetch((url) => {
      const path = new URL(url).pathname;
      if (path === '/api/users/current/') return json(200, user);
      if (path === WORK) return json(202, { job_id: 'J1', status: 'queued' });
      if (path === `${WORK}J1/`) return json(200, job());
      if (path === PERSONAL) return personal();
      return json(404, {});
    });
    return { calls, paths: () => calls.map((c) => new URL(c.url).pathname) };
  }

  it('finds the account, then submits and polls the work email', async () => {
    let reads = 0;
    const { calls, paths } = mock(() => (++reads < 2 ? { status: 'running', emails: [] } : { status: 'completed', result: 'found', emails: [{ email: 'jane@acme.com', validation_status: 'valid' }] }));
    expect(providerById.forager).toBe(forager);
    const r = (await forager.lookup(li)) as ProviderResult;
    expect(paths()).toEqual(['/api/users/current/', WORK, `${WORK}J1/`, `${WORK}J1/`]);
    expect(calls[1].body).toEqual({ linkedin_public_identifier: 'jane-doe' });
    expect(calls.every((c) => c.headers['X-API-KEY'] === 'K')).toBe(true);
    expect(r).toMatchObject({ found: true, phones: [], emails: [{ value: 'jane@acme.com', type: 'work', verified: true }] });
  });

  it('accepts every documented shape of a work email', async () => {
    mock(() => ({ status: 'completed', emails: ['a@acme.com', ['b@acme.com', 'valid'], ['c@acme.com', 'invalid']] }));
    const r = (await forager.lookup(li)) as ProviderResult;
    expect(r.emails.map((e) => [e.value, e.verified])).toEqual([['a@acme.com', false], ['b@acme.com', true]]);
    expect(r.message).toMatch(/invalid/);
  });

  it('falls back to a personal email, unless turned off', async () => {
    const job = () => ({ status: 'failed', error_code: 'no_current_employer', emails: [] });
    const { paths } = mock(job, () => json(200, [{ email: 'jane@example.com', email_type: 'personal', validation_status: 'risky' }]));
    expect(await forager.lookup(li)).toMatchObject({ found: true, emails: [{ value: 'jane@example.com', type: 'personal', verified: false }] });
    expect(paths().at(-1)).toBe(PERSONAL);
    const off = mock(job);
    expect(await forager.lookup({ ...li, options: { personalEmails: false } })).toMatchObject({ found: false, message: expect.stringMatching(/No current employer/) });
    expect(off.paths()).not.toContain(PERSONAL);
    mock(job, () => new Response('', { status: 200 })); // documented as "200 OK with an empty body"
    expect(await forager.lookup(li)).toMatchObject({ found: false, emails: [] });
  });

  it('skips when an email is known, stops waiting for a slow job, and reports a broken one', async () => {
    const { calls } = mock(() => ({ status: 'running' }));
    expect(await forager.lookup({ ...li, need: { email: false, phone: true } })).toMatchObject({ found: false, message: expect.stringMatching(/Skipped/) });
    expect(calls).toHaveLength(0);
    const wait = foragerPolling.maxWaitMs;
    foragerPolling.maxWaitMs = 5;
    expect(await forager.lookup(li)).toMatchObject({ found: false, message: expect.stringMatching(/still processing/) });
    foragerPolling.maxWaitMs = wait;
    mock(() => ({ status: 'failed', error_code: 'provider_error', emails: [] }));
    await expect(forager.lookup(li)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  });

  it('maps errors and reads credits', async () => {
    mockFetch(() => json(403, { detail: 'Authentication credentials were not provided.' }));
    await expect(forager.lookup(li)).rejects.toMatchObject({ code: 'INVALID_API_KEY' });
    mock(() => ({ status: 'completed', result: 'not_found', emails: [] }), () => json(402, { message: 'Not enough credits' }));
    await expect(forager.lookup(li)).rejects.toMatchObject({ code: 'NO_CREDITS' });
    mock(() => ({}));
    expect(await forager.credits!('K')).toEqual({ credits: 120 });
  });
});

describe('mergeResults with email validation', () => {
  const v = (status: any, by = 'bouncezero') => ({ status, by, detail: null, score: null, checkedAt: '2026-01-01T00:00:00Z' });
  it('keeps the verdict, puts valid first and invalid last', () => {
    const m = mergeResults([
      {
        provider: 'hunter',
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
    expect(await emailvalidation.credits!('K')).toEqual({ credits: 528, plan: 'free', resetsAt: '2026-11-01T00:00:00.000Z' });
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
    expect(await bouncezero.credits!('K')).toEqual({ credits: 7650, plan: null, resetsAt: null });
  });

  it('accepts a working key even when the balance endpoint rejects API keys', async () => {
    const calls = mockFetch((url) =>
      url.endsWith('/user/balance') ? json(401, { detail: 'Not authenticated' }) : json(200, { quality_score: 100 })
    );
    expect(await bouncezero.credits!('bz_live_1')).toEqual({ credits: null, plan: null, resetsAt: null });
    expect(calls[0].url).toBe('https://api.bouncezero.io/api/v1/analyze/list');
    expect(calls[0].headers['X-API-Key']).toBe('bz_live_1');
  });

  it('reports a wrong key from the key check', async () => {
    mockFetch(() => json(401, { detail: 'Invalid API key' }));
    expect(await bouncezero.credits!('bad').catch((e) => e.code)).toBe('INVALID_API_KEY');
  });
});

describe('emailable', () => {
  it('verifies with a Bearer key and maps the state', async () => {
    const calls = mockFetch(() =>
      json(200, { email: 'j@acme.com', state: 'deliverable', reason: 'accepted_email', score: 100, accept_all: false, role: false, disposable: false })
    );
    expect(await emailable.validate('j@acme.com', 'live_1', { acceptAll: true, timeoutSec: 99 })).toMatchObject({
      status: 'valid',
      detail: 'accepted_email',
      score: 100,
    });
    expect(calls[0].url).toBe('https://api.emailable.com/v1/verify?email=j%40acme.com&timeout=10&accept_all=true');
    expect(calls[0].headers.Authorization).toBe('Bearer live_1');
  });

  it.each([
    [{ state: 'risky', reason: 'low_deliverability', accept_all: true, score: 60 }, 'risky', 'accept_all'],
    [{ state: 'risky', reason: 'low_quality', role: true, score: 50 }, 'risky', 'role'],
    [{ state: 'undeliverable', reason: 'rejected_email', score: 0 }, 'invalid', 'rejected_email'],
    [{ state: 'undeliverable', reason: 'invalid_domain', disposable: true, score: 0 }, 'invalid', 'disposable'],
    [{ state: 'unknown', reason: 'no_connect', score: null }, 'unknown', 'no_connect'],
    [{ state: 'something_new' }, 'unknown', null],
  ])('%o -> %s', async (body, status, detail) => {
    mockFetch(() => json(200, body));
    expect(await emailable.validate('a@b.co', 'K', {})).toMatchObject({ status, detail });
  });

  it('asks again while Emailable answers 249, then gives up as unknown', async () => {
    const wait = retry249.waitMs;
    retry249.waitMs = 0;
    try {
      let n = 0;
      mockFetch(() => (n++ < 1 ? json(249, { message: 'Please send your request again.' }) : json(200, { state: 'deliverable', reason: 'accepted_email', score: 99 })));
      expect((await emailable.validate('a@b.co', 'K', {})).status).toBe('valid');
      expect(n).toBe(2);

      const calls = mockFetch(() => json(249, { message: 'Please send your request again.' }));
      expect(await emailable.validate('a@b.co', 'K', {})).toMatchObject({ status: 'unknown', detail: 'timeout' });
      expect(calls).toHaveLength(retry249.attempts + 1);
    } finally {
      retry249.waitMs = wait;
    }
  });

  it('maps errors and reads the account', async () => {
    for (const [status, code] of [[401, 'INVALID_API_KEY'], [402, 'NO_CREDITS'], [403, 'INVALID_API_KEY'], [429, 'RATE_LIMITED'], [400, 'INVALID_REQUEST'], [503, 'PROVIDER_ERROR']] as const) {
      mockFetch(() => json(status, { message: 'nope' }));
      expect(await emailable.validate('a@b.co', 'K', {}).catch((e) => e.code)).toBe(code);
    }
    const calls = mockFetch(() => json(200, { owner_email: 'john@smith.com', available_credits: 1337 }));
    expect(await emailable.credits!('live_1')).toEqual({ credits: 1337, plan: null, resetsAt: null });
    expect(calls[0].url).toBe('https://api.emailable.com/v1/account');
    expect(calls[0].headers.Authorization).toBe('Bearer live_1');

    mockFetch(() => json(403, { message: 'Invalid API key' }));
    expect(await emailable.credits!('bad').catch((e) => e.code)).toBe('INVALID_API_KEY');
  });
});
