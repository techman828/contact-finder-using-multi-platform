/**
 * Accounts, admin approval and per-user data against a real Postgres. Set TEST_DATABASE_URL to run.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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
