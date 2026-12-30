# Contact Finder

A Next.js app for Vercel. Paste a LinkedIn profile URL and get emails and phone numbers. Providers are tried in order (a "waterfall"): by default Prospeo, then Hunter.io, then Icypeas, ContactOut, Apollo.io, People Data Labs and Forager.ai (reorder them in Settings). It stops once it has what you need. Every search is saved to history in Postgres.

## Deploy to Vercel

1. Push this repo to GitHub and import it in Vercel.
2. Add a Postgres database. In the Vercel dashboard, go to **Storage → Create → Neon**, or use Supabase or any other Postgres. This sets `DATABASE_URL` / `POSTGRES_URL`. Use the **transaction-mode pooled** connection string (Supabase: the *Transaction pooler* URL on port `6543`, not the session pooler on `5432`, which runs out of clients with `EMAXCONNSESSION`). Tables are created automatically on the first request.
3. Optional but recommended: set `ADMIN_EMAIL` to your email (see [Accounts](#accounts)).
   Also set `CRON_SECRET` to a long random string (`openssl rand -hex 32`). It turns on the daily credit check (below).
4. Deploy, open the app, **create an account** (you become the admin), then open **Settings**, add your API keys (as many per platform as you like), click **Check all**. Settings save automatically as you change them.

The built-in providers answer synchronously. The engine also supports providers that deliver results by webhook (see [Adding another platform](#adding-another-platform)). For those, the app detects your production domain (`VERCEL_PROJECT_PRODUCTION_URL`) and has them post results back to `/api/callbacks/<provider>/<token>`. To use a custom domain, set `APP_URL` or fill in *Settings → Public app URL*.

## Accounts

Everyone needs an account, and an administrator has to authorize it before it can be used.

- **Register** at `/register` with name, email and password. New accounts are *waiting for approval*: they can sign in but only see a "waiting for approval" page.
- **Admin.** If `ADMIN_EMAIL` is set, the account registered with that email becomes the admin and is authorized automatically. Otherwise the **first account registered** becomes the admin. That first admin also takes over everything saved before accounts existed (API keys, settings, search history, integration keys), so upgrading an existing deployment loses nothing.
- **Users page** (`/admin`, admins only): **Authorize** or **Reject** new accounts, **Disable** an authorized user (they're signed out at once, and their integration keys stop working), **Make admin** / **Remove admin**, or **Delete** an account with all its data. **Manage keys** opens a user's API keys (below). An admin can't disable, demote or delete themselves, so there is always at least one admin.
- **Each user brings their own API keys.** Provider keys, provider order/options, the stop rule, search history and integration keys all belong to one user. Searches only ever use the keys of the user who started them, and users can't see each other's keys or searches. The *Public app URL* (for provider callbacks) is shared and only admins can change it.
- **Admins can manage every user's API keys.** *Users → Manage keys* (`/admin/users/<id>`) lets an admin add, rename, reorder, enable, disable, remove and credit-check a user's provider keys, change their provider settings and stop rule, and create or revoke their integration keys. Provider keys stay masked. The admin sees the full value of an integration key only when creating it. Searches stay private.
- **Two people editing the same settings.** Settings saves carry a version. If the user and an admin (or two tabs) edit at the same time, the later save is refused with *Reload settings* instead of overwriting the other's changes.
- **Security.** Passwords are hashed with scrypt. Sessions are random tokens in an `HttpOnly`, `SameSite=Lax` cookie (30 days), and only their SHA-256 is stored. State-changing requests from another origin are rejected. Saved provider keys are never sent back to the browser; only the last 4 characters are shown. Integration keys are stored in full so their owner can view them again; they are only sent for one key at a time on request, never in lists, and never to an admin except when that admin creates the key. There is no login rate limiting yet, so use strong passwords.

Provider webhooks (`/api/callbacks/...`) don't need a session; each step has its own unguessable callback token.

## Run locally

```bash
docker run -d --name cf-pg -e POSTGRES_PASSWORD=pg -e POSTGRES_DB=contacts -p 55432:5432 postgres:16-alpine
cp .env.example .env.local     # set DATABASE_URL=postgres://postgres:pg@localhost:55432/contacts
npm install
npm run dev                    # http://localhost:3000
```

Locally there's no public URL, so webhook-based providers (none are built in) can't receive callbacks. To test one locally, run a tunnel (e.g. `ngrok http 3000`) and paste its URL into *Settings → Public app URL*.

## How a search works (serverless design)

Vercel functions are short-lived and don't share memory, so all search state is stored in Postgres. Any function invocation can pick up where the last one stopped.

```
POST /api/searches            create search + one 'pending' step per enabled provider → respond 201
  └─ after(): advance()       lock the search row, claim the next pending step, call the provider, repeat
        ├─ sync result        → store it, check the stop rule, continue / finish
        └─ webhook provider   → step becomes 'waiting' (deadline = now + wait time), stop
POST /api/callbacks/:p/:token → store the result → after(): advance() continues with the next provider
GET  /api/searches/:id        UI polls every 1.5s; also times out overdue callbacks and resumes stalled searches
```

- **Stop rule** (Settings): *email AND phone* (default), *email only*, or *always query every provider*.
- **Saves credits.** Later providers are skipped once the rule is met. Prospeo is only asked to reveal a mobile number (10 credits) if no phone has been found yet.
- **Multiple API keys per platform.** Keys are tried top to bottom. If a key is out of credits, invalid, disabled or rate-limited, the same platform is retried immediately with the next key, and the search records which key answered. Keys that ran out or failed in the last 24h (or are known to have 0 credits) are moved to the end of the order automatically, so they don't waste time on later searches. A key that recovers is used again as soon as it succeeds or passes a credit check.
- **Daily credit check.** Once a day (06:00 UTC, set in `vercel.json`) Vercel Cron calls `GET /api/cron/check-credits`, which checks the remaining credits of every saved key whose platform supports it (keys of authorized users, enabled or not). Settings shows each key's credits and when they were last checked. Keys checked in the last 20 hours, for example with *Check*, are skipped. A key that turns out to be out of credits or invalid is marked like a failed search would mark it. The endpoint needs `Authorization: Bearer $CRON_SECRET`; without `CRON_SECRET` it refuses every request. Not on Vercel? Call it once a day from any scheduler with that header. Code: `lib/credit-check.ts`.
- **Merged results.** Contacts are de-duplicated, and each one shows which providers found it, plus a *verified* badge when available.
- **Email validation.** If you add an email validation service in Settings, every email found is checked before the stop rule is applied. See [Email validation](#email-validation).
- **Robust.** A late callback is still saved to history. A step killed by the function time limit is marked *interrupted* and the waterfall continues. Running `advance()` concurrently is safe because of the row lock.
- **History.** Searchable and paginated. Click a row to reopen it, view each provider's raw API response, or **Export CSV**.

## Provider notes

| | Prospeo | Hunter.io | Icypeas |
|---|---|---|---|
| Endpoint | `POST https://api.prospeo.io/enrich-person` | `GET https://api.hunter.io/v2/email-finder?linkedin_handle=…` | 1. `GET https://app.icypeas.com/api/scrape/profile?url=…` (name + current company) 2. `POST /api/email-search` `{ firstname, lastname, domainOrCompany }`, polled with `POST /api/bulk-single-searchs/read` 3. optional `POST /api/sync/phone-search` `{ profileUrl }` |
| Auth header | `X-KEY` | `X-API-KEY` | `Authorization: <key>` (no `Bearer`) |
| Mode | Synchronous | Synchronous (retries while Hunter answers 202) | Synchronous profile scrape and phone search; the email search is polled every 3s for up to 60s |
| Finds | Email + mobile | Work email (phone rarely) | Work email + phone (optional) |
| Cost | Email: 1 credit. Mobile: 10 credits. No match: free. Same person again within 90 days: free | 1 credit, only when an email is found. Skipped by default once an email is found | Profile: 1.5 credits. Email: 1 credit when found. Phone: 20 credits when found (off by default) |
| Credits check | `GET /account-information` | `GET /v2/account` | Not available: Icypeas's only credits endpoint needs the account email, not just the key |
| Rate limit | Per plan (HTTP 429 → automatic backoff) | 15 req/s, 500 req/min | Email search 10 req/s, result reads 30/min, profile scrape 20 req/s (HTTP 429 → automatic backoff) |

**ContactOut** uses `GET https://api.contactout.com/v1/people/linkedin` with the API token in the `token` header. It requests personal and work emails, including real-time work email verification, for one LinkedIn profile. A successful email lookup costs one email credit. Phone lookup is disabled. By default, ContactOut skips a lookup when a usable email was already found. Its `GET /v1/stats` endpoint supplies the remaining email credits (prepaid or postpaid). A ContactOut key is disabled automatically when a credit check reports exactly 0 or 100 credits, or a search fails because it is out of credits. An exhausted key can also answer normally but return only the placeholder addresses `email1@example.com` and/or `email2@gmail.com`; that counts as out of credits too, so the placeholders are never saved and the lookup is retried with the next enabled key. It stays disabled until you turn it back on in Settings, and the next check disables it again if the balance is still 0 or 100. [API documentation](https://contactout.com/api_docs/).

The next three are used for **emails only**: phone lookups are off, and by default each one is skipped when a usable email was already found.

| | Apollo.io | People Data Labs | Forager.ai |
|---|---|---|---|
| Endpoint | `POST https://api.apollo.io/api/v1/people/match?linkedin_url=…` | `GET https://api.peopledatalabs.com/v5/person/enrich?profile=…` | 1. `GET https://api-v2.forager.ai/api/users/current/` (account ID, free) 2. `POST /api/v2/{account}/datastorage/person_contacts_lookup/work_emails/`, polled every 5s for up to 60s 3. `POST /api/{account}/datastorage/person_contacts_lookup/personal_emails/` when there is no work email (optional) |
| Auth header | `x-api-key` | `X-Api-Key` | `X-API-KEY` (the account ID is looked up from the key) |
| Finds | Work + personal emails (no personal emails for people in GDPR regions) | Work email + recommended personal email | Work email, else personal email |
| Cost | 1 credit per match; none without a match | 1 credit per match. By default a profile without an email doesn't count as a match | 5 credits per work email, 5 per personal lookup, only when found |
| Credits check | `POST /usage_stats/credit_usage_stats` (the key needs access to it, or must be a master key) | The `x-totallimit-remaining` response header, read from a request without parameters | `GET /api/users/current/` |
| Good to know | The key needs access to `people/match` | The free plan hides email addresses, so it finds nothing | Bad keys get HTTP 403, not 401 |

## Email validation

*Settings → Email validation* lists the validation services: emailvalidation.io, BounceZero and Emailable. Add API keys and reorder them the same way as the finders. Several keys per service work, with the same failover.

- **When.** Inside the waterfall, right after a provider returns emails and before the stop rule is checked. An email found by several providers is checked once. Late webhook results are checked too.
- **Which service.** The first enabled service with a key. If it can't answer (key out of credits, invalid or rate-limited → next key; other error or an *unknown* result → next service), the next one is tried.
- **Verdicts.** `valid`, `risky` (catch-all, role address, …), `invalid` (bounces, disposable, spam trap) or `unknown` (no service could answer). The result card shows the verdict as a badge on each email. Hover it to see the reason. *Search details* below the results links to the raw responses.
- **Invalid emails** stay in the results, struck through and listed last, but don't count as found. The stop rule ignores them, Hunter's "skip when an email was found" ignores them, and a search whose only emails are invalid (and no phone) ends as *not found*. The CSV export puts them in a separate *Invalid emails* column. `unknown` emails count as found, so a validator outage doesn't make every search run every provider.
- With no validation service set up, nothing changes.

| | emailvalidation.io | BounceZero | Emailable |
|---|---|---|---|
| Endpoint | `GET https://api.emailvalidation.io/v1/info?email=…` | `POST https://api.bouncezero.io/api/v1/verify` `{ email }` | `GET https://api.emailable.com/v1/verify?email=…` (HTTP 249 "try again" → asked again twice, 3s apart, then *unknown*) |
| Auth header | `apikey` | `X-API-Key` | `Authorization: Bearer <key>` (secret key `live_…`; `test_…` keys give simulated answers) |
| Verdict mapping | `status`: valid → valid · catch_all, risky → risky · invalid, do_not_mail, spamtrap, abuse → invalid · unknown → unknown | `metadata.internal_classification`: verified, likely_valid → valid · catch_all, risky → risky · invalid, disposable, spamtrap → invalid · unknown, error → unknown | `state`: deliverable → valid · risky → risky · undeliverable → invalid · unknown → unknown. Detail: disposable / accept_all / role when flagged, else `reason` |
| Bulk | — (its bulk API is asynchronous and can take hours, so addresses are checked one at a time) | `POST https://api.bouncezero.io/api/v1/verify/batch` `{ emails }`: up to 100 addresses in one synchronous call | — (`POST /v1/batch` is asynchronous, so addresses are checked one at a time) |
| Cost | 1 request for a definite answer. *unknown* is free within a fair-use allowance | 1 credit, refunded when the address couldn't be verified | 1 credit, refunded for *unknown* results. Credits don't expire |
| Options | Catch-all detection (plan-dependent), SMTP time limit (3–60s, default 20) | — | Accept-all detection (slower, off by default), time limit (2–10s, default 5) |
| Credits check | `GET /v1/status` (monthly quota + credit packs) | `GET /api/v1/user/balance` | `GET /v1/account` (`available_credits`) |

When several emails are validated together (a search that found more than one, or a bulk request to the [validation API](#email-validation-api)), a service with a batch call (`validateBatch`, BounceZero) gets them all in one call. Emails it leaves out, or that it answers *unknown*, go to the next service as usual.

To add another service, create `lib/validators/<id>.ts` exporting a `Validator` (see `lib/types.ts`) and add it to `lib/validators/index.ts`. Give it `validateBatch` and `batchLimit` if it can check a list in one synchronous call.

## Adding another platform

1. Create `lib/providers/<id>.ts` that exports a `Provider` (see `lib/types.ts`; `prospeo.ts` is the simplest template):
   - `id`, `name`, `website`, `docs`, `keyHelp`, `options[]`. These are rendered automatically in Settings.
   - `lookup({ linkedinUrl, apiKey, options, need, callbackUrl })` returns `{ found, person, emails, phones, ... }`, or `{ waiting: true }` if results will arrive by webhook.
   - Optional: `parseCallback(body, ctx)` for webhook APIs, served at `/api/callbacks/<id>/<token>`. It may be async (e.g. to fetch the results with a follow-up request) and can return `{ waiting: true }` again after sending a follow-up request.
   - Optional: `credits(apiKey)`.
2. Add it to the list in `lib/providers/index.ts`.

Its API keys are managed on the Settings page like the others.

## Project layout

```
app/                     pages ((app)/ = signed-in pages, /login, /register, /pending) and API route handlers
components/              React client components (SearchView, ResultCard, SettingsView)
lib/waterfall.ts         the resumable waterfall engine
lib/providers/           one file per platform + registry
lib/validators/          one file per email validation service + registry
lib/validation.ts        runs the validators (order, key failover, unknown → next service)
lib/settings.ts          provider order / options (stored in Postgres)
lib/keys.ts              API keys per provider: ordering, failover, health (credits / last error)
lib/searches.ts          history queries (per user)
lib/auth.ts              accounts, passwords, sessions, request guards (requireUser / requireAdmin)
lib/users.ts             admin user management (their keys: app/api/admin/users/[id]/)
lib/db.ts                Postgres client + auto-created schema
test/                    unit tests + engine tests against real Postgres
```

## Tests

```bash
npm test                                   # unit tests (providers, merging, URL parsing)
TEST_DATABASE_URL=postgres://postgres:pg@localhost:55432/contacts_test npm test   # + engine tests
npm run typecheck
```

The engine tests cover email validation (invalid emails don't stop the waterfall, fallback to the next validator, an email found twice is checked once, the validation claim, late results), key failover and demotion, saving the key list (add, rename, reorder, delete, reject duplicates, raw keys never exposed), migration from the old single-key setting, the stop rule, the fall-through to the next provider, error handling, the callback-then-resume flow, a callback arriving before the provider's 201 response, timeouts with late results, concurrent `advance()` calls, interrupted steps, and history search and paging.

## Email finder API

Open **API Docs** at `/api-docs` for the integration guide. Import `/openapi.json` into platforms that support OpenAPI.

Sign in, open **API Keys**, and create a labeled key for each integration. Your active keys stay listed there: use **Show** or **Copy** to see a key again (keys created before this feature only had their hash saved, so create a replacement for those). Revoking a key erases it. To rotate a key, create a replacement, update the integration, then revoke the original.

Integration keys belong to the user who created them. Searches made with a key use that user's provider API keys and appear in their history. If an admin disables the user, their integration keys are rejected with HTTP 403. Send requests from your integration's backend over HTTPS.

```sh
curl -X POST "$BASE_URL/api/v1/email-searches" \
  -H "Authorization: Bearer $CONTACT_FINDER_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://www.linkedin.com/in/username"}'
```

The response is HTTP 202 with an `id`, normalized `url`, and `status: "running"`. Poll the URL in the `Location` header with the same key.

```sh
curl "$BASE_URL/api/v1/email-searches/$SEARCH_ID" \
  -H "Authorization: Bearer $CONTACT_FINDER_API_KEY"
```

The poll response includes `id`, `url`, `status`, and `emails`. Status values are `running`, `done`, `not_found`, and `error`. An invalid or revoked key returns 401. An unknown search or a search started with a different key returns 404.

### Email validation API

Integrations can also validate addresses they already have, such as ones built from a person's name and the company's email format. Validation uses the key owner's validators (Settings → Email validation), in order, with the same key failover. Nothing is stored, and the answer comes back in the same request.

```sh
curl "$BASE_URL/api/v1/email-validations" -H "Authorization: Bearer $CONTACT_FINDER_API_KEY"
# { "validators": [{ "id": "bouncezero", "name": "BounceZero", "bulk": true }], "bulk": true, "maxBatch": 20 }

curl -X POST "$BASE_URL/api/v1/email-validations" \
  -H "Authorization: Bearer $CONTACT_FINDER_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"emails":["jane.doe@example.com","jdoe@example.com"]}'
# { "bulk": true, "results": [{ "email": "jane.doe@example.com", "validation": { "status": "valid", "by": "bouncezero", … } }, …] }
```

**Bulk validation** (`bulk: true`, up to `maxBatch` = 20 addresses per request) is available when a validator can check a list in one call (BounceZero). Otherwise `maxBatch` is 1: send `{ "email": … }`, one address per request. More than `maxBatch` addresses returns 400 with `maxBatch` in the body. No validator set up returns 400. Results follow the order sent. A malformed address is `invalid` with detail `invalid_syntax` and costs no credit. Code: `app/api/v1/email-validations/route.ts`. Tests: `test/validation-api.test.ts`.
