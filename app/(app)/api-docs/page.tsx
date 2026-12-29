import type { Metadata } from 'next';
import Link from 'next/link';
import PageHeader from '@/components/PageHeader';

export const metadata: Metadata = { title: 'API Docs · Contact Finder' };

export default function ApiDocsPage() {
  return (
    <article className="api-docs">
      <PageHeader title="Email Finder API">
        <p>Submit a LinkedIn profile URL and retrieve the email addresses the app finds. Requests run asynchronously.</p>
        <p><a href="/openapi.json">OpenAPI specification (JSON)</a></p>
      </PageHeader>

      <section className="card">
        <h2>Authentication</h2>
        <p>Create an integration key on the <Link href="/api-keys">API Keys</Link> page. Store it as a secret on your platform and send it with both requests. Searches made with your key use the provider API keys in your Settings and appear in your search history.</p>
        <p><code>Authorization: Bearer YOUR_API_KEY</code></p>
        <p>Set <code>BASE_URL</code> to your Contact Finder deployment origin, such as <code>https://contacts.example.com</code>. If your platform imports the OpenAPI file, select that origin as the server and configure Bearer authentication with your key.</p>
        <pre>{`BASE_URL='https://contacts.example.com'
CONTACT_FINDER_API_KEY='your-generated-key'`}</pre>
      </section>

      <section className="card">
        <h2>1. Start a search</h2>
        <p><code>POST /api/v1/email-searches</code></p>
        <p>Send JSON with a required <code>url</code> string containing a LinkedIn personal profile URL.</p>
        <pre>{`curl -X POST "$BASE_URL/api/v1/email-searches" \\
  -H "Authorization: Bearer $CONTACT_FINDER_API_KEY" \\
  -H 'Content-Type: application/json' \\
  -d '{"url":"https://www.linkedin.com/in/example-person"}'`}</pre>
        <p>HTTP 202 returns the search ID and normalized URL. The <code>Location</code> header gives the relative URL to poll.</p>
        <pre>{`{
  "id": 42,
  "url": "https://www.linkedin.com/in/example-person",
  "status": "running"
}`}</pre>
      </section>

      <section className="card">
        <h2>2. Poll for results</h2>
        <p><code>GET /api/v1/email-searches/&#123;id&#125;</code></p>
        <p>Use the same key and the ID returned by the POST. While the status is <code>running</code>, wait a few seconds between requests and set a polling deadline in your integration.</p>
        <pre>{`curl "$BASE_URL/api/v1/email-searches/42" \\
  -H "Authorization: Bearer $CONTACT_FINDER_API_KEY"`}</pre>
        <p>HTTP 200 returns the current status and an array of email objects. Each object includes the address, its type (which can be <code>null</code>), verification status, and provider names. If the account has an email validation service set up in Settings, each email also gets a <code>validation</code> object once it has been checked.</p>
        <pre>{`{
  "id": 42,
  "url": "https://www.linkedin.com/in/example-person",
  "status": "done",
  "emails": [
    {
      "value": "person@example.com",
      "type": "work",
      "verified": true,
      "sources": ["Prospeo"],
      "validation": {
        "status": "valid",
        "by": "bouncezero",
        "detail": "verified",
        "score": 97,
        "checkedAt": "2026-12-09T10:15:00.000Z"
      }
    }
  ]
}`}</pre>
        <dl>
          <dt><code>running</code></dt><dd>The search is in progress. Results may be partial.</dd>
          <dt><code>done</code></dt><dd>At least one email was found that is not invalid.</dd>
          <dt><code>not_found</code></dt><dd>The search completed without finding an email, or every email it found failed validation.</dd>
        </dl>
        <p><code>validation.status</code> is one of:</p>
        <dl>
          <dt><code>valid</code></dt><dd>The mailbox exists.</dd>
          <dt><code>risky</code></dt><dd>May be deliverable, for example a catch-all domain or a role address. <code>detail</code> says why.</dd>
          <dt><code>invalid</code></dt><dd>Will bounce, or must not be mailed (disposable, spam trap). These emails are listed last.</dd>
          <dt><code>unknown</code></dt><dd>No validation service could give an answer. The email still counts as found.</dd>
          <dt><code>error</code></dt><dd>The search completed with a provider error.</dd>
        </dl>
      </section>

      <section className="card">
        <h2>3. Validate email addresses</h2>
        <p><code>GET /api/v1/email-validations</code> · <code>POST /api/v1/email-validations</code></p>
        <p>Checks addresses you already have, for example ones built from a person&apos;s name and the company&apos;s email format, with the email validation services in your Settings (in their order, with the same key failover as searches). Nothing is stored. The answer comes back in the same request.</p>
        <p><strong>Bulk validation</strong> is available when one of your validators can check a list in one call (BounceZero). You can then send up to <code>maxBatch</code> addresses per request, for example every candidate address at one company. Otherwise <code>maxBatch</code> is 1 and addresses are validated one per request. Ask first:</p>
        <pre>{`curl "$BASE_URL/api/v1/email-validations" \\
  -H "Authorization: Bearer $CONTACT_FINDER_API_KEY"

{ "validators": [{ "id": "bouncezero", "name": "BounceZero", "bulk": true }], "bulk": true, "maxBatch": 20 }`}</pre>
        <pre>{`curl -X POST "$BASE_URL/api/v1/email-validations" \\
  -H "Authorization: Bearer $CONTACT_FINDER_API_KEY" \\
  -H 'Content-Type: application/json' \\
  -d '{"emails":["jane.doe@example.com","jdoe@example.com"]}'`}</pre>
        <p>HTTP 200 returns one result per address, in the order sent, with the same <code>validation</code> object as search results. A malformed address is <code>invalid</code> with detail <code>invalid_syntax</code> and costs no credit.</p>
        <pre>{`{
  "bulk": true,
  "results": [
    { "email": "jane.doe@example.com", "validation": { "status": "valid", "by": "bouncezero", "detail": "verified", "score": 97, "checkedAt": "…" } },
    { "email": "jdoe@example.com", "validation": { "status": "invalid", "by": "bouncezero", "detail": "invalid", "score": 2, "checkedAt": "…" } }
  ]
}`}</pre>
        <p>HTTP 400 when no validator is set up, or when more than <code>maxBatch</code> addresses are sent (the error then includes <code>maxBatch</code>).</p>
      </section>

      <section className="card">
        <h2>HTTP errors</h2>
        <p>Failed requests return JSON in the form <code>{'{"error":"message"}'}</code>.</p>
        <dl>
          <dt>400</dt><dd>Invalid profile URL or search ID, or no enabled provider with a configured key.</dd>
          <dt>401</dt><dd>Missing, invalid, or revoked integration key.</dd>
          <dt>403</dt><dd>The account that owns the key is not authorized (waiting for approval or disabled by an administrator).</dd>
          <dt>404</dt><dd>The search could not be found with the supplied key.</dd>
          <dt>500</dt><dd>Unexpected server error.</dd>
        </dl>
        <p>Each successful POST creates a new search. Keep the returned ID and use GET for subsequent requests.</p>
      </section>
    </article>
  );
}
