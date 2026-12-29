/** Shared fixtures for the presencekit test suite. */

export const PAGE_V1 = `<!doctype html>
<html lang="en">
<head>
  <title>Acme Sync — Partner Directory</title>
  <meta name="description" content="Acme Sync keeps your CRM, billing and support tools in step with one API. Certified integrations, SOC 2 compliant, trusted by thousands of revenue teams." />
  <meta property="og:site_name" content="Acme Sync" />
  <meta property="og:image" content="/assets/logo-512.png" />
  <link rel="canonical" href="https://directory.example.com/partners/acme-sync" />
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Organization",
    "name": "Acme Sync",
    "description": "Acme Sync integrates with your CRM so revenue teams stop re-keying data.",
    "category": "Data Integration",
    "sameAs": ["https://acme.example"]
  }
  </script>
</head>
<body>
  <nav aria-label="breadcrumb"><ol>
    <li><a href="/partners">Partners</a></li>
    <li>Integration Platforms</li>
  </ol></nav>
  <h1>Acme Sync</h1>
  <p>Acme Sync is a certified integration platform that works with 40+ CRMs &amp; billing systems.</p>
  <h2>Details</h2>
  <p>Founded in 2019, the company serves customers in North America and Europe.</p>
  <p>Its SOC 2 Type II report is available on request.</p>
  <a href="/partners/acme-sync/pricing">Pricing</a>
  <a href="https://acme.example/docs">Docs</a>
  <img src="/assets/logo-512.png" alt="Acme Sync logo" />
</body>
</html>`;

/** Same listing, materially changed description, one link removed, an extra claim. */
export const PAGE_V2 = PAGE_V1.replace(
  'Acme Sync keeps your CRM, billing and support tools in step with one API. Certified integrations, SOC 2 compliant, trusted by thousands of revenue teams.',
  'Acme Sync unifies CRM, billing and support data for enterprise revenue operations, now serving 900 customers worldwide.',
)
  .replace(
    'Acme Sync is a certified integration platform that works with 40+ CRMs &amp; billing systems.',
    'Acme Sync is an integration platform for enterprise revenue operations, now serving 900 customers worldwide.',
  )
  .replace('  <a href="/partners/acme-sync/pricing">Pricing</a>\n', '');

/** Cosmetic-only change: whitespace and entity churn, same words. */
export const PAGE_V1_COSMETIC = PAGE_V1.replace(
  'Acme Sync is a certified integration platform that works with 40+ CRMs &amp; billing systems.',
  'Acme Sync is a certified integration platform that works with 40+ CRMs  &amp;   billing systems.',
);

/** Page is gone: 404 with a stub body. */
export const PAGE_404 = '<!doctype html><html><head><title>Not found</title></head><body><h1>Not found</h1></body></html>';

export function fakeResponse(url, body, status = 200, extra = {}) {
  return {
    url,
    finalUrl: url,
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    body,
    bytes: Buffer.byteLength(body, 'utf8'),
    fetchedAt: new Date().toISOString(),
    durationMs: 12,
    redirects: [],
    attempts: 1,
    ...extra,
  };
}

/** Fetcher port double: maps URL → body, so the engine can be tested without HTTP. */
export function fakeFetcher(routes) {
  const calls = [];
  return {
    calls,
    async fetch(request) {
      calls.push(request.url);
      const entry = routes[request.url] ?? routes.default;
      if (!entry) throw new Error(`no route for ${request.url}`);
      if (typeof entry === 'function') return entry(request);
      if (typeof entry === 'string') return fakeResponse(request.url, entry);
      return fakeResponse(request.url, entry.body ?? '', entry.status ?? 200, entry.extra ?? {});
    },
  };
}
