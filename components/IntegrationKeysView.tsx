'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import type { IntegrationKey } from '@/lib/integration-keys';
import { api } from './client';

export default function IntegrationKeysView() {
  const [token, setToken] = useState('');
  const [keys, setKeys] = useState<IntegrationKey[] | null>(null);
  const [label, setLabel] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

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

  function unlock(event: FormEvent) {
    event.preventDefault();
    void run(async () => setKeys(await api<IntegrationKey[]>('/api/integration-keys', { token: token.trim() })));
  }

  function create(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      const result = await api<{ key: IntegrationKey; secret: string }>('/api/integration-keys', {
        method: 'POST', body: { label }, token: token.trim(),
      });
      setKeys((current) => [result.key, ...(current ?? [])]);
      setSecret(result.secret);
      setLabel('');
    });
  }

  function revoke(key: IntegrationKey) {
    if (!window.confirm(`Revoke “${key.label}”? Requests using this key will be rejected.`)) return;
    void run(async () => {
      const updated = await api<IntegrationKey>(`/api/integration-keys/${key.id}`, { method: 'DELETE', token: token.trim() });
      setKeys((current) => current?.map((item) => item.id === updated.id ? updated : item) ?? null);
    });
  }

  return (
    <>
      <h1>API Keys</h1>
      <p className="muted">Create keys for external platforms that find emails from LinkedIn profile URLs.</p>
      {error && <p className="error" role="alert">{error}</p>}
      {keys === null ? (
        <form className="card" onSubmit={unlock}>
          <label className="field">
            <span className="label">Management token</span>
            <input type="password" required value={token} onChange={(e) => setToken(e.target.value)} />
          </label>
          <p className="help">Use the value of INTEGRATION_ADMIN_TOKEN configured on your server.</p>
          <button className="btn primary" disabled={busy}>Unlock key management</button>
        </form>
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
                <p>Copy this key now. It is shown only once.</p>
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
            <div className="keys-head">
              <h2>Integration keys</h2>
              <button className="btn small" disabled={busy} onClick={() => {
                setKeys(null);
                setToken('');
                setSecret('');
                setNotice('');
                setError('');
              }}>Lock</button>
            </div>
            {keys.length === 0 ? <p className="muted">No integration keys yet.</p> : (
              <ul className="key-list">
                {keys.map((key) => (
                  <li className="integration-key" key={key.id}>
                    <div>
                      <strong>{key.label}</strong>
                      <div className="help"><code>{key.preview}</code> · Created {new Date(key.created_at).toLocaleDateString()}</div>
                    </div>
                    <div className="integration-actions">
                      <span className={`chip ${key.revoked_at ? 'err' : 'ok'}`}>{key.revoked_at ? 'Revoked' : 'Active'}</span>
                      {!key.revoked_at && <button className="btn small danger" disabled={busy} onClick={() => revoke(key)}>Revoke</button>}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
      <section className="card">
        <h2>Call the email finder</h2>
        <p>Send <code>Authorization: Bearer YOUR_API_KEY</code> with both requests.</p>
        <p><code>POST /api/v1/email-searches</code> with a JSON body such as <code>{'{"url":"https://www.linkedin.com/in/username"}'}</code>.</p>
        <p>Poll <code>GET /api/v1/email-searches/ID</code> using the returned search ID until the status leaves <code>running</code>. The response includes an <code>emails</code> array.</p>
        <Link href="/api-docs">View API documentation</Link>
      </section>
    </>
  );
}
