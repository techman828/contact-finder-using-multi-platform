import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET as cron } from '@/app/api/cron/check-credits/route';
import { checkAllKeyCredits } from '@/lib/credit-check';
import { db } from '@/lib/db';
import { ProviderError } from '@/lib/http';
import { providerById } from '@/lib/providers';

vi.mock('@/lib/db', () => ({ db: vi.fn() }));

const key = (id: number, api_key: string) => ({ id, user_id: 1, provider: 'hunter', api_key, credits_checked_at: null });
const request = (auth?: string) => new Request('https://example.com/api/cron/check-credits', {
  headers: auth ? { Authorization: auth } : {},
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

describe('daily credit check endpoint', () => {
  it('refuses every request when CRON_SECRET is not set', async () => {
    vi.stubEnv('CRON_SECRET', '');
    expect((await cron(request('Bearer '))).status).toBe(401);
    expect(db).not.toHaveBeenCalled();
  });

  it('refuses a missing or wrong secret', async () => {
    vi.stubEnv('CRON_SECRET', 's3cret');
    expect((await cron(request())).status).toBe(401);
    expect((await cron(request('Bearer wrong'))).status).toBe(401);
    expect(db).not.toHaveBeenCalled();
  });

  it('runs the check with the right secret', async () => {
    vi.stubEnv('CRON_SECRET', 's3cret');
    const sql = vi.fn().mockResolvedValue([]);
    vi.mocked(db).mockResolvedValue(sql as never);
    const res = await cron(request('Bearer s3cret'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ checked: 0, failed: 0, remaining: 0 });
  });
});

describe('checkAllKeyCredits', () => {
  it('only selects keys of authorized users that are due', async () => {
    const sql = vi.fn().mockResolvedValue([]);
    vi.mocked(db).mockResolvedValue(sql as never);
    await checkAllKeyCredits();
    const query = sql.mock.calls[0][0].join('');
    expect(query).toContain("u.status = 'approved'");
    expect(query).toContain('credits_checked_at IS NULL OR k.credits_checked_at <');
    expect(sql.mock.calls[0]).toContainEqual(expect.arrayContaining(['hunter']));
  });

  it('stores credits, marks bad keys and keeps keys whose provider was unreachable', async () => {
    const sql = vi.fn().mockResolvedValueOnce([key(1, 'good'), key(2, 'empty'), key(3, 'down')]).mockResolvedValue([]);
    vi.mocked(db).mockResolvedValue(sql as never);
    vi.spyOn(providerById.hunter, 'credits').mockImplementation(async (apiKey: string) => {
      if (apiKey === 'empty') throw new ProviderError('NO_CREDITS', 'out');
      if (apiKey === 'down') throw new ProviderError('NETWORK_ERROR', 'down');
      return { credits: 42, plan: null, resetsAt: '2027-01-01T00:00:00.000Z' };
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await checkAllKeyCredits()).toEqual({ checked: 1, failed: 2, remaining: 0 });

    const updates = sql.mock.calls.slice(1).map((c) => ({ text: c[0].join('?'), values: c.slice(1) }));
    expect(updates).toHaveLength(2);
    const credits = updates.find((u) => u.text.includes('credits_checked_at = now()'))!;
    expect(credits.values).toEqual([42, '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', 42, 1]);
    const error = updates.find((u) => u.text.includes('last_error_code = ?'))!;
    expect(error.values).toEqual(['NO_CREDITS', 'NO_CREDITS', 'NO_CREDITS', 2]);
  });

  it('leaves keys for the next run once the time budget is spent', async () => {
    const sql = vi.fn().mockResolvedValueOnce([key(1, 'a'), key(2, 'b')]).mockResolvedValue([]);
    vi.mocked(db).mockResolvedValue(sql as never);
    const spy = vi.spyOn(providerById.hunter, 'credits');
    expect(await checkAllKeyCredits(Date.now() - 1)).toEqual({ checked: 0, failed: 0, remaining: 2 });
    expect(spy).not.toHaveBeenCalled();
  });
});
