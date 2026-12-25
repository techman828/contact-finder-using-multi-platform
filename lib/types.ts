export type ContactType = string | null;

export interface Contact {
  value: string;
  type: ContactType;
  verified: boolean;
  confidence?: number | null;
  /** Emails only: the verdict of an email validation service, once checked. */
  validation?: EmailValidation | null;
}

export interface MergedContact {
  value: string;
  type: ContactType;
  verified: boolean;
  sources: string[];
  validation?: EmailValidation | null;
}

/**
 * Normalised verdict of an email validation service.
 *   valid   — the mailbox exists
 *   risky   — may be deliverable (catch-all domain, role address, ...)
 *   invalid — will bounce, or must not be mailed (disposable, spam trap, ...)
 *   unknown — no validator could give an answer (temporary failure, out of credits, ...)
 */
export type ValidationStatus = 'valid' | 'risky' | 'invalid' | 'unknown';

export interface EmailValidation {
  status: ValidationStatus;
  /** Validator id that gave the verdict; null when none could answer. */
  by: string | null;
  /** Short machine-ish reason from the validator, e.g. catch_all, role_based, invalid_mailbox. */
  detail?: string | null;
  /** 0–100 when the validator gives a deliverability score. */
  score?: number | null;
  checkedAt: string;
}

/** What a validator returns for one email. */
export interface ValidatorResult {
  status: ValidationStatus;
  detail?: string | null;
  score?: number | null;
  creditsLeft?: number | null;
  raw?: unknown;
}

/** An email validation service. Keys, order and options are managed in Settings like providers. */
export interface Validator {
  id: string;
  name: string;
  website: string;
  docs: string;
  keyHelp: string;
  options: OptionDef[];
  /** Throw ProviderError for key / account problems so the next key or validator is tried. */
  validate(email: string, apiKey: string, options: Options): Promise<ValidatorResult>;
  /**
   * Check several addresses in one synchronous call (bulk validation), up to `batchLimit` at a time.
   * Returns a result per address, keyed by the lower-cased address; an address missing from the
   * answer is checked again with validate(). Throw ProviderError like validate().
   */
  validateBatch?(emails: string[], apiKey: string, options: Options): Promise<Map<string, ValidatorResult>>;
  batchLimit?: number;
  credits?(apiKey: string): Promise<CreditsInfo>;
}

export interface Person {
  fullName: string | null;
  headline: string | null;
  company?: string | null;
  location?: string | null;
}

/** What a provider returns once it has an answer. */
export interface ProviderResult {
  found: boolean;
  person?: Person | null;
  emails: Contact[];
  phones: Contact[];
  creditsLeft?: number | null;
  message?: string | null;
  raw?: unknown;
}

/** What a webhook-based provider returns when the answer will arrive later via callback. */
export interface ProviderWaiting {
  waiting: true;
  message?: string | null;
  creditsLeft?: number | null;
  raw?: unknown;
}

/** Passed to parseCallback, so multi-stage providers can send a follow-up request. */
export interface CallbackContext {
  linkedinUrl: string;
  apiKey: string;
  options: Options;
  need: { email: boolean; phone: boolean };
  /** `raw` saved with the waiting step: lets a provider carry data from one stage to the next. */
  previous: unknown;
  /** True when the step is no longer waiting (timed out, or still finishing its request): must return a final result. */
  final: boolean;
}

export type OptionDef =
  | { key: string; label: string; type: 'boolean'; default: boolean; help?: string }
  | { key: string; label: string; type: 'text'; default: string; placeholder?: string; help?: string }
  | { key: string; label: string; type: 'number'; default: number; min?: number; max?: number; help?: string };

export type Options = Record<string, string | number | boolean>;

export interface LookupInput {
  linkedinUrl: string;
  apiKey: string;
  options: Options;
  /** What is still missing after earlier providers ran — lets a provider avoid paying for data we already have. */
  need: { email: boolean; phone: boolean };
  /** Public URL the provider may POST its result to (only for providers that implement parseCallback). */
  callbackUrl: string | null;
}

export interface CreditsInfo {
  credits: number | null;
  plan?: string | null;
  /** When the plan's credits next reset / renew (ISO 8601), if the provider says. */
  resetsAt?: string | null;
}

export interface Provider {
  id: string;
  name: string;
  website: string;
  docs: string;
  keyHelp: string;
  options: OptionDef[];
  lookup(input: LookupInput): Promise<ProviderResult | ProviderWaiting>;
  /** Max seconds to wait for a callback before moving on. */
  callbackTimeoutSec?(options: Options): number;
  /**
   * Turn a webhook payload into a result, or return ProviderWaiting to keep waiting for another
   * delivery (e.g. after sending a follow-up request; the wait time restarts).
   */
  parseCallback?(body: unknown, ctx: CallbackContext): ProviderResult | ProviderWaiting | Promise<ProviderResult | ProviderWaiting>;
  credits?(apiKey: string): Promise<CreditsInfo>;
}

export type SearchStatus = 'running' | 'done' | 'not_found' | 'error';
export type StepStatus = 'pending' | 'running' | 'waiting' | 'found' | 'not_found' | 'error' | 'timeout' | 'skipped';
export type StopRule = 'email_and_phone' | 'email' | 'never';

export interface ProviderStep {
  provider: string;
  position: number;
  status: StepStatus;
  message: string | null;
  emails: Contact[];
  phones: Contact[];
  person: Person | null;
  credits_left: number | null;
  duration_ms: number | null;
  api_key_label: string | null;
}

export interface Search {
  id: number;
  linkedin_url: string;
  status: SearchStatus;
  full_name: string | null;
  headline: string | null;
  emails: MergedContact[];
  phones: MergedContact[];
  created_at: string;
  finished_at: string | null;
  providers?: ProviderStep[];
}

export interface PublicKey {
  id: number;
  label: string;
  /** Masked (••••last4) — the full key never leaves the server. */
  preview: string;
  enabled: boolean;
  credits: number | null;
  creditsCheckedAt: string | null;
  /** When the key's credits next reset (ISO 8601), as last reported by the provider. */
  creditsResetAt: string | null;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  lastUsedAt: string | null;
}

export interface PublicProvider {
  id: string;
  name: string;
  website: string;
  docs: string;
  keyHelp: string;
  enabled: boolean;
  keys: PublicKey[];
  canCheckCredits: boolean;
  optionDefs: OptionDef[];
  options: Options;
}

export interface PublicSettings {
  /** Changes whenever the user's saved settings or key list change. Sent back with a save to detect conflicting edits. */
  version: string;
  general: { stopWhen: StopRule; publicUrl: string };
  /** Only admins can change the app-wide public URL. */
  canEditPublicUrl: boolean;
  stopRules: Record<StopRule, string>;
  publicUrl: string | null;
  providers: PublicProvider[];
  /** Email validation services, in the order they are tried. */
  validators: PublicProvider[];
}
