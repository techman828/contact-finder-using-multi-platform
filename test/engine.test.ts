/**
 * Waterfall engine against a real Postgres. Set TEST_DATABASE_URL to run, e.g.
 *   TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/contacts_test npm test
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const url = process.env.TEST_DATABASE_URL;
const PUBLIC = 'https://cf-test.example.com';

describe.skipIf(!url)('waterfall engine (postgres)', async () => {
  process.env.DATABASE_URL = url;
  delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
  const { db, closeDb } = await import('@/lib/db');
  const { saveSettings } = await import('@/lib/settings');
  const { advance, createSearch, handleCallback, reconcile } = await import('@/lib/waterfall');
  const { getSearch, listSearches } = await import('@/lib/searches');

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const shSuccess = (contacts: object[]) => [{ item: 'u', status: 'success', candidate: { fullName: 'Jane', contacts } }];
  const EMAIL = { type: 'email', value: 'jane@acme.com', rating: 100 };
  const PHONE = { type: 'phone', value: '+1 555 0100', rating: 100, subType: 'mobile' };

  let calls: { url: string; body: any; key: string }[] = [];
  type Handler = (body: any, key: string) => Response;
  function mockFetch(handlers: {
    signalhire?: Handler;
    prospeo?: Handler;
    apify?: Handler;
    emailvalidation?: (email: string, key: string) => Response;
    bouncezero?: Handler;
  }) {
    calls = [];
    vi.stubGlobal('fetch', async (u: string, init: RequestInit) => {
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      const h0 = (init.headers || {}) as Record<string, string>;
      const key = h0.apikey || h0['X-KEY'] || h0['X-API-Key'] || h0.Authorization;
      calls.push({ url: u, body, key });
      if (u.includes('emailvalidation.io')) {
        if (!handlers.emailvalidation) throw new Error(`unexpected fetch ${u}`);
        return handlers.emailvalidation(new URL(u).searchParams.get('email')!, key);
      }
      const h = u.includes('signalhire')
        ? handlers.signalhire
        : u.includes('apify')
          ? handlers.apify
          : u.includes('bouncezero')
            ? handlers.bouncezero
            : handlers.prospeo;
      if (!h) throw new Error(`unexpected fetch ${u}`);
      return h(body, key);
    });
  }

  /** Every search in these tests belongs to this (admin) user; created in beforeAll. */
  const USER = { id: 0, role: 'admin' };

  async function configure(
    opts: {
      publicUrl?: string;
      stopWhen?: string;
      prospeoEnabled?: boolean;
      shKeys?: string[];
      prKeys?: string[];
      /** Email validators in order, with their keys. None by default. */
      validators?: { id: string; keys: string[] }[];
    } = {}
  ) {
    const sql = await db();
    await sql`DELETE FROM api_keys`; // fresh key health for every test
    await saveSettings(USER, {
      general: { stopWhen: (opts.stopWhen as any) ?? 'email_and_phone', publicUrl: opts.publicUrl ?? '' },
      providers: [
        {
          id: 'signalhire',
          enabled: true,
          options: { useWaterfall: true, timeoutSec: 30 },
          keys: (opts.shKeys ?? ['SH-key-0001']).map((k, i) => ({ label: `SH ${i + 1}`, apiKey: k })),
        },
        {
          id: 'prospeo',
          enabled: opts.prospeoEnabled ?? true,
          options: { revealMobile: true },
          keys: (opts.prKeys ?? ['PR-key-0001']).map((k, i) => ({ label: `PR ${i + 1}`, apiKey: k })),
        },
      ],
      validators: (opts.validators ?? []).map((v) => ({
        id: v.id,
        enabled: true,
        keys: v.keys.map((k, i) => ({ label: `${v.id} ${i + 1}`, apiKey: k })),
      })),
    });
  }

  beforeAll(async () => {
    const sql = await db();
    await sql`TRUNCATE settings, user_settings, sessions, users, integration_keys, searches, provider_results, api_keys RESTART IDENTITY CASCADE`;
    const [u] = await sql`
      INSERT INTO users (email, name, password_hash, role, status) VALUES ('engine@test.local', 'Engine', 'x', 'admin', 'approved')
      RETURNING id`;
    USER.id = u.id;
  });
  beforeEach(() => vi.unstubAllGlobals());
  afterAll(async () => {
    vi.unstubAllGlobals();
    await closeDb();
  });

  it('stops after the first provider when email + phone are found', async () => {
    await configure();
    mockFetch({ signalhire: () => json(200, shSuccess([EMAIL, PHONE])) });
    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/jane');
    await advance(id);
    const s = (await getSearch(USER.id, id))!;
    expect(calls).toHaveLength(1);
    expect(s.status).toBe('done');
    expect(s.full_name).toBe('Jane');
    expect(s.providers!.map((p) => p.status)).toEqual(['found', 'skipped']);
    expect(s.finished_at).not.toBeNull();
  });

  it('falls through to Prospeo for the missing phone and merges sources', async () => {
    await configure();
    mockFetch({
      signalhire: () => json(200, shSuccess([EMAIL])),
      prospeo: () => json(200, { error: false, person: { email: { email: 'jane@acme.com', status: 'VERIFIED' }, mobile: { mobile: '+14155550100', status: 'VERIFIED' } } }),
    });
    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/jane');
    await advance(id);
    const s = (await getSearch(USER.id, id))!;
    expect(calls.map((c) => new URL(c.url).hostname)).toEqual(['www.signalhire.com', 'api.prospeo.io']);
    expect(calls[1].body.enrich_mobile).toBe(true);
    expect(s.emails).toEqual([{ value: 'jane@acme.com', type: 'work', verified: true, sources: ['SignalHire', 'Prospeo'] }]);
    expect(s.phones[0].value).toBe('+14155550100');
  });

  it('records provider errors and keeps going', async () => {
    await configure();
    mockFetch({
      signalhire: () => json(401, { error: 'bad key' }),
      prospeo: () => json(400, { error: true, error_code: 'NO_MATCH' }),
    });
    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/nobody');
    await advance(id);
    const s = (await getSearch(USER.id, id))!;
    expect(s.status).toBe('error');
    expect(s.providers!.map((p) => p.status)).toEqual(['error', 'not_found']);
    expect(s.providers![0].message).toMatch(/INVALID_API_KEY/);
  });

  it('waterfall callback: waits, then resumes with the next provider', async () => {
    await configure({ publicUrl: PUBLIC });
    mockFetch({
      signalhire: () => json(201, { requestId: 99 }),
      prospeo: () => json(200, { error: false, person: { mobile: { mobile: '+14155550100', status: 'VERIFIED' } } }),
    });
    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/jane');
    await advance(id);

    let s = (await getSearch(USER.id, id))!;
    expect(s.status).toBe('running');
    expect(s.providers!.map((p) => p.status)).toEqual(['waiting', 'pending']);
    const cb: string = calls[0].body.callbackUrl;
    expect(cb).toMatch(new RegExp(`^${PUBLIC}/api/callbacks/signalhire/[0-9a-f]{36}$`));
    const token = cb.split('/').pop()!;

    expect(await handleCallback('signalhire', 'f'.repeat(36), [])).toEqual({ ok: false });
    expect(await handleCallback('prospeo', token, [])).toEqual({ ok: false });

    const r = await handleCallback('signalhire', token, shSuccess([EMAIL]));
    expect(r).toEqual({ ok: true, resume: id });
    // Duplicate delivery is acknowledged but ignored.
    expect(await handleCallback('signalhire', token, shSuccess([EMAIL]))).toEqual({ ok: true });

    await advance(id);
    s = (await getSearch(USER.id, id))!;
    expect(s.status).toBe('done');
    expect(s.providers!.map((p) => p.status)).toEqual(['found', 'found']);
    expect(calls.at(-1)!.body.enrich_mobile).toBe(true);
    expect(s.emails[0].value).toBe('jane@acme.com');
    expect(s.phones[0].value).toBe('+14155550100');
  });

  it('callback that arrives before the 201 response is handled', async () => {
    await configure({ publicUrl: PUBLIC, prospeoEnabled: false });
    let early: Promise<unknown> | undefined;
    mockFetch({
      signalhire: (body) => {
        early = handleCallback('signalhire', body.callbackUrl.split('/').pop(), shSuccess([EMAIL, PHONE]));
        return json(201, { requestId: 1 });
      },
    });
    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/jane');
    // Make sure the early callback is stored before lookup() returns.
    const orig = globalThis.fetch;
    vi.stubGlobal('fetch', async (...a: Parameters<typeof fetch>) => {
      const res = await orig(...a);
      await early;
      return res;
    });
    await advance(id);
    const s = (await getSearch(USER.id, id))!;
    expect(s.status).toBe('done');
    expect(s.providers!.map((p) => p.status)).toEqual(['found']);
  });

  it('times out an overdue callback, moves on, and still saves a late result', async () => {
    await configure({ publicUrl: PUBLIC });
    mockFetch({
      signalhire: () => json(201, { requestId: 5 }),
      prospeo: () => json(400, { error: true, error_code: 'NO_MATCH' }),
    });
    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/late');
    await advance(id);
    const token = calls[0].body.callbackUrl.split('/').pop();

    const sql = await db();
    await sql`UPDATE provider_results SET deadline_at = now() - interval '1 second' WHERE search_id = ${id} AND status = 'waiting'`;
    expect(await reconcile(id)).toEqual([id]);
    await advance(id);
    let s = (await getSearch(USER.id, id))!;
    expect(s.providers!.map((p) => p.status)).toEqual(['timeout', 'not_found']);
    expect(s.status).toBe('error');

    expect(await handleCallback('signalhire', token, shSuccess([EMAIL]))).toEqual({ ok: true, resume: id });
    s = (await getSearch(USER.id, id))!;
    expect(s.providers![0].status).toBe('found');
    expect(s.providers![0].message).toMatch(/after the wait time/);
    expect(s.status).toBe('done');
    expect(s.emails[0].value).toBe('jane@acme.com');
  });

  it('concurrent advance() calls run each provider exactly once', async () => {
    await configure();
    mockFetch({
      signalhire: () => json(200, shSuccess([EMAIL])),
      prospeo: () => json(200, { error: false, person: { mobile: { mobile: '+1999', status: 'VERIFIED' } } }),
    });
    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/race');
    await Promise.all([advance(id), advance(id), advance(id)]);
    // A losing call returns while another is mid-step; one more pass finishes any remaining work.
    for (const sid of await reconcile(id)) await advance(sid);
    const s = (await getSearch(USER.id, id))!;
    expect(calls).toHaveLength(2);
    expect(s.status).toBe('done');
  });

  it('reconcile marks long-running (killed) steps as interrupted and resumes', async () => {
    await configure({ prospeoEnabled: true });
    mockFetch({ prospeo: () => json(200, { error: false, person: { email: { email: 'p@x.io' }, mobile: { mobile: '+1888' } } }) });
    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/killed');
    const sql = await db();
    await sql`UPDATE provider_results SET status = 'running', started_at = now() - interval '10 minutes' WHERE search_id = ${id} AND provider = 'signalhire'`;
    expect(await reconcile(id)).toEqual([id]);
    await advance(id);
    const s = (await getSearch(USER.id, id))!;
    expect(s.providers!.map((p) => p.status)).toEqual(['error', 'found']);
    expect(s.status).toBe('done');
  });

  it('history search and paging', async () => {
    const all = await listSearches(USER.id, { limit: 100 });
    expect(all.total).toBeGreaterThanOrEqual(8);
    const found = await listSearches(USER.id, { q: 'late' });
    expect(found.rows.map((r) => r.linkedin_url)).toEqual(['https://www.linkedin.com/in/late']);
    expect((await listSearches(USER.id, { q: '100%' })).total).toBe(0);
    const page = await listSearches(USER.id, { limit: 2, offset: 1 });
    expect(page.rows).toHaveLength(2);
    expect(page.rows[0].id).toBe(all.rows[1].id);
  });

  // ---------------------------------------------------------------- multiple API keys

  it('fails over to the next key when one is out of credits, and demotes the empty key', async () => {
    await configure({ shKeys: ['SH-empty-0001', 'SH-good-0002'], prospeoEnabled: false });
    mockFetch({
      signalhire: (_b, key) => (key === 'SH-empty-0001' ? json(402, {}) : json(200, shSuccess([EMAIL, PHONE]))),
    });
    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/failover');
    await advance(id);
    const s = (await getSearch(USER.id, id))!;
    expect(calls.map((c) => c.key)).toEqual(['SH-empty-0001', 'SH-good-0002']);
    expect(s.status).toBe('done');
    expect(s.providers![0]).toMatchObject({ status: 'found', api_key_label: 'SH 2' });
    expect(s.providers![0].message).toMatch(/SH 1: NO_CREDITS → switched key/);

    const { listKeys } = await import('@/lib/keys');
    const keys = await listKeys(USER.id);
    expect(keys.find((k) => k.api_key === 'SH-empty-0001')).toMatchObject({ credits: 0, last_error_code: 'NO_CREDITS' });
    expect(keys.find((k) => k.api_key === 'SH-good-0002')).toMatchObject({ last_error_code: null });

    // Next search starts with the healthy key — no wasted call on the empty one.
    const id2 = await createSearch(USER.id, 'https://www.linkedin.com/in/failover-2');
    await advance(id2);
    expect(calls.slice(2).map((c) => c.key)).toEqual(['SH-good-0002']);
  });

  it('reports when every key fails, and does not fail over on non-key errors', async () => {
    await configure({ shKeys: ['SH-bad-00001', 'SH-bad-00002'], prospeoEnabled: false });
    mockFetch({ signalhire: () => json(401, {}) });
    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/allbad');
    await advance(id);
    let s = (await getSearch(USER.id, id))!;
    expect(calls).toHaveLength(2);
    expect(s.status).toBe('error');
    expect(s.providers![0].message).toMatch(/All 2 keys failed \(SH 1: INVALID_API_KEY, SH 2: INVALID_API_KEY\)/);

    // "Profile not found" is an answer, not a key problem: only the first key is used.
    await configure({ shKeys: ['SH-a-0000001', 'SH-b-0000002'], prospeoEnabled: false });
    mockFetch({ signalhire: () => json(200, [{ item: 'u', status: 'failed' }]) });
    const id2 = await createSearch(USER.id, 'https://www.linkedin.com/in/nobody-2');
    await advance(id2);
    s = (await getSearch(USER.id, id2))!;
    expect(calls.map((c) => c.key)).toEqual(['SH-a-0000001']);
    expect(s.status).toBe('not_found');
  });

  it('skips disabled keys and providers without an enabled key', async () => {
    const { publicSettings } = await import('@/lib/settings');
    await configure({ shKeys: ['SH-off-00001', 'SH-on-000002'] });
    const ps = await publicSettings(USER);
    const sh = ps.providers.find((p) => p.id === 'signalhire')!;
    const pr = ps.providers.find((p) => p.id === 'prospeo')!;
    await saveSettings(USER, {
      providers: [
        { id: 'signalhire', enabled: true, keys: [{ id: sh.keys[0].id, label: 'Off', enabled: false }, { id: sh.keys[1].id, label: 'On' }] },
        { id: 'prospeo', enabled: true, keys: [{ id: pr.keys[0].id, label: 'PR', enabled: false }] },
      ],
    });
    mockFetch({ signalhire: () => json(200, shSuccess([EMAIL])) });
    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/disabled-keys');
    await advance(id);
    const s = (await getSearch(USER.id, id))!;
    expect(calls.map((c) => c.key)).toEqual(['SH-on-000002']);
    expect(s.providers!.map((p) => p.provider)).toEqual(['signalhire']); // prospeo had no enabled key
  });

  it('saves the key list: add, rename, reorder, delete, reject duplicates, never expose raw keys', async () => {
    const { publicSettings } = await import('@/lib/settings');
    await configure({ shKeys: ['SH-one-00001', 'SH-two-00002'] });
    let sh = (await publicSettings(USER)).providers.find((p) => p.id === 'signalhire')!;
    expect(sh.keys.map((k) => [k.label, k.preview])).toEqual([['SH 1', '••••0001'], ['SH 2', '••••0002']]);

    // reorder + rename, delete key one, add a new key with a blank label
    await saveSettings(USER, {
      providers: [
        { id: 'signalhire', keys: [{ id: sh.keys[1].id, label: 'Team B' }, { label: '', apiKey: '  SH-three-0003 ' }] },
      ],
    });
    const all = await publicSettings(USER);
    sh = all.providers.find((p) => p.id === 'signalhire')!;
    expect(sh.keys.map((k) => [k.label, k.preview, k.enabled])).toEqual([['Team B', '••••0002', true], ['Key 2', '••••0003', true]]);
    // prospeo omitted from the list -> its keys and position are kept
    expect(all.providers.find((p) => p.id === 'prospeo')!.keys).toHaveLength(1);

    await expect(
      saveSettings(USER, { providers: [{ id: 'signalhire', keys: [{ id: sh.keys[0].id }, { apiKey: 'SH-two-00002' }] }] })
    ).rejects.toThrow(/already added/);
    await expect(
      saveSettings(USER, { providers: [{ id: 'signalhire', keys: [{ apiKey: 'dup-key-0001' }, { apiKey: 'dup-key-0001' }] }] })
    ).rejects.toThrow(/already added/);
    // a failed save changes nothing
    expect((await publicSettings(USER)).providers.find((p) => p.id === 'signalhire')!.keys).toHaveLength(2);

    const blob = JSON.stringify(await publicSettings(USER));
    expect(blob).not.toContain('SH-two-00002');
    expect(blob).not.toContain('SH-three-0003');
    expect(blob).not.toContain('PR-key-0001');
  });

  it('migrates a single key saved by the previous version', async () => {
    const sql = await db();
    await sql`DELETE FROM api_keys`;
    await sql`
      INSERT INTO settings (key, value) VALUES ('providers', ${[{ id: 'prospeo', enabled: true, apiKey: 'legacy-key-123', options: {} }] as any}::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
    await closeDb(); // next db() call re-runs the schema/migration like a cold start
    // Keys migrated from the old setting have no owner yet; the first admin account claims them (see auth.test.ts).
    const keys = await (await db())`SELECT provider, label, api_key FROM api_keys WHERE user_id IS NULL`;
    expect(keys.map((k) => [k.provider, k.label, k.api_key])).toEqual([['prospeo', 'Key 1', 'legacy-key-123']]);
    const [row] = await (await db())`SELECT value FROM settings WHERE key = 'providers'`;
    expect(JSON.stringify(row.value)).not.toContain('legacy-key-123');
  });

  it('Apify: async run, webhook callback reads the dataset, then done', async () => {
    const sql = await db();
    await configure({ publicUrl: PUBLIC, prospeoEnabled: false });
    await saveSettings(USER, {
      providers: [
        { id: 'signalhire', enabled: false },
        { id: 'prospeo', enabled: false },
        { id: 'apify', enabled: true, options: { timeoutSec: 60 }, keys: [{ label: 'AP', apiKey: 'apify_api_0001' }] },
      ],
    });
    mockFetch({
      apify: (body) =>
        body ? json(201, { data: { id: 'run1', status: 'READY', defaultDatasetId: 'ds1' } })
          : json(200, [{ fullName: 'Jane Doe', email: 'jane@gmail.com', mobileNumber: '+1 555 0100' }]),
    });

    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/jane');
    await advance(id);
    let s = (await getSearch(USER.id, id))!;
    expect(s.providers!.map((p) => [p.provider, p.status])).toEqual([['apify', 'waiting']]);
    const webhooks = JSON.parse(Buffer.from(new URL(calls[0].url).searchParams.get('webhooks')!, 'base64').toString());
    const cbUrl: string = webhooks[0].requestUrl;
    expect(cbUrl.startsWith(`${PUBLIC}/api/callbacks/apify/`)).toBe(true);
    expect(calls[0].key).toBe('Bearer apify_api_0001');

    const token = cbUrl.split('/').pop()!;
    const r = await handleCallback('apify', token, { eventType: 'ACTOR.RUN.SUCCEEDED', resource: { id: 'run1', defaultDatasetId: 'ds1' } });
    expect(r).toEqual({ ok: true, resume: id });
    expect(calls.at(-1)!.url).toMatch(/\/datasets\/ds1\/items/);
    expect(calls.at(-1)!.key).toBe('Bearer apify_api_0001');
    await advance(id);
    s = (await getSearch(USER.id, id))!;
    expect(s.status).toBe('done');
    expect(s.full_name).toBe('Jane Doe');
    expect(s.emails.map((e) => [e.value, e.sources])).toEqual([['jane@gmail.com', ['Apify']]]);
    expect(s.phones.map((e) => e.value)).toEqual(['+1 555 0100']);
    const [row] = await sql`SELECT status, api_key_label FROM provider_results WHERE search_id = ${id}`;
    expect(row).toEqual({ status: 'found', api_key_label: 'AP' });
  });

  // ------------------------------------------------------------------ email validation

  const bz = (internal: string, classification = internal === 'verified' ? 'valid' : 'invalid') =>
    json(200, { score: classification === 'valid' ? 97 : 3, classification, metadata: { internal_classification: internal } });
  const prospeoEmail = (email: string) => () => json(200, { error: false, person: { email: { email, status: 'VERIFIED' } } });

  it('validates found emails: an invalid email is kept, marked, and does not stop the waterfall', async () => {
    await configure({ stopWhen: 'email', validators: [{ id: 'bouncezero', keys: ['bz_live_0001'] }] });
    mockFetch({
      signalhire: () => json(200, shSuccess([EMAIL])),
      prospeo: prospeoEmail('jane.doe@acme.com'),
      bouncezero: (body) => bz(body.email === 'jane@acme.com' ? 'invalid' : 'verified'),
    });
    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/jane');
    await advance(id);
    const s = (await getSearch(USER.id, id))!;
    expect(calls.map((c) => new URL(c.url).hostname)).toEqual(['www.signalhire.com', 'api.bouncezero.io', 'api.prospeo.io', 'api.bouncezero.io']);
    expect(s.status).toBe('done');
    expect(s.providers!.map((p) => p.status)).toEqual(['found', 'found']);
    expect(s.emails.map((e) => [e.value, e.validation?.status, e.validation?.by])).toEqual([
      ['jane.doe@acme.com', 'valid', 'bouncezero'],
      ['jane@acme.com', 'invalid', 'bouncezero'],
    ]);
    expect(s.emails[0].validation?.score).toBe(97);
    expect(s.providers![0].emails[0].validation?.status).toBe('invalid');

    const sql = await db();
    const [row] = await sql`SELECT validating_at, validation_raw FROM searches WHERE id = ${id}`;
    expect(row.validating_at).toBeNull();
    expect(Object.keys(row.validation_raw).sort()).toEqual(['jane.doe@acme.com', 'jane@acme.com']);
  });

  it('only invalid emails and no phone: the search is not a success', async () => {
    await configure({ stopWhen: 'email', prospeoEnabled: false, validators: [{ id: 'bouncezero', keys: ['bz_live_0001'] }] });
    mockFetch({ signalhire: () => json(200, shSuccess([EMAIL])), bouncezero: () => bz('invalid') });
    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/jane');
    await advance(id);
    const s = (await getSearch(USER.id, id))!;
    expect(s.status).toBe('not_found');
    expect(s.emails).toHaveLength(1);
  });

  it('falls back to the next validator when one is out of quota, and checks a repeated email once', async () => {
    await configure({
      validators: [
        { id: 'emailvalidation', keys: ['EV-key-0001'] },
        { id: 'bouncezero', keys: ['bz_live_0001'] },
      ],
    });
    mockFetch({
      signalhire: () => json(200, shSuccess([EMAIL])),
      prospeo: () => json(200, { error: false, person: { email: { email: 'JANE@acme.com', status: 'VERIFIED' }, mobile: { mobile: '+14155550100', status: 'VERIFIED' } } }),
      emailvalidation: () => json(429, { message: 'used', error: { code: 'quota_exceeded' } }),
      bouncezero: () => bz('verified'),
    });
    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/jane');
    await advance(id);
    const s = (await getSearch(USER.id, id))!;
    expect(s.status).toBe('done');
    expect(calls.filter((c) => c.url.includes('emailvalidation.io'))).toHaveLength(1);
    expect(calls.filter((c) => c.url.includes('bouncezero'))).toHaveLength(1);
    expect(s.emails).toHaveLength(1);
    expect(s.emails[0].validation).toMatchObject({ status: 'valid', by: 'bouncezero' });
    expect(s.providers!.map((p) => p.emails[0]?.validation?.status)).toEqual(['valid', 'valid']);

    const sql = await db();
    const [ev] = await sql`SELECT last_error_code, credits FROM api_keys WHERE provider = 'emailvalidation'`;
    expect(ev).toMatchObject({ last_error_code: 'NO_CREDITS', credits: 0 });
  });

  it('marks an email unknown when no validator can answer, and it still counts', async () => {
    await configure({ stopWhen: 'email', validators: [{ id: 'emailvalidation', keys: ['EV-key-0001'] }] });
    mockFetch({
      signalhire: () => json(200, shSuccess([EMAIL])),
      emailvalidation: () => json(200, { status: 'unknown', state: 'unknown', reason: 'timeout' }),
    });
    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/jane');
    await advance(id);
    const s = (await getSearch(USER.id, id))!;
    expect(s.status).toBe('done');
    expect(s.providers!.map((p) => p.status)).toEqual(['found', 'skipped']);
    expect(s.emails[0].validation).toMatchObject({ status: 'unknown', by: 'emailvalidation', detail: 'timeout' });
  });

  it('a running validation blocks other advance() calls until it is stale', async () => {
    await configure({ validators: [{ id: 'bouncezero', keys: ['bz_live_0001'] }] });
    mockFetch({ signalhire: () => json(200, shSuccess([EMAIL, PHONE])), bouncezero: () => bz('verified') });
    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/jane');
    const sql = await db();
    await sql`UPDATE searches SET validating_at = now() WHERE id = ${id}`;
    await advance(id);
    expect(calls).toHaveLength(0);
    expect(await reconcile(id)).toEqual([]);

    await sql`UPDATE searches SET validating_at = now() - interval '1 hour' WHERE id = ${id}`;
    expect(await reconcile(id)).toEqual([id]);
    await advance(id);
    const s = (await getSearch(USER.id, id))!;
    expect(s.status).toBe('done');
    expect(s.emails[0].validation?.status).toBe('valid');
  });

  it('validates the emails of a late result on a finished search', async () => {
    await configure({ publicUrl: PUBLIC, prospeoEnabled: false, validators: [{ id: 'bouncezero', keys: ['bz_live_0001'] }] });
    mockFetch({ signalhire: () => json(201, { requestId: 7 }), bouncezero: () => bz('verified') });
    const id = await createSearch(USER.id, 'https://www.linkedin.com/in/late-valid');
    await advance(id);
    const token = calls[0].body.callbackUrl.split('/').pop();
    const sql = await db();
    await sql`UPDATE provider_results SET deadline_at = now() - interval '1 second' WHERE search_id = ${id} AND status = 'waiting'`;
    await reconcile(id);
    await advance(id);
    expect((await getSearch(USER.id, id))!.status).toBe('error');

    expect(await handleCallback('signalhire', token, shSuccess([EMAIL]))).toEqual({ ok: true, resume: id });
    await advance(id);
    const s = (await getSearch(USER.id, id))!;
    expect(s.status).toBe('done');
    expect(s.emails[0].validation?.status).toBe('valid');
  });
});
