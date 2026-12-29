'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { User } from '@/lib/auth';
import type { UserListItem } from '@/lib/users';
import { api } from './client';
import PageHeader from './PageHeader';

const STATUS_LABEL: Record<User['status'], string> = { pending: 'Waiting for approval', approved: 'Authorized', disabled: 'Disabled' };
const STATUS_CHIP: Record<User['status'], string> = { pending: 'warn', approved: 'ok', disabled: 'err' };

const fmt = (d: string | null) => (d ? new Date(d).toLocaleDateString() : '—');

export default function AdminUsersView({ currentUserId }: { currentUserId: number }) {
  const [users, setUsers] = useState<UserListItem[] | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api<UserListItem[]>('/api/admin/users').then(setUsers, (e) => setError(e.message));
  }, []);

  async function run(id: number, action: () => Promise<void>) {
    setBusyId(id);
    setError('');
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed.');
    } finally {
      setBusyId(null);
    }
  }

  const update = (u: User, body: Partial<Pick<User, 'status' | 'role'>>) =>
    run(u.id, async () => {
      const next = await api<User>(`/api/admin/users/${u.id}`, { method: 'PATCH', body });
      setUsers((list) => list?.map((x) => (x.id === next.id ? { ...x, ...next } : x)) ?? null);
    });

  const remove = (u: User) => {
    if (!window.confirm(`Delete ${u.email}? Their API keys, settings, search history and integration keys are deleted too. This can't be undone.`)) return;
    void run(u.id, async () => {
      await api(`/api/admin/users/${u.id}`, { method: 'DELETE' });
      setUsers((list) => list?.filter((x) => x.id !== u.id) ?? null);
    });
  };

  const pending = users?.filter((u) => u.status === 'pending').length ?? 0;

  return (
    <>
      <PageHeader title="Users">
        <p>
          People who register can't use Contact Finder until you authorize them. Users add their own provider API keys in
          Settings, and you can manage the keys of every user from here. Each user only sees their own searches.
        </p>
      </PageHeader>
      {error && <p className="error" role="alert">{error}</p>}
      {pending > 0 && <p className="hint">{pending === 1 ? '1 account is' : `${pending} accounts are`} waiting for approval.</p>}

      {users === null ? (
        !error && <p className="muted">Loading…</p>
      ) : (
        <div className="table-wrap">
          <table className="history users">
            <thead>
              <tr>
                <th>User</th>
                <th>Status</th>
                <th>Role</th>
                <th>API keys</th>
                <th>Registered</th>
                <th>Last sign-in</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {users.map((u) => {
                const self = u.id === currentUserId;
                const busy = busyId === u.id;
                return (
                  <tr key={u.id}>
                    <td>
                      <div className="who">{u.name}{self && <span className="muted"> (you)</span>}</div>
                      <div className="slug">{u.email}</div>
                    </td>
                    <td><span className={`chip ${STATUS_CHIP[u.status]}`}>{STATUS_LABEL[u.status]}</span></td>
                    <td>{u.role === 'admin' ? 'Admin' : 'User'}</td>
                    <td>
                      <div className="slug">{u.provider_keys} provider</div>
                      <div className="slug">{u.integration_keys} integration</div>
                      <Link href={self ? '/settings' : `/admin/users/${u.id}`} aria-label={`Manage API keys of ${u.name}`}>Manage keys</Link>
                    </td>
                    <td className="date">{fmt(u.created_at)}</td>
                    <td className="date">{fmt(u.last_login_at)}</td>
                    <td>
                      {!self && (
                        <div className="user-actions">
                          {u.status !== 'approved' && (
                            <button className="btn small primary" disabled={busy} onClick={() => update(u, { status: 'approved' })}>
                              Authorize
                            </button>
                          )}
                          {u.status === 'approved' && (
                            <button className="btn small" disabled={busy} onClick={() => update(u, { role: u.role === 'admin' ? 'user' : 'admin' })}>
                              {u.role === 'admin' ? 'Remove admin' : 'Make admin'}
                            </button>
                          )}
                          {u.status !== 'disabled' && (
                            <button
                              className="btn small"
                              disabled={busy}
                              onClick={() => update(u, u.role === 'admin' ? { status: 'disabled', role: 'user' } : { status: 'disabled' })}
                            >
                              {u.status === 'pending' ? 'Reject' : 'Disable'}
                            </button>
                          )}
                          <button className="btn small danger" disabled={busy} onClick={() => remove(u)}>Delete</button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
