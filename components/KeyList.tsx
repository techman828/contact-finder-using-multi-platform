'use client';

import { useState } from 'react';
import type { PublicKey } from '@/lib/types';
import { api } from './client';

/** A key as edited in the form. Saved keys have an `id`; new ones carry the raw `apiKey` until saved. */
export interface DraftKey extends Partial<Omit<PublicKey, 'id' | 'label' | 'enabled'>> {
  uid: string;
  id?: number;
  label: string;
  enabled: boolean;
  apiKey?: string;
  check?: { ok: boolean; text: string };
}

export const draftFromPublic = (k: PublicKey): DraftKey => ({ ...k, uid: `k${k.id}` });

/** Server-maintained key status — safe to apply without overwriting the user's in-progress label/enabled edits. */
export const keyStatusFields = (k: PublicKey) => ({
  credits: k.credits,
  creditsCheckedAt: k.creditsCheckedAt,
  creditsResetAt: k.creditsResetAt,
  lastErrorCode: k.lastErrorCode,
  lastErrorAt: k.lastErrorAt,
  lastUsedAt: k.lastUsedAt,
});

/** `silent`: not a user edit (nothing to save). `typing`: debounce the save until the user pauses. */
export interface KeyChangeOpts {
  silent?: boolean;
  typing?: boolean;
}

const ERROR_TEXT: Record<string, string> = {
  NO_CREDITS: 'out of credits',
  INVALID_API_KEY: 'invalid key',
  ACCOUNT_DISABLED: 'account disabled',
  RATE_LIMITED: 'rate limited',
};

function ago(iso: string | null | undefined) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** A reset date as the provider gives it: a calendar day (shown in UTC, so "2026-12-01" never reads as Nov 30). */
const resetDay = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

function ResetDate({ k }: { k: DraftKey }) {
  if (!k.creditsResetAt) {
    return (
      <span className="help" title="The provider didn't report when this key's credits reset (e.g. pay-as-you-go credits)">
        {k.creditsCheckedAt ? 'no reset date' : 'reset date unknown'}
      </span>
    );
  }
  const days = Math.ceil((new Date(k.creditsResetAt).getTime() - Date.now()) / 86_400_000);
  const when = days <= 0 ? 'due — check again' : days === 1 ? 'tomorrow' : `in ${days}d`;
  return (
    <span className={`chip ${days <= 0 ? 'warn' : ''}`} title={`Credits reset ${new Date(k.creditsResetAt).toLocaleString()}`}>
      resets {resetDay(k.creditsResetAt)} ({when})
    </span>
  );
}

const maskRaw = (k: string) => (k.length > 8 ? `••••${k.slice(-4)}` : '••••');

function KeyStatus({ k, canCheckCredits }: { k: DraftKey; canCheckCredits: boolean }) {
  if (k.check) return <span className={`help ${k.check.ok ? 'ok-text' : 'err-text'}`}>{k.check.text}</span>;
  if (!k.id) return <span className="chip">not saved yet</span>;
  const parts: React.ReactNode[] = [];
  if (k.lastErrorCode) {
    parts.push(
      <span key="e" className="chip err" title={k.lastErrorAt ? `Last error ${new Date(k.lastErrorAt).toLocaleString()}` : ''}>
        {ERROR_TEXT[k.lastErrorCode] || k.lastErrorCode}
      </span>
    );
  }
  if (k.credits != null && !(k.credits === 0 && k.lastErrorCode === 'NO_CREDITS')) {
    parts.push(
      <span key="c" className={`chip ${k.credits > 0 ? 'ok' : 'err'}`}>
        {k.credits.toLocaleString()} credits
      </span>
    );
  }
  if (k.creditsCheckedAt) {
    parts.push(
      <span key="t" className="help" title={`Credits checked ${new Date(k.creditsCheckedAt).toLocaleString()}`}>
        checked {ago(k.creditsCheckedAt)}
      </span>
    );
  }
  if (k.lastUsedAt) parts.push(<span key="u" className="help">used {ago(k.lastUsedAt)}</span>);
  if (!parts.length && canCheckCredits) parts.push(<span key="n" className="help">not checked yet</span>);
  // Only providers with a credit check can report a reset date; for the others it would stay "unknown" forever.
  if (canCheckCredits) parts.push(<ResetDate key="r" k={k} />);
  return <>{parts}</>;
}

export default function KeyList({
  providerId,
  providerName,
  keyHelp,
  canCheckCredits,
  keys,
  onChange,
  onServerDisabled,
}: {
  providerId: string;
  providerName: string;
  keyHelp: string;
  canCheckCredits: boolean;
  keys: DraftKey[];
  /** Pass a function to change the current keys rather than the ones last rendered (needed after an await). */
  onChange: (keys: DraftKey[] | ((current: DraftKey[]) => DraftKey[]), opts?: KeyChangeOpts) => void;
  /** A credit check made the server disable a saved key, so the loaded settings are out of date. */
  onServerDisabled: () => void;
}) {
  const [newKey, setNewKey] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [addError, setAddError] = useState<string | null>(null);

  const patch = (uid: string, p: Partial<DraftKey>, opts?: KeyChangeOpts) =>
    onChange((cur) => cur.map((k) => (k.uid === uid ? { ...k, ...p } : k)), opts);

  const move = (i: number, dir: -1 | 1) => {
    const next = [...keys];
    [next[i], next[i + dir]] = [next[i + dir], next[i]];
    onChange(next);
  };

  function add() {
    // Several keys can be pasted at once (one per line, or comma separated).
    const values = newKey.split(/[\s,;]+/).map((v) => v.trim()).filter(Boolean);
    if (!values.length) return;
    const known = new Set(keys.filter((k) => k.apiKey).map((k) => k.apiKey));
    const dup = values.find((v, i) => known.has(v) || values.indexOf(v) !== i);
    if (dup) {
      setAddError(`${maskRaw(dup)} is already in the list`);
      return;
    }
    const base = keys.length;
    const added = values.map((v, i) => ({
      uid: `new-${Date.now()}-${i}`,
      label: newLabel.trim() ? (values.length > 1 ? `${newLabel.trim()} ${i + 1}` : newLabel.trim()) : `Key ${base + i + 1}`,
      enabled: true,
      apiKey: v,
    }));
    onChange([...keys, ...added]);
    setNewKey('');
    setNewLabel('');
    setAddError(null);
  }

  /** Returns true if the check made the server disable the key. */
  async function check(k: DraftKey): Promise<boolean> {
    patch(k.uid, { check: { ok: true, text: 'Checking…' } }, { silent: true });
    try {
      const r = k.id
        ? await api<{ credits: number | null; plan?: string; resetsAt?: string | null; key: PublicKey }>(`/api/keys/${k.id}/credits`, { method: 'POST' })
        : await api<{ credits: number | null; plan?: string; resetsAt?: string | null }>(`/api/providers/${providerId}/credits`, { method: 'POST', body: { apiKey: k.apiKey } });
      const saved = 'key' in r ? (r.key as PublicKey) : null;
      const disabled = Boolean(saved && k.enabled && !saved.enabled);
      const fresh = saved ? { ...keyStatusFields(saved), ...(disabled ? { enabled: false } : {}) } : {};
      const reset = r.resetsAt ? ` · resets ${resetDay(r.resetsAt)}` : ' · no reset date';
      patch(k.uid, { ...fresh, check: { ok: true, text: `✓ ${r.credits ?? '?'} credits${r.plan ? ` (${r.plan})` : ''}${reset}` } }, { silent: true });
      return disabled;
    } catch (e: any) {
      const disabled = Boolean(k.enabled && e.data?.key?.enabled === false);
      patch(k.uid, { ...(disabled ? { enabled: false } : {}), check: { ok: false, text: `✕ ${e.message}` } }, { silent: true });
      return disabled;
    }
  }

  async function checkKeys(list: DraftKey[]) {
    const disabled = await Promise.all(list.map(check));
    if (disabled.some(Boolean)) onServerDisabled();
  }

  const checkAll = () => checkKeys(keys.filter((k) => k.enabled));
  const active = keys.filter((k) => k.enabled).length;

  return (
    <div className="keys">
      <div className="keys-head">
        <span className="label">
          API keys <span className="muted">({active} active{keys.length !== active ? ` of ${keys.length}` : ''})</span>
        </span>
        {canCheckCredits && keys.length > 1 && (
          <button className="btn small ghost" onClick={checkAll}>Check all</button>
        )}
      </div>

      {keys.length > 0 && (
        <ul className="key-list">
          {keys.map((k, i) => (
            <li key={k.uid} className={`key-item ${k.enabled ? '' : 'disabled'}`}>
              <div className="order">
                <button className="icon-btn" disabled={i === 0} onClick={() => move(i, -1)} title="Try earlier">▲</button>
                <button className="icon-btn" disabled={i === keys.length - 1} onClick={() => move(i, 1)} title="Try later">▼</button>
              </div>
              <span className="key-pos">{i + 1}</span>
              <input
                type="text"
                className="key-label"
                value={k.label}
                maxLength={60}
                placeholder={`Key ${i + 1}`}
                onChange={(e) => patch(k.uid, { label: e.target.value }, { typing: true })}
                aria-label="Key label"
              />
              <code className="key-preview">{k.id ? k.preview : maskRaw(k.apiKey || '')}</code>
              <span className="key-status"><KeyStatus k={k} canCheckCredits={canCheckCredits} /></span>
              <span className="key-actions">
                {canCheckCredits && <button className="btn small" onClick={() => checkKeys([k])}>Check</button>}
                <label className="switch" title={k.enabled ? 'Enabled' : 'Disabled'}>
                  <input type="checkbox" checked={k.enabled} onChange={(e) => patch(k.uid, { enabled: e.target.checked })} />
                  <span />
                </label>
                <button
                  className="icon-btn"
                  title="Remove key"
                  aria-label={`Remove ${k.label}`}
                  onClick={() => {
                    if (!k.id || confirm(`Remove "${k.label}" (${k.preview}) from ${providerName}? It is deleted right away.`)) {
                      onChange(keys.filter((x) => x.uid !== k.uid));
                    }
                  }}
                >
                  ✕
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}

      <div
        className="key-add"
        onBlur={(e) => {
          // A key pasted but not explicitly added is added (and saved) once focus leaves this row.
          if (newKey.trim() && !e.currentTarget.contains(e.relatedTarget as Node | null)) add();
        }}
      >
        <input
          type="text"
          className="key-label"
          placeholder="Label (optional)"
          value={newLabel}
          maxLength={60}
          onChange={(e) => setNewLabel(e.target.value)}
        />
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={`Paste API key — ${keyHelp}`}
          value={newKey}
          onChange={(e) => {
            setNewKey(e.target.value);
            setAddError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              add();
            }
          }}
          data-pending-key={providerId}
        />
        <button className="btn" onClick={add} disabled={!newKey.trim()}>Add key</button>
      </div>
      {addError ? (
        <span className="help err-text">{addError}</span>
      ) : (
        <details className="help">
          <summary>How keys are used</summary>
          Keys are saved as soon as they're added. Keys are tried top to bottom. If a key is out of credits, invalid or rate-limited, the next key is used automatically.
          You can paste several keys at once (one per line or comma-separated).
          {canCheckCredits && ' Remaining credits are checked automatically once a day.'}
        </details>
      )}
    </div>
  );
}
