import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET as poll } from '@/app/api/v1/email-searches/[id]/route';
import { GET as list } from '@/app/api/integration-keys/route';
import { db } from '@/lib/db';

vi.mock('@/lib/db', () => ({ db: vi.fn() }));

const key = `cf_${'a'.repeat(64)}`;
const request = (token?: string) => new Request('https://example.com', {
  headers: token ? { Authorization: `Bearer ${token}` } : {},
});
const context = { params: Promise.resolve({ id: '42' }) };

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

describe('integration API authorization', () => {
  it('requires the management token to list keys', async () => {
    vi.stubEnv('INTEGRATION_ADMIN_TOKEN', 'admin-secret');
    expect((await list(request(key))).status).toBe(401);
    expect(db).not.toHaveBeenCalled();
  });

  it('rejects an unknown or revoked key before loading a result', async () => {
    const sql = vi.fn().mockResolvedValue([]);
    vi.mocked(db).mockResolvedValue(sql as never);

    expect((await poll(request(key), context)).status).toBe(401);
    expect(sql).toHaveBeenCalledTimes(1);
    expect(sql.mock.calls[0][0].join('')).toContain('revoked_at IS NULL');
  });

  it('queries search results using both the search ID and the authenticated key ID', async () => {
    const sql = vi.fn().mockResolvedValueOnce([{ id: 7 }]).mockResolvedValueOnce([]);
    vi.mocked(db).mockResolvedValue(sql as never);

    expect((await poll(request(key), context)).status).toBe(404);
    expect(sql.mock.calls[1][0].join('')).toContain('integration_key_id');
    expect(sql.mock.calls[1].slice(1)).toEqual([42, 7]);
  });
});
