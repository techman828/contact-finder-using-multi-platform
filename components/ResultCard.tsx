'use client';

import { profileSlug } from '@/lib/linkedin';
import type { EmailValidation, MergedContact, Search, StepStatus, ValidationStatus } from '@/lib/types';

const STEP_LABEL: Record<StepStatus, string> = {
  pending: 'queued',
  running: 'searching…',
  waiting: 'waiting for callback…',
  found: 'found',
  not_found: 'no data',
  error: 'error',
  timeout: 'timeout',
  skipped: 'skipped',
};

const VALIDATION: Record<ValidationStatus, [label: string, cls: string]> = {
  valid: ['valid', 'ok'],
  risky: ['risky', 'warn'],
  invalid: ['invalid', 'err'],
  unknown: ['not validated', ''],
};

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

function validationTitle(v: EmailValidation, providerName: (id: string) => string) {
  return [
    v.by ? `Checked by ${providerName(v.by)}` : 'No validator could check this email',
    v.detail && v.detail.replace(/_/g, ' '),
    v.score != null && `score ${v.score}/100`,
  ].filter(Boolean).join(' · ');
}

function ContactRow({
  c,
  kind,
  onCopy,
  providerName,
}: {
  c: MergedContact;
  kind: 'email' | 'phone';
  onCopy: (v: string) => void;
  providerName: (id: string) => string;
}) {
  const href = kind === 'email' ? `mailto:${c.value}` : `tel:${c.value.replace(/[^\d+]/g, '')}`;
  const v = c.validation;
  return (
    <div className={`contact ${v?.status === 'invalid' ? 'invalid' : ''}`}>
      <div className="meta">
        <a className="value" href={href}>{c.value}</a>
        {c.type && <span className="chip">{c.type}</span>}
        {v ? (
          <span className={`chip ${VALIDATION[v.status][1]}`} title={validationTitle(v, providerName)}>{VALIDATION[v.status][0]}</span>
        ) : (
          c.verified && <span className="chip ok">verified</span>
        )}
        {kind === 'email' && !c.sources?.length && <span className="chip">Source unknown</span>}
        {c.sources?.map((s) => (
          <span key={s} className="chip">{kind === 'email' ? `Found by ${providerName(s)}` : s}</span>
        ))}
      </div>
      <button className="btn small ghost" onClick={() => onCopy(c.value)}>Copy</button>
    </div>
  );
}

export default function ResultCard({
  search: s,
  providerName,
  onCopy,
  onRerun,
}: {
  search: Search;
  providerName: (id: string) => string;
  onCopy: (v: string) => void;
  onRerun: (url: string) => void;
}) {
  const running = s.status === 'running';
  const steps = s.providers || [];
  const list = (items: MergedContact[], kind: 'email' | 'phone') =>
    items.length ? (
      items.map((c) => <ContactRow key={c.value} c={c} kind={kind} onCopy={onCopy} providerName={providerName} />)
    ) : (
      <div className="none">{running ? 'Searching…' : 'Not found'}</div>
    );
  const msgs = steps.filter((p) => p.message && p.status !== 'skipped');
  const validated = s.emails.filter((e) => e.validation);
  const invalid = validated.filter((e) => e.validation!.status === 'invalid').length;

  return (
    <article className="card" aria-live="polite">
      <div className="person">
        <div>
          <div className="person-name">{s.full_name || profileSlug(s.linkedin_url)}</div>
          {s.headline && <div className="person-sub">{s.headline}</div>}
          <a href={s.linkedin_url} target="_blank" rel="noopener noreferrer">{s.linkedin_url}</a>
        </div>
        {!running && (
          <button className="btn small" onClick={() => onRerun(s.linkedin_url)} title="Search this profile again">
            Search again
          </button>
        )}
      </div>

      <div className="contacts">
        <div>
          <h3>
            Emails
            {validated.length > 0 && (
              <a className="raw" href={`/api/searches/${s.id}/raw/validation`} target="_blank" title="Raw email validation responses">
                validation{invalid ? ` · ${invalid} invalid` : ''}
              </a>
            )}
          </h3>
          {list(s.emails, 'email')}
        </div>
        <div><h3>Phones</h3>{list(s.phones, 'phone')}</div>
      </div>

      <ol className="trail" aria-label="Providers asked, in order">
        {steps.map((p) => (
          <li key={p.provider} className={`stop ${p.status}`} title={p.message || ''}>
            <b>{providerName(p.provider)}</b>
            <span className="stop-status">
              {STEP_LABEL[p.status] || p.status}
              {p.status === 'found' && `: ${count(p.emails.length, 'email')}, ${count(p.phones.length, 'phone')}`}
            </span>
            <span className="stop-meta">
              {[
                p.duration_ms != null && `${(p.duration_ms / 1000).toFixed(1)}s`,
                p.api_key_label,
                p.credits_left != null && `${p.credits_left} credits left`,
              ].filter(Boolean).join(' · ')}
            </span>
            {['found', 'not_found', 'error', 'timeout', 'waiting'].includes(p.status) && (
              <a className="raw" href={`/api/searches/${s.id}/raw/${p.provider}`} target="_blank" title="Raw API response">raw response</a>
            )}
          </li>
        ))}
      </ol>
      {msgs.length > 0 && (
        <ul className="step-msgs">
          {msgs.map((p) => (
            <li key={p.provider}><b>{providerName(p.provider)}:</b> {p.message}</li>
          ))}
        </ul>
      )}
    </article>
  );
}
