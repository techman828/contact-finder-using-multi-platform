/**
 * Accounts, admin approval and per-user data against a real Postgres. Set TEST_DATABASE_URL to run.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('accounts and authorization (postgres)', async () => {
  process.env.DATABASE_URL = url;
  delete process.env.ADMIN_EMAIL;
  const { db, closeDb } = await import('@/lib/db');
  const auth = await import('@/lib/auth');
  const { updateUser, deleteUser, listUsers } = await import('@/lib/users');
  const { saveSettings, publicSettings } = await import('@/lib/settings');
  const { createSearch } = await import('@/lib/waterfall');
  const { getSearch, listSearches } = await import('@/lib/searches');
  const { getKey, listKeys } = await import('@/lib/keys');
  const { createIntegrationKey, requireIntegrationKey, getIntegrationKeySecret, listIntegrationKeys, revokeIntegrationKey } =
    await import('@/lib/integration-keys');

  /** A request carrying a session cookie for `userId`. */
  async function req(userId: number, init: RequestInit & { origin?: string } = {}) {
    const { token } = await auth.createSession(userId);
    const headers = new Headers(init.headers);
    headers.set('cookie', `other=1; ${auth.SESSION_COOKIE}=${token}`);
    headers.set('host', 'app.example.com');
    if (init.origin) headers.set('origin', init.origin);
    return new Request('https://app.example.com/api/x', { ...init, headers });
  }
  const status = (p: Promise<unknown>) => p.then(() => 200, (e) => e.status as number);

  let admin: Awaited<ReturnType<typeof auth.registerUser>>;
  let bob: typeof admin;

  beforeAll(async () => {
    const sql = await db();
    await sql`TRUNCATE settings, user_settings, sessions, users, integration_keys, searches, provider_results, api_keys RESTART IDENTITY CASCADE`;
    // Data saved before accounts existed.
    await sql`INSERT INTO api_keys (provider, label, api_key) VALUES ('prospeo', 'Old key', 'legacy-prospeo-1')`;
    await sql`INSERT INTO searches (linkedin_url, status, stop_when) VALUES ('https://www.linkedin.com/in/old', 'done', 'email')`;
    await sql`INSERT INTO settings (key, value) VALUES ('general', ${{ stopWhen: 'never', publicUrl: '' } as any}::jsonb)`;
  });
  afterAll(() => closeDb());

  it('the first account becomes an approved admin and takes over existing data', async () => {
    admin = await auth.registerUser({ email: ' Admin@Example.com ', name: 'Ada', password: 'correct-horse' });
    expect(admin).toMatchObject({ email: 'admin@example.com', role: 'admin', status: 'approved' });
    expect((await listKeys(admin.id)).map((k) => k.api_key)).toEqual(['legacy-prospeo-1']);
    expect((await listSearches(admin.id)).total).toBe(1);
    expect((await publicSettings(admin)).general.stopWhen).toBe('never');
  });

  it('later accounts wait for approval and cannot use the app', async () => {
    bob = await auth.registerUser({ email: 'bob@example.com', name: 'Bob', password: 'bobs-password' });
    expect(bob).toMatchObject({ role: 'user', status: 'pending' });
    expect(await status(auth.requireUser(await req(bob.id)))).toBe(403);
    expect(await status(auth.requireSession(await req(bob.id)))).toBe(200);
    expect((await listUsers()).map((u) => u.email)).toEqual(['bob@example.com', 'admin@example.com']); // pending first
  });

  it('rejects bad registrations and wrong passwords', async () => {
    expect(await status(auth.registerUser({ email: 'BOB@example.com', name: 'B2', password: 'whatever1' }))).toBe(409);
    expect(await status(auth.registerUser({ email: 'not-an-email', name: 'X', password: 'whatever1' }))).toBe(400);
    expect(await status(auth.registerUser({ email: 'c@example.com', name: 'C', password: 'short' }))).toBe(400);
    expect(await status(auth.login('bob@example.com', 'nope'))).toBe(401);
    expect(await status(auth.login('nobody@example.com', 'nope'))).toBe(401);
    expect(await auth.login('BOB@example.com', 'bobs-password')).toMatchObject({ id: bob.id });
  });

  it('sessions: unknown/expired tokens and cross-site requests are rejected', async () => {
    expect(await status(auth.requireUser(new Request('https://app.example.com/', { headers: { cookie: `${auth.SESSION_COOKIE}=nope` } })))).toBe(401);
    const sql = await db();
    const { token } = await auth.createSession(admin.id);
    await sql`UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = ${admin.id}`;
    expect(await auth.userForSession(token)).toBeNull();
    expect(await status(auth.requireUser(await req(admin.id, { method: 'POST', origin: 'https://evil.example' })))).toBe(403);
    expect(await status(auth.requireUser(await req(admin.id, { method: 'POST', origin: 'https://app.example.com' })))).toBe(200);
  });

  it('only admins manage users, and an admin cannot lock themselves out', async () => {
    expect(await status(auth.requireAdmin(await req(admin.id)))).toBe(200);
    expect(await status(updateUser(admin, admin.id, { status: 'disabled' }))).toBe(400);
    expect(await status(updateUser(admin, admin.id, { role: 'user' }))).toBe(400);
    expect(await status(deleteUser(admin, admin.id))).toBe(400);
    expect(await status(updateUser(admin, bob.id, { role: 'admin' }))).toBe(400); // not approved yet

    bob = await updateUser(admin, bob.id, { status: 'approved' });
    expect(bob.status).toBe('approved');
    expect(await status(auth.requireUser(await req(bob.id)))).toBe(200);
    expect(await status(auth.requireAdmin(await req(bob.id)))).toBe(403);
  });

  it('each user has their own API keys, settings and history', async () => {
    // Bob has no keys yet, so he can't search on the admin's keys.
    expect(await status(createSearch(bob.id, 'https://www.linkedin.com/in/x'))).toBe(400);

    await saveSettings(bob, {
      general: { stopWhen: 'email', publicUrl: 'https://hijack.example.com' },
      providers: [{ id: 'prospeo', enabled: true, keys: [{ label: 'Mine', apiKey: 'legacy-prospeo-1' }] }], // same key value is fine for another user
    });
    const bobSettings = await publicSettings(bob);
    expect(bobSettings.canEditPublicUrl).toBe(false);
    expect(bobSettings.general).toEqual({ stopWhen: 'email', publicUrl: '' }); // non-admins can't set the shared URL
    expect((await publicSettings(admin)).general.stopWhen).toBe('never');

    const bobKeys = await listKeys(bob.id);
    const adminKeys = await listKeys(admin.id);
    expect(bobKeys.map((k) => k.label)).toEqual(['Mine']);
    expect(adminKeys.map((k) => k.label)).toEqual(['Old key']);
    expect(await getKey(adminKeys[0].id, bob.id)).toBeNull();

    const id = await createSearch(bob.id, 'https://www.linkedin.com/in/bobs-search');
    expect(await getSearch(admin.id, id)).toBeNull();
    expect((await getSearch(bob.id, id))!.providers!.map((p) => p.provider)).toEqual(['prospeo']);
    expect((await listSearches(bob.id)).rows.map((r) => r.linkedin_url)).toEqual(['https://www.linkedin.com/in/bobs-search']);

    await saveSettings(admin, { general: { publicUrl: 'cf.example.com' } });
    expect((await publicSettings(bob)).publicUrl).toBe('https://cf.example.com');
  });

  it('an integration key can be viewed again by its owner only, until it is revoked', async () => {
    const { key, secret } = await createIntegrationKey(admin.id, 'Viewable');
    expect(key.viewable).toBe(true);
    expect(await getIntegrationKeySecret(admin.id, key.id)).toBe(secret);
    expect(await getIntegrationKeySecret(bob.id, key.id)).toBeNull();
    expect(JSON.stringify(await listIntegrationKeys(admin.id))).not.toContain(secret);

    expect((await revokeIntegrationKey(admin.id, key.id)).viewable).toBe(false);
    expect(await getIntegrationKeySecret(admin.id, key.id)).toBeNull();
    const sql = await db();
    const [row] = await sql`SELECT secret FROM integration_keys WHERE id = ${key.id}`;
    expect(row.secret).toBeNull();
  });

  it("admins manage any user's API keys; other users can't", async () => {
    const settingsRoute = await import('@/app/api/admin/users/[id]/settings/route');
    const keysRoute = await import('@/app/api/admin/users/[id]/integration-keys/route');
    const keyRoute = await import('@/app/api/admin/users/[id]/integration-keys/[keyId]/route');
    const ownKeyRoute = await import('@/app/api/integration-keys/[id]/route');
    const creditsRoute = await import('@/app/api/keys/[keyId]/credits/route');
    const { providerById } = await import('@/lib/providers');
    const ctx = <T extends object>(params: T) => ({ params: Promise.resolve(params) });
    const send = (userId: number, method: string, body?: unknown) => req(userId, { method, body: body === undefined ? undefined : JSON.stringify(body) });
    const bobId = { id: String(bob.id) };

    // A regular user is refused everywhere, even for their own account.
    for (const id of [String(admin.id), String(bob.id)]) {
      expect((await settingsRoute.GET(await req(bob.id), ctx({ id }))).status).toBe(403);
      expect((await settingsRoute.PUT(await send(bob.id, 'PUT', { providers: [] }), ctx({ id }))).status).toBe(403);
      expect((await keysRoute.GET(await req(bob.id), ctx({ id }))).status).toBe(403);
      expect((await keysRoute.POST(await send(bob.id, 'POST', { label: 'x' }), ctx({ id }))).status).toBe(403);
      expect((await keyRoute.DELETE(await req(bob.id, { method: 'DELETE' }), ctx({ id, keyId: '1' }))).status).toBe(403);
    }
    expect((await settingsRoute.GET(await req(admin.id), ctx({ id: '9999' }))).status).toBe(404);

    // Provider keys: the admin sees them masked, and adds one.
    const adminKeysBefore = await listKeys(admin.id);
    const res = await settingsRoute.GET(await req(admin.id), ctx(bobId));
    const text = await res.text();
    expect(text).not.toContain('legacy-prospeo-1');
    const loaded = JSON.parse(text);
    const [mine] = loaded.providers.find((p: any) => p.id === 'prospeo').keys;
    expect(mine).toMatchObject({ label: 'Mine', preview: '••••eo-1' });
    const put = await settingsRoute.PUT(
      await send(admin.id, 'PUT', {
        version: loaded.version,
        general: { publicUrl: 'https://not-from-here.example.com' },
        providers: [{ id: 'prospeo', enabled: true, keys: [{ id: mine.id, label: 'Mine' }, { label: 'From admin', apiKey: 'admin-added-key-1' }] }],
      }),
      ctx(bobId),
    );
    expect(put.status).toBe(200);
    expect((await listKeys(bob.id)).map((k) => k.label)).toEqual(['Mine', 'From admin']);
    expect(await listKeys(admin.id)).toEqual(adminKeysBefore);
    expect((await publicSettings(admin)).general.publicUrl).toBe('https://cf.example.com'); // shared URL untouched

    // Credit checks: an admin can check Bob's key, Bob can't check the admin's.
    const credits = vi.spyOn(providerById.prospeo, 'credits').mockResolvedValue({ credits: 42 });
    try {
      const check = async (as: number, keyId: number) => creditsRoute.POST(await req(as, { method: 'POST' }), ctx({ keyId: String(keyId) }));
      expect((await (await check(admin.id, mine.id)).json()).key).toMatchObject({ id: mine.id, credits: 42 });
      expect((await check(bob.id, adminKeysBefore[0].id)).status).toBe(404);
      expect(credits).toHaveBeenCalledTimes(1);
    } finally {
      credits.mockRestore();
    }

    // Integration keys: created for Bob and usable as Bob; the admin can't read them back, but can revoke them.
    expect((await keysRoute.POST(await send(admin.id, 'POST', { label: ' ' }), ctx(bobId))).status).toBe(400);
    const created = await keysRoute.POST(await send(admin.id, 'POST', { label: 'Set up by admin' }), ctx(bobId));
    expect(created.status).toBe(201);
    const { key, secret } = await created.json();
    const bearer = () => new Request('https://app.example.com/', { headers: { authorization: `Bearer ${secret}` } });
    expect(await requireIntegrationKey(bearer())).toEqual({ keyId: key.id, userId: bob.id });
    expect(await (await keysRoute.GET(await req(admin.id), ctx(bobId))).text()).not.toContain(secret);
    expect((await ownKeyRoute.GET(await req(admin.id), ctx({ id: String(key.id) }))).status).toBe(404);
    expect(await getIntegrationKeySecret(bob.id, key.id)).toBe(secret);
    expect((await listUsers()).find((u) => u.id === bob.id)).toMatchObject({ provider_keys: 2, integration_keys: 1 });

    const wrongOwner = await keyRoute.DELETE(await req(admin.id, { method: 'DELETE' }), ctx({ id: String(admin.id), keyId: String(key.id) }));
    expect(wrongOwner.status).toBe(404);
    expect((await keyRoute.DELETE(await req(admin.id, { method: 'DELETE' }), ctx({ ...bobId, keyId: String(key.id) }))).status).toBe(200);
    expect(await status(requireIntegrationKey(bearer()))).toBe(401);
    expect((await listUsers()).find((u) => u.id === bob.id)).toMatchObject({ provider_keys: 2, integration_keys: 0 });
  });

  it('a save based on outdated settings is refused, so it cannot delete keys someone else just added', async () => {
    const hunter = async () => (await listKeys(bob.id)).filter((k) => k.provider === 'hunter').map((k) => k.api_key);
    const bobsPage = await publicSettings(bob);
    const saved = await saveSettings({ id: bob.id, role: 'user' }, { version: bobsPage.version, providers: [{ id: 'hunter', keys: [{ apiKey: 'hunter-from-admin' }] }] });

    expect(await status(saveSettings(bob, { version: bobsPage.version, providers: [{ id: 'hunter', keys: [] }] }))).toBe(409);
    expect(await hunter()).toEqual(['hunter-from-admin']);

    // Key health changes don't count as an edit, and the version from a save is good for the next one.
    const { recordKeyCredits } = await import('@/lib/keys');
    await recordKeyCredits(saved.providers.find((p) => p.id === 'hunter')!.keys[0].id, 5);
    expect((await publicSettings(bob)).version).toBe(saved.version);
    expect(await status(saveSettings(bob, { version: saved.version, providers: [{ id: 'hunter', keys: [] }] }))).toBe(200);
    expect(await hunter()).toEqual([]);

    // Of two simultaneous saves based on the same version, one wins.
    const { version } = await publicSettings(bob);
    const results = await Promise.all(
      ['race-key-0001', 'race-key-0002'].map((apiKey) => status(saveSettings(bob, { version, providers: [{ id: 'hunter', keys: [{ apiKey }] }] }))),
    );
    expect(results.sort()).toEqual([200, 409]);
    expect(await hunter()).toHaveLength(1);
  });

  it('disables ContactOut keys with exactly 0 or 100 credits, and only those', async () => {
    const { recordKeyCredits, recordKeyError } = await import('@/lib/keys');
    const sql = await db();
    const enabledAfter = async (provider: string, record: (id: number) => Promise<unknown>, enabled = true) => {
      const [k] = await sql`
        INSERT INTO api_keys (user_id, provider, label, api_key, enabled) VALUES (${bob.id}, ${provider}, 'T', 'auto-disable-test', ${enabled}) RETURNING id`;
      await record(k.id);
      const after = (await getKey(k.id))!.enabled;
      await sql`DELETE FROM api_keys WHERE id = ${k.id}`;
      return after;
    };
    const credits = (n: number | null) => (id: number) => recordKeyCredits(id, n);

    expect(await enabledAfter('contactout', credits(0))).toBe(false);
    expect(await enabledAfter('contactout', credits(100))).toBe(false);
    expect(await enabledAfter('contactout', (id) => recordKeyError(id, 'NO_CREDITS'))).toBe(false);

    for (const n of [1, 99, 101, null]) expect(await enabledAfter('contactout', credits(n))).toBe(true);
    expect(await enabledAfter('contactout', (id) => recordKeyError(id, 'RATE_LIMITED'))).toBe(true);
    expect(await enabledAfter('contactout', credits(500), false)).toBe(false); // never switched back on
    expect(await enabledAfter('hunter', credits(0))).toBe(true);
    expect(await enabledAfter('hunter', credits(100))).toBe(true);
    expect(await enabledAfter('hunter', (id) => recordKeyError(id, 'NO_CREDITS'))).toBe(true);
  });

  it('integration keys stop working when the owner is disabled; deleting a user removes their data', async () => {
    const { secret } = await createIntegrationKey(bob.id, 'CRM');
    const bearer = new Request('https://app.example.com/', { headers: { authorization: `Bearer ${secret}` } });
    expect(await requireIntegrationKey(bearer)).toMatchObject({ userId: bob.id });

    const session = await req(bob.id);
    await updateUser(admin, bob.id, { status: 'disabled' });
    expect(await status(requireIntegrationKey(bearer))).toBe(403);
    expect(await status(auth.requireSession(session))).toBe(401); // disabling signs the user out

    await deleteUser(admin, bob.id);
    const sql = await db();
    const [{ n }] = await sql`
      SELECT (SELECT count(*) FROM api_keys WHERE user_id = ${bob.id}) + (SELECT count(*) FROM searches WHERE user_id = ${bob.id})
           + (SELECT count(*) FROM integration_keys WHERE user_id = ${bob.id}) + (SELECT count(*) FROM user_settings WHERE user_id = ${bob.id}) AS n`;
    expect(Number(n)).toBe(0);
  });

  it('ADMIN_EMAIL decides who becomes admin', async () => {
    process.env.ADMIN_EMAIL = 'boss@example.com';
    try {
      expect(await auth.registerUser({ email: 'early@example.com', name: 'E', password: 'password1' })).toMatchObject({ role: 'user', status: 'pending' });
      expect(await auth.registerUser({ email: 'boss@example.com', name: 'Boss', password: 'password1' })).toMatchObject({ role: 'admin', status: 'approved' });
    } finally {
      delete process.env.ADMIN_EMAIL;
    }
  });
});
