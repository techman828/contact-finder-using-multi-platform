import type { Contact, OptionDef } from '../types';

/** Collects emails without duplicates (first one wins), ignoring masked, placeholder and malformed values. */
export function emailCollector() {
  const found = new Map<string, Contact>();
  return {
    add(value: unknown, type: Contact['type'], verified = false, confidence: number | null = null) {
      if (typeof value !== 'string') return;
      const v = value.trim();
      const key = v.toLowerCase();
      if (!/^[^\s@*]+@[^\s@*]+\.[^\s@*]+$/.test(v) || key.startsWith('email_not_unlocked@') || found.has(key)) return;
      found.set(key, { value: v, type, verified, confidence });
    },
    list: () => [...found.values()],
  };
}

/** Option of the email-only providers: don't pay for another email when there is one already. */
export const SKIP_WHEN_EMAIL_FOUND: OptionDef = {
  key: 'skipWhenEmailFound',
  label: 'Skip when an earlier provider already found an email',
  type: 'boolean',
  default: true,
  help: 'This provider is used for email lookups only.',
};

export const SKIPPED = { found: false, emails: [], phones: [], message: 'Skipped — an email was already found' };
