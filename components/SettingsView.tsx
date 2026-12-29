'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { OptionDef, Options, PublicKey, PublicProvider, PublicSettings, StopRule } from '@/lib/types';
import { api } from './client';
import KeyList, { type DraftKey, type KeyChangeOpts, draftFromPublic, keyStatusFields } from './KeyList';

/** Working copy of a provider (keys as editable drafts). */
type Draft = Omit<PublicProvider, 'keys'> & { keys: DraftKey[] };

/** How long to wait after the last keystroke before saving a text field. */
const TYPING_DELAY = 800;

/** 'conflict': someone else saved these settings since they were loaded, so ours can't be saved. */
type SaveStatus = 'idle' | 'pending' | 'saving' | 'saved' | 'error' | 'conflict';

type Kind = 'providers' | 'validators';

const toDraft = (p: PublicProvider): Draft => ({ ...p, options: { ...p.options }, keys: p.keys.map(draftFromPublic) });

const serviceBody = (drafts: Draft[]) =>
  drafts.map((d) => ({
    id: d.id,
    enabled: d.enabled,
    options: d.options,
    keys: d.keys.map((k) => (k.id ? { id: k.id, label: k.label, enabled: k.enabled } : { label: k.label, enabled: k.enabled, apiKey: k.apiKey })),
  }));

interface Snapshot {
  drafts: Draft[];
  validators: Draft[];
  stopWhen: StopRule;
  publicUrl: string;
  rev: number;
}

function toBody({ drafts, validators, stopWhen, publicUrl }: Snapshot) {
  return { general: { stopWhen, publicUrl }, providers: serviceBody(drafts), validators: serviceBody(validators) };
}

/**
 * Fold a save response into the current drafts without discarding edits made while the save was in flight.
 * The server returns each provider's keys in the order they were sent, so sent key i ↔ returned key i —
 * that is how newly created keys pick up their database id.
 */
function mergeSaved(current: Draft[], sent: Draft[], saved: PublicProvider[]): Draft[] {
  const fresh = new Map<string, PublicKey>();
  for (const d of sent) {
    const returned = saved.find((p) => p.id === d.id)?.keys ?? [];
    d.keys.forEach((k, i) => returned[i] && fresh.set(k.uid, returned[i]));
  }
  return current.map((d) => ({
    ...d,
    keys: d.keys.map((k) => {
      const f = fresh.get(k.uid);
      return f ? { ...k, ...keyStatusFields(f), id: f.id, preview: f.preview, apiKey: undefined } : k;
    }),
  }));
}

function OptionField({ def, value, onChange }: { def: OptionDef; value: Options[string]; onChange: (v: Options[string]) => void }) {
  if (def.type === 'boolean') {
    return (
      <>
        <label className="check">
          <input type="checkbox" checked={Boolean(value)} onChange={(e) => onChange(e.target.checked)} /> {def.label}
        </label>
        {def.help && <div className="help">{def.help}</div>}
      </>
    );
  }
  return (
    <label className="field">
      <span className="label">{def.label}</span>
      <input
        type={def.type === 'number' ? 'number' : 'text'}
        value={String(value ?? '')}
        placeholder={def.type === 'text' ? def.placeholder : undefined}
        min={def.type === 'number' ? def.min : undefined}
        max={def.type === 'number' ? def.max : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
      {def.help && <span className="help">{def.help}</span>}
    </label>
  );
}

/** One line that says whether a service is ready to use, so its card can stay closed. */
function summary(d: Draft): { text: string; ready: boolean } {
  const active = d.keys.filter((k) => k.enabled);
  if (!d.keys.length) return { text: 'No API key yet', ready: false };
  if (!active.length) return { text: 'All keys turned off', ready: false };
  const known = active.filter((k) => k.credits != null);
  const credits = known.reduce((n, k) => n + k.credits!, 0);
  return {
    text: `${active.length} ${active.length === 1 ? 'key' : 'keys'}${known.length ? ` · ${credits.toLocaleString()} credits` : ''}`,
    ready: true,
  };
}

/** `endpoint`: whose settings to edit. Defaults to the signed-in user's; admins can pass another user's. */
export default function SettingsView({ endpoint = '/api/settings' }: { endpoint?: string }) {
  const [data, setData] = useState<PublicSettings | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [validators, setValidators] = useState<Draft[]>([]);
  const [stopWhen, setStopWhen] = useState<StopRule>('email');
  const [publicUrl, setPublicUrl] = useState('');
  const [status, setStatus] = useState<SaveStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggleOpen = (id: string) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  // Auto-save bookkeeping. `rev` bumps on every user edit; `savedRev` is the last rev the server accepted.
  const [rev, setRev] = useState(0);
  const savedRev = useRef(0);
  /** Version of the settings our edits are based on. */
  const version = useRef<string>(undefined);
  const nextDelay = useRef(0);
  const inFlight = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const timerPending = useRef(false);
  const latest = useRef<Snapshot>({ drafts, validators, stopWhen, publicUrl, rev });
  latest.current = { drafts, validators, stopWhen, publicUrl, rev };

  /** Load what the server has, replacing any unsaved edits. */
  const load = useCallback(async () => {
    try {
      const s = await api<PublicSettings>(endpoint);
      clearTimeout(timer.current);
      timerPending.current = false;
      savedRev.current = latest.current.rev;
      version.current = s.version;
      setData(s);
      setDrafts(s.providers.map(toDraft));
      setValidators(s.validators.map(toDraft));
      setStopWhen(s.general.stopWhen);
      setPublicUrl(s.general.publicUrl || '');
      setStatus('idle');
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, [endpoint]);

  useEffect(() => void load(), [load]);

  /** Save the latest state if it differs from what the server has. Saves never overlap. */
  const flush = useCallback(async () => {
    clearTimeout(timer.current);
    timerPending.current = false;
    if (inFlight.current) return; // picked up when the running save finishes
    const snap = latest.current;
    if (snap.rev === savedRev.current) return;

    inFlight.current = true;
    setStatus('saving');
    let result: SaveStatus = 'error';
    try {
      const s = await api<PublicSettings>(endpoint, { method: 'PUT', body: { ...toBody(snap), version: version.current } });
      result = 'saved';
      savedRev.current = snap.rev;
      version.current = s.version;
      setData(s);
      setDrafts((cur) => mergeSaved(cur, snap.drafts, s.providers));
      setValidators((cur) => mergeSaved(cur, snap.validators, s.validators));
      setError(null);
    } catch (e: any) {
      if (e.status === 409) result = 'conflict';
      setError(e.message);
    } finally {
      inFlight.current = false;
    }

    if (latest.current.rev !== snap.rev && result !== 'conflict') {
      // More edits arrived during the save: save them now unless a typing debounce is still running.
      setStatus('pending');
      if (!timerPending.current) void flush();
    } else {
      setStatus(result);
    }
  }, [endpoint]);

  // Schedule a save after each edit (immediately for clicks, debounced for typing).
  useEffect(() => {
    if (rev === 0) return;
    clearTimeout(timer.current);
    timerPending.current = true;
    timer.current = setTimeout(() => {
      timerPending.current = false;
      void flush();
    }, nextDelay.current);
  }, [rev, flush]);

  // Leaving the page: save what's pending on client-side navigation, warn before closing the tab.
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const typedKey = [...document.querySelectorAll<HTMLInputElement>('[data-pending-key]')].some((el) => el.value.trim());
      if (latest.current.rev !== savedRev.current || inFlight.current || typedKey) {
        void flush();
        e.preventDefault();
      }
    };
    addEventListener('beforeunload', onBeforeUnload);
    return () => {
      removeEventListener('beforeunload', onBeforeUnload);
      if (latest.current.rev !== savedRev.current) void flush();
    };
  }, [flush]);

  /** Record a user edit. `typing` edits wait for a pause before saving. */
  const touch = (typing = false) => {
    nextDelay.current = typing ? TYPING_DELAY : 0;
    setStatus('pending');
    setRev((r) => r + 1);
  };

  const setList = (kind: Kind) => (kind === 'providers' ? setDrafts : setValidators);

  const update = (kind: Kind, id: string, patch: Partial<Draft>, opts: KeyChangeOpts = {}) => {
    setList(kind)((ds) => ds.map((d) => (d.id === id ? { ...d, ...patch } : d)));
    if (!opts.silent) touch(opts.typing);
  };

  const updateKeys = (kind: Kind, id: string, keys: DraftKey[] | ((current: DraftKey[]) => DraftKey[]), opts: KeyChangeOpts = {}) => {
    setList(kind)((ds) => ds.map((d) => (d.id === id ? { ...d, keys: typeof keys === 'function' ? keys(d.keys) : keys } : d)));
    if (!opts.silent) touch(opts.typing);
  };

  /** Pick up a key the server disabled. With unsaved edits, their save reports the conflict instead of losing them here. */
  const reloadIfSaved = () => {
    if (latest.current.rev === savedRev.current && !inFlight.current) void load();
  };

  const move = (kind: Kind, i: number, dir: -1 | 1) => {
    setList(kind)((ds) => {
      const next = [...ds];
      [next[i], next[i + dir]] = [next[i + dir], next[i]];
      return next;
    });
    touch();
  };

  const serviceCard = (kind: Kind, d: Draft, i: number, count: number) => {
    const { text, ready } = summary(d);
    const expanded = open.has(d.id);
    return (
      <li key={d.id} className={`provider ${d.enabled && ready ? '' : 'inactive'}`}>
        <div className="head">
          <div className="order">
            <button className="icon-btn" disabled={i === 0} onClick={() => move(kind, i, -1)} title="Move up" aria-label={`Move ${d.name} up`}>▲</button>
            <button className="icon-btn" disabled={i === count - 1} onClick={() => move(kind, i, 1)} title="Move down" aria-label={`Move ${d.name} down`}>▼</button>
          </div>
          <div className="pos">{i + 1}</div>
          <button className="provider-toggle" aria-expanded={expanded} aria-controls={`service-${d.id}`} onClick={() => toggleOpen(d.id)}>
            <span className="title">{d.name}</span>
            <span className="provider-summary">{d.enabled ? text : 'Turned off'}</span>
            <svg className="chevron" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 6l5 5 5-5" fill="none" stroke="currentColor" strokeWidth="2" /></svg>
          </button>
          <label className="switch" title={d.enabled ? 'Enabled' : 'Disabled'}>
            <input type="checkbox" aria-label={`Use ${d.name}`} checked={d.enabled} onChange={(e) => update(kind, d.id, { enabled: e.target.checked })} />
            <span />
          </label>
        </div>

        {/* Hidden rather than removed when closed, so a half-typed key isn't lost. */}
        <div id={`service-${d.id}`} className="provider-body" hidden={!expanded}>
          <KeyList
            providerId={d.id}
            providerName={d.name}
            keyHelp={d.keyHelp}
            canCheckCredits={d.canCheckCredits}
            keys={d.keys}
            onChange={(keys, opts) => updateKeys(kind, d.id, keys, opts)}
            onServerDisabled={reloadIfSaved}
          />

          {d.optionDefs.map((def) => (
            <OptionField
              key={def.key}
              def={def}
              value={d.options[def.key]}
              onChange={(v) => update(kind, d.id, { options: { ...d.options, [def.key]: v } }, { typing: def.type !== 'boolean' })}
            />
          ))}
          <p className="help">
            <a href={d.website} target="_blank" rel="noopener noreferrer">{d.name} website</a> ·{' '}
            <a href={d.docs} target="_blank" rel="noopener noreferrer">API docs</a>
          </p>
        </div>
      </li>
    );
  };

  if (!data) return error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>;

  return (
    // Leaving a field saves right away instead of waiting for the typing debounce.
    <div onBlur={() => timerPending.current && void flush()}>
      <div className="card">
        <label className="field inline">
          <span className="label">When to stop searching</span>
          <select
            value={stopWhen}
            onChange={(e) => {
              setStopWhen(e.target.value as StopRule);
              touch();
            }}
          >
            {Object.entries(data.stopRules).map(([k, label]) => (
              <option key={k} value={k}>{label}</option>
            ))}
          </select>
        </label>
        {data.canEditPublicUrl && <label className="field">
          <span className="label">Public app URL (for provider callbacks · applies to all users)</span>
          <input
            type="url"
            value={publicUrl}
            placeholder={data.publicUrl ? `Auto-detected: ${data.publicUrl}` : 'https://your-app.vercel.app'}
            onChange={(e) => {
              setPublicUrl(e.target.value);
              touch(true);
            }}
          />
          <span className="help">
            {data.publicUrl
              ? `Callbacks go to ${data.publicUrl}. Leave empty to keep the auto-detected URL.`
              : 'No public URL detected (running locally?) — providers that answer by webhook can\'t be used. On Vercel this is detected automatically.'}
          </span>
        </label>}
      </div>

      <h2 className="section-title">Contact providers</h2>
      <p className="muted section-intro">Asked from top to bottom until contacts are found. Open one to add an API key.</p>
      <ol className="service-list">{drafts.map((d, i) => serviceCard('providers', d, i, drafts.length))}</ol>
      <details className="help section-help">
        <summary>How providers and keys are used</summary>
        <p>
          A provider is only asked if it is on, has at least one active API key, and contacts are still missing. Its keys are
          tried top to bottom: if one is out of credits, invalid or rate-limited, the next is used automatically. You can paste
          several keys at once (one per line or comma-separated). Where a service reports remaining credits, they are checked once a day.
        </p>
      </details>

      <h2 className="section-title">Email validation</h2>
      <p className="muted section-intro">Optional. Checks that each email found really works, using the first service that can answer.</p>
      <ol className="service-list">{validators.map((d, i) => serviceCard('validators', d, i, validators.length))}</ol>
      <details className="help section-help">
        <summary>How validation works</summary>
        <p>
          If a validator can&apos;t answer (out of credits, error, or an &quot;unknown&quot; result), the next one is tried. Emails found
          invalid stay in the results, struck through, but the search keeps looking for a working one.
        </p>
      </details>

      {error && <p className="error">Couldn't save: {error}</p>}
      <div className={`autosave ${status === 'conflict' ? 'error' : status}`} role="status" aria-live="polite">
        {status === 'pending' || status === 'saving' ? (
          'Saving…'
        ) : status === 'saved' ? (
          '✓ All changes saved'
        ) : status === 'error' ? (
          <>
            Not saved{' '}
            <button className="btn small" onClick={() => void flush()}>Retry</button>
          </>
        ) : status === 'conflict' ? (
          <>
            Not saved: changed somewhere else{' '}
            <button className="btn small" onClick={() => void load()}>Reload settings</button>
          </>
        ) : (
          null
        )}
      </div>
    </div>
  );
}
