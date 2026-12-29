'use client';

import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import type { IntegrationKey } from '@/lib/integration-keys';
import { api } from './client';
import PageHeader from './PageHeader';

/** `managedUser`: set when an admin manages another user's keys. Existing keys then can't be shown, only revoked. */
export default function IntegrationKeysView({ managedUser }: { managedUser?: { id: number; name: string } }) {
  const endpoint = managedUser ? `/api/admin/users/${managedUser.id}/integration-keys` : '/api/integration-keys';
  const [keys, setKeys] = useState<IntegrationKey[] | null>(null);
  const [label, setLabel] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  /** Full keys fetched for display, by key id. */
  const [shown, setShown] = useState<Record<number, string>>({});
  const [copied, setCopied] = useState<number | null>(null);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Request failed.');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void run(async () => setKeys(await api<IntegrationKey[]>(endpoint)));
  }, [endpoint]);

  function create(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      const result = await api<{ key: IntegrationKey; secret: string }>(endpoint, {
        method: 'POST', body: { label },
      });
      setKeys((current) => [result.key, ...(current ?? [])]);
      setSecret(result.secret);
      setLabel('');
    });
  }

  async function fetchSecret(key: IntegrationKey) {
    if (shown[key.id]) return shown[key.id];
    const { secret } = await api<{ secret: string }>(`${endpoint}/${key.id}`);
    return secret;
  }

  function toggle(key: IntegrationKey) {
    if (shown[key.id]) {
      setShown(({ [key.id]: _, ...rest }) => rest);
      return;
    }
    void run(async () => {
      const secret = await fetchSecret(key);
      setShown((current) => ({ ...current, [key.id]: secret }));
    });
  }

  function copy(key: IntegrationKey) {
    void run(async () => {
      await navigator.clipboard.writeText(await fetchSecret(key));
      setCopied(key.id);
      setTimeout(() => setCopied((id) => id === key.id ? null : id), 1500);
    });
  }

  function revoke(key: IntegrationKey) {
    if (!window.confirm(`Revoke “${key.label}”? Requests using this key will be rejected.`)) return;
    void run(async () => {
      const updated = await api<IntegrationKey>(`${endpoint}/${key.id}`, { method: 'DELETE' });
      setKeys((current) => current?.map((item) => item.id === updated.id ? updated : item) ?? null);
      setShown(({ [key.id]: _, ...rest }) => rest);
    });
  }

  return (
    <>
      {managedUser ? (
        <>
          <h2 className="section-title">Integration keys</h2>
          <p className="muted">
            Keys that let {managedUser.name}&apos;s own platforms call the email finder API. Searches made with them use this
            user&apos;s provider API keys and appear in their search history.
          </p>
        </>
      ) : (
        <PageHeader title="API Keys">
          <p>
            Create keys so your own platforms can find emails from LinkedIn profile URLs. Searches made with your keys use the
            provider API keys you added in Settings, and appear in your search history.
          </p>
        </PageHeader>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {keys === null ? (
        !error && <p className="muted">Loading…</p>
      ) : (
        <>
          <section className="card">
            <h2>Create an API key</h2>
            <form className="integration-actions" onSubmit={create}>
              <input type="text" aria-label="Key label" placeholder="e.g. CRM integration" required maxLength={80}
                value={label} onChange={(e) => setLabel(e.target.value)} />
              <button className="btn primary" disabled={busy || !label.trim() || !!secret}>Create key</button>
            </form>
            {secret && (
              <div>
                <p>
                  {managedUser
                    ? `The new key is ready. Copy it now: only ${managedUser.name} can view it again later, on their API Keys page.`
                    : 'Your new key is ready. You can view or copy it again later from the list below.'}
                </p>
                <code className="webhook-url">{secret}</code>
                <p className="integration-actions">
                  <button type="button" className="btn" disabled={busy} onClick={() => void run(async () => {
                    await navigator.clipboard.writeText(secret);
                    setNotice('Key copied.');
                  })}>Copy key</button>
                  <button type="button" className="btn" onClick={() => { setSecret(''); setNotice(''); }}>Done</button>
                  <span role="status">{notice}</span>
                </p>
              </div>
            )}
          </section>
          <section className="card">
            <h2>{managedUser ? 'Existing keys' : 'Your integration keys'}</h2>
            {keys.length === 0 ? <p className="muted">No integration keys yet.</p> : (
              <ul className="key-list">
                {keys.map((key) => (
                  <li className="integration-key" key={key.id}>
                    <div>
                      <strong>{key.label}</strong>
                      <div className="help"><code>{key.preview}</code> · Created {new Date(key.created_at).toLocaleDateString()}</div>
                      {shown[key.id] && <code className="webhook-url">{shown[key.id]}</code>}
                      {!managedUser && !key.revoked_at && !key.viewable && (
                        <div className="help">This key was created before keys could be viewed again. Create a replacement if you need to see it.</div>
                      )}
                    </div>
                    <div className="integration-actions">
                      <span className={`chip ${key.revoked_at ? 'err' : 'ok'}`}>{key.revoked_at ? 'Revoked' : 'Active'}</span>
                      {!managedUser && key.viewable && (
                        <>
                          <button className="btn small" disabled={busy} onClick={() => toggle(key)}>{shown[key.id] ? 'Hide' : 'Show'}</button>
                          <button className="btn small" disabled={busy} onClick={() => copy(key)}>{copied === key.id ? 'Copied' : 'Copy'}</button>
                        </>
                      )}
                      {!key.revoked_at && <button className="btn small danger" disabled={busy} onClick={() => revoke(key)}>Revoke</button>}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
      {!managedUser && <section className="card">
        <h2>Call the email finder</h2>
        <p>Send <code>Authorization: Bearer YOUR_API_KEY</code> with both requests.</p>
        <p><code>POST /api/v1/email-searches</code> with a JSON body such as <code>{'{"url":"https://www.linkedin.com/in/username"}'}</code>.</p>
        <p>Poll <code>GET /api/v1/email-searches/ID</code> using the returned search ID until the status leaves <code>running</code>. The response includes an <code>emails</code> array.</p>
        <Link href="/api-docs">View API documentation</Link>
      </section>}
    </>
  );
}
