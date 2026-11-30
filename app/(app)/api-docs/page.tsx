import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = { title: 'API Docs · Contact Finder' };

export default function ApiDocsPage() {
  return (
    <article className="api-docs">
      <h1>Email Finder API</h1>
      <p>Submit a LinkedIn profile URL and retrieve the email addresses the app finds. Requests run asynchronously.</p>
      <p><a href="/openapi.json">OpenAPI specification (JSON)</a></p>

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
        <p>HTTP 200 returns the current status and an array of email objects. Each object includes the address, its type (which can be <code>null</code>), verification status, and provider names.</p>
        <pre>{`{
  "id": 42,
  "url": "https://www.linkedin.com/in/example-person",
  "status": "done",
  "emails": [
    {
      "value": "person@example.com",
      "type": "work",
      "verified": true,
      "sources": ["Prospeo"]
    }
  ]
}`}</pre>
        <dl>
          <dt><code>running</code></dt><dd>The search is in progress. Results may be partial.</dd>
          <dt><code>done</code></dt><dd>At least one email was found.</dd>
          <dt><code>not_found</code></dt><dd>The search completed without finding an email.</dd>
          <dt><code>error</code></dt><dd>The search completed with a provider error.</dd>
        </dl>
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
