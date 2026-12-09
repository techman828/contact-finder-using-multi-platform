import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '@/app/api/v1/email-validations/route';
import { requireIntegrationKey } from '@/lib/integration-keys';
import { keysForUse, recordKeyError, recordKeySuccess } from '@/lib/keys';
import { getValidatorConfigs } from '@/lib/settings';
import { validateEmails } from '@/lib/validation';
import bouncezero from '@/lib/validators/bouncezero';

vi.mock('@/lib/integration-keys', () => ({ requireIntegrationKey: vi.fn() }));
vi.mock('@/lib/settings', () => ({ getValidatorConfigs: vi.fn() }));
vi.mock('@/lib/keys', async (original) => ({
  ...(await original<typeof import('@/lib/keys')>()),
  keysForUse: vi.fn(),
  recordKeySuccess: vi.fn(),
  recordKeyError: vi.fn(),
}));

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const bz = (email: string, internal: string) => ({ email, score: internal === 'verified' ? 97 : 3, classification: internal === 'verified' ? 'valid' : 'invalid', metadata: { internal_classification: internal } });

let calls: { url: string; body: any; key: string }[] = [];
function mockFetch(fn: (url: string, body: any, key: string) => Response) {
  calls = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const headers = (init.headers || {}) as Record<string, string>;
    const key = headers['X-API-Key'] || headers.apikey;
    calls.push({ url, body, key });
    return fn(url, body, key);
  });
}

const config = (id: string) => ({ id, enabled: true, options: {}, keys: [], activeKeys: 1 }) as any;
const key = (id: number, provider: string, api_key: string) => ({ id, provider, label: `${provider} ${id}`, api_key }) as any;
function setup(validators: string[], keys: Record<string, ReturnType<typeof key>[]>) {
  vi.mocked(getValidatorConfigs).mockResolvedValue(validators.map(config));
  vi.mocked(keysForUse).mockImplementation(async (_user, provider) => keys[provider] ?? []);
}
const request = (method: string, body?: unknown) =>
  new Request('https://cf.example.com/api/v1/email-validations', { method, ...(body !== undefined && { body: JSON.stringify(body) }) });

beforeEach(() => {
  vi.mocked(requireIntegrationKey).mockResolvedValue({ keyId: 7, userId: 3 });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('BounceZero batch', () => {
  it('posts the list to /verify/batch and maps each verdict by address', async () => {
    mockFetch(() => json(200, { results: [bz('A@acme.com', 'verified'), bz('b@acme.com', 'catch_all')], summary: {} }));
    const out = await bouncezero.validateBatch!(['A@acme.com', 'b@acme.com'], 'bz_live_1', {});
    expect(calls[0]).toMatchObject({ url: 'https://api.bouncezero.io/api/v1/verify/batch', body: { emails: ['A@acme.com', 'b@acme.com'] }, key: 'bz_live_1' });
    expect(out.get('a@acme.com')).toMatchObject({ status: 'valid', detail: 'verified', score: 97 });
    expect(out.get('b@acme.com')).toMatchObject({ status: 'risky', detail: 'catch_all' });
  });

  it('maps errors like a single check', async () => {
    mockFetch(() => json(402, { detail: 'no credits' }));
    expect(await bouncezero.validateBatch!(['a@b.co', 'c@b.co'], 'K', {}).catch((e) => e.code)).toBe('NO_CREDITS');
  });
});

describe('validateEmails in bulk', () => {
  it('sends every address to a validator that checks lists in one call; one it leaves out is checked alone', async () => {
    setup(['bouncezero'], { bouncezero: [key(1, 'bouncezero', 'bz_live_1')] });
    mockFetch((url, body) => url.endsWith('/verify/batch')
      ? json(200, { results: [bz('jane.doe@acme.com', 'verified'), bz('jdoe@acme.com', 'invalid')] })
      : json(200, bz(body.email, 'invalid')));
    const out = await validateEmails(3, ['jane.doe@acme.com', 'jdoe@acme.com', 'jane@acme.com', 'JANE@acme.com'], [config('bouncezero')]);
    expect(calls.map((c) => c.url.replace('https://api.bouncezero.io/api/v1', ''))).toEqual(['/verify/batch', '/verify']);
    expect(calls[0].body.emails).toEqual(['jane.doe@acme.com', 'jdoe@acme.com', 'JANE@acme.com']);
    expect([...out].map(([email, o]) => [email, o.validation.status])).toEqual([
      ['jane.doe@acme.com', 'valid'], ['jdoe@acme.com', 'invalid'], ['jane@acme.com', 'invalid'],
    ]);
    expect(out.get('jane.doe@acme.com')!.raw).toMatchObject({ validator: 'bouncezero', batch: true });
  });

  it('fails over to the next key, then gives unknown addresses to the next validator one at a time', async () => {
    setup(['bouncezero', 'emailvalidation'], {
      bouncezero: [key(1, 'bouncezero', 'bz_empty'), key(2, 'bouncezero', 'bz_live_2')],
      emailvalidation: [key(3, 'emailvalidation', 'EV')],
    });
    mockFetch((url, _body, apiKey) => {
      if (url.includes('emailvalidation.io')) return json(200, { status: 'valid', state: 'deliverable' });
      if (apiKey === 'bz_empty') return json(402, { detail: 'no credits' });
      return json(200, { results: [bz('a@acme.com', 'verified'), bz('b@acme.com', 'unknown')] });
    });
    const out = await validateEmails(3, ['a@acme.com', 'b@acme.com'], [config('bouncezero'), config('emailvalidation')]);
    expect(calls.map((c) => c.key)).toEqual(['bz_empty', 'bz_live_2', 'EV']);
    expect(recordKeyError).toHaveBeenCalledWith(1, 'NO_CREDITS');
    expect(recordKeySuccess).toHaveBeenCalledWith(2, null);
    expect(out.get('a@acme.com')!.validation).toMatchObject({ status: 'valid', by: 'bouncezero' });
    expect(out.get('b@acme.com')!.validation).toMatchObject({ status: 'valid', by: 'emailvalidation' });
  });
});

describe('/api/v1/email-validations', () => {
  it('offers bulk validation when a validator checks lists', async () => {
    setup(['emailvalidation', 'bouncezero'], {});
    expect(await (await GET(request('GET'))).json()).toEqual({
      validators: [{ id: 'emailvalidation', name: 'emailvalidation.io', bulk: false }, { id: 'bouncezero', name: 'BounceZero', bulk: true }],
      bulk: true,
      maxBatch: 20,
    });
  });

  it('validates one address per request without a bulk validator', async () => {
    setup(['emailvalidation'], { emailvalidation: [key(3, 'emailvalidation', 'EV')] });
    expect(await (await GET(request('GET'))).json()).toMatchObject({ bulk: false, maxBatch: 1 });
    const tooMany = await POST(request('POST', { emails: ['a@acme.com', 'b@acme.com'] }));
    expect(tooMany.status).toBe(400);
    expect(await tooMany.json()).toMatchObject({ maxBatch: 1 });

    mockFetch(() => json(200, { status: 'invalid', state: 'undeliverable', sub_status: 'invalid_mailbox' }));
    const res = await POST(request('POST', { email: 'a@acme.com' }));
    expect(await res.json()).toMatchObject({ bulk: false, results: [{ email: 'a@acme.com', validation: { status: 'invalid', by: 'emailvalidation', detail: 'invalid_mailbox' } }] });
  });

  it('answers in request order and marks malformed addresses without a check', async () => {
    setup(['bouncezero'], { bouncezero: [key(1, 'bouncezero', 'bz_live_1')] });
    mockFetch(() => json(200, { results: [bz('b@acme.com', 'verified'), bz('a@acme.com', 'invalid')] }));
    const res = await POST(request('POST', { emails: ['a@acme.com', 'not an email', 'b@acme.com'] }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results.map((r: any) => [r.email, r.validation.status, r.validation.detail])).toEqual([
      ['a@acme.com', 'invalid', 'invalid'], ['not an email', 'invalid', 'invalid_syntax'], ['b@acme.com', 'valid', 'verified'],
    ]);
    expect(calls[0].body.emails).toEqual(['a@acme.com', 'b@acme.com']);
  });

  it('refuses without a validator, and without addresses', async () => {
    setup([], {});
    const none = await POST(request('POST', { emails: ['a@acme.com'] }));
    expect(none.status).toBe(400);
    expect((await none.json()).error).toMatch(/validator/);
    expect((await POST(request('POST', { emails: [] }))).status).toBe(400);
  });

  it('checks the key before anything else', async () => {
    vi.mocked(requireIntegrationKey).mockRejectedValue(Object.assign(new Error('Invalid API key.'), { status: 401 }));
    expect((await POST(request('POST', { email: 'a@acme.com' }))).status).toBe(401);
    expect(getValidatorConfigs).not.toHaveBeenCalled();
  });
});
