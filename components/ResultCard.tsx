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
        {v ? (
          <span className={`chip ${VALIDATION[v.status][1]}`} title={validationTitle(v, providerName)}>{VALIDATION[v.status][0]}</span>
        ) : (
          c.verified && <span className="chip ok">verified</span>
        )}
        <span className="contact-note">
          {[c.type, c.sources?.length ? `found by ${c.sources.map(providerName).join(', ')}` : 'source unknown'].filter(Boolean).join(' · ')}
        </span>
      </div>
      <button className="btn small" aria-label={`Copy ${c.value}`} onClick={() => onCopy(c.value)}>Copy</button>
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
  /** Skipped providers were never asked, so they are only listed in the details. */
  const asked = steps.filter((p) => p.status !== 'skipped');
  const problems = steps.filter((p) => p.message && (p.status === 'error' || p.status === 'timeout'));
  const validated = s.emails.some((e) => e.validation);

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
          <h3>Emails</h3>
          {list(s.emails, 'email')}
        </div>
        <div><h3>Phones</h3>{list(s.phones, 'phone')}</div>
      </div>

      {asked.length > 0 && (
        <ol className="trail" aria-label="Providers asked, in order">
          {asked.map((p) => (
            <li key={p.provider} className={`stop ${p.status}`}>
              <b>{providerName(p.provider)}</b>
              <span className="stop-status">
                {p.status === 'found'
                  ? [p.emails.length && count(p.emails.length, 'email'), p.phones.length && count(p.phones.length, 'phone')].filter(Boolean).join(', ') || STEP_LABEL.found
                  : STEP_LABEL[p.status] || p.status}
              </span>
            </li>
          ))}
        </ol>
      )}
      {problems.length > 0 && (
        <ul className="step-msgs">
          {problems.map((p) => (
            <li key={p.provider}><b>{providerName(p.provider)}:</b> {p.message}</li>
          ))}
        </ul>
      )}
      {steps.length > 0 && (
        <details className="step-details">
          <summary>Search details</summary>
          <ul>
            {steps.map((p) => (
              <li key={p.provider}>
                <b>{providerName(p.provider)}</b>
                <span>
                  {[
                    STEP_LABEL[p.status] || p.status,
                    p.message,
                    p.duration_ms != null && `${(p.duration_ms / 1000).toFixed(1)}s`,
                    p.api_key_label && `key “${p.api_key_label}”`,
                    p.credits_left != null && `${p.credits_left} credits left`,
                  ].filter(Boolean).join(' · ')}
                </span>
                {['found', 'not_found', 'error', 'timeout', 'waiting'].includes(p.status) && (
                  <a href={`/api/searches/${s.id}/raw/${p.provider}`} target="_blank" aria-label={`Raw response from ${providerName(p.provider)}`}>Raw response</a>
                )}
              </li>
            ))}
            {validated && (
              <li>
                <b>Email validation</b>
                <span />
                <a href={`/api/searches/${s.id}/raw/validation`} target="_blank" aria-label="Raw email validation response">Raw response</a>
              </li>
            )}
          </ul>
        </details>
      )}
    </article>
  );
}
