'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import AuthShell from './AuthShell';
import { api } from './client';

/** Sign-in and registration form. After success, a full page load picks up the new session cookie. */
export default function AuthForm({ mode }: { mode: 'login' | 'register' }) {
  const register = mode === 'register';
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const { user } = await api<{ user: { status: string } }>(register ? '/api/auth/register' : '/api/auth/login', {
        method: 'POST',
        body: register ? { email, name, password } : { email, password },
      });
      window.location.assign(user.status === 'approved' ? '/' : '/pending');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.');
      setBusy(false);
    }
  }

  return (
    <AuthShell>
      <form className="card auth-card" onSubmit={submit}>
        <h1>{register ? 'Create an account' : 'Sign in'}</h1>
        <p className="muted">
          {register
            ? 'After you register, an administrator must approve your account before you can use Contact Finder.'
            : 'Contact Finder finds emails and phone numbers from LinkedIn profiles.'}
        </p>
        {error && <p className="error" role="alert">{error}</p>}
        {register && (
          <label className="field">
            <span className="label">Name</span>
            <input type="text" required maxLength={80} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
          </label>
        )}
        <label className="field">
          <span className="label">Email</span>
          <input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label className="field">
          <span className="label">Password</span>
          <input
            type="password"
            required
            minLength={register ? 8 : undefined}
            autoComplete={register ? 'new-password' : 'current-password'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {register && <span className="help">At least 8 characters.</span>}
        </label>
        <button className="btn primary auth-submit" disabled={busy}>
          {busy ? 'Please wait…' : register ? 'Create account' : 'Sign in'}
        </button>
        <p className="muted auth-switch">
          {register ? (
            <>Already have an account? <Link href="/login">Sign in</Link></>
          ) : (
            <>New here? <Link href="/register">Create an account</Link></>
          )}
        </p>
      </form>
    </AuthShell>
  );
}
