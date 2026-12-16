/**
 * Email validation services, tried in the user's order (Settings → Email validation).
 *
 * To add one: create `lib/validators/<id>.ts` exporting a `Validator` (see lib/types.ts):
 *   id, name, website, docs, keyHelp, options[]   -> rendered automatically in Settings
 *   validate(email, apiKey, options)              -> { status: valid|risky|invalid|unknown, detail, score, raw }
 *   credits(apiKey)                               (optional, powers "Check credits")
 * then add it to the list below. Ids must not clash with provider ids: both share the api_keys table.
 */
import type { Validator } from '../types';
import emailvalidation from './emailvalidation';
import bouncezero from './bouncezero';
import emailable from './emailable';

export const validators: Validator[] = [emailvalidation, bouncezero, emailable];
export const validatorById: Record<string, Validator> = Object.fromEntries(validators.map((v) => [v.id, v]));
