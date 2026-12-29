#!/usr/bin/env node
/**
 * Fixture server for `scripts/install-proof.mjs`.
 *
 * Serves a single listing page that can be flipped between two versions, so the install proof can
 * show a re-check that produces real drift. It binds to 127.0.0.1 on an ephemeral port and prints
 * one JSON line (`{"port":…}`) so the caller never has to guess a port.
 *
 *   node scripts/proof-fixture-server.mjs
 *   GET /partners/acme   → listing page (version 1 or 2)
 *   GET /__flip          → switch to the other version, reply {"version": n}
 *   GET /__state         → {"version": n, "requests": n}
 */

import { createServer } from 'node:http';

const PAGE_V1 = `<!doctype html><html lang="en"><head>
<title>Acme Sync — Partner Directory</title>
<meta name="description" content="Acme Sync keeps your CRM, billing and support tools in step with one API. Certified integrations, SOC 2 compliant, trusted by thousands of revenue teams.">
<meta property="og:site_name" content="Acme Sync">
<meta property="og:image" content="/logo.png">
<link rel="canonical" href="CANONICAL">
<script type="application/ld+json">{"@type":"Organization","name":"Acme Sync","category":"Data Integration"}</script>
</head><body><h1>Acme Sync</h1>
<p>Acme Sync is a certified integration platform that works with 40+ CRMs and billing systems.</p>
<a href="/partners">Partners</a><img src="/logo.png" alt="logo"></body></html>`;

const PAGE_V2 = PAGE_V1.replace(
  'Acme Sync is a certified integration platform that works with 40+ CRMs and billing systems.',
  'Acme Sync is an integration platform for enterprise revenue operations, now serving 900 customers.',
).replace('<a href="/partners">Partners</a>', '');

const state = { version: 1, requests: 0 };

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');

  if (url.pathname === '/__flip') {
    state.version = state.version === 1 ? 2 : 1;
    return send(res, 200, 'application/json', JSON.stringify({ version: state.version }));
  }
  if (url.pathname === '/__state') {
    return send(res, 200, 'application/json', JSON.stringify(state));
  }
  if (url.pathname === '/partners/acme') {
    state.requests += 1;
    const body = (state.version === 1 ? PAGE_V1 : PAGE_V2).replace(
      'CANONICAL',
      `http://127.0.0.1:${server.address().port}/partners/acme`,
    );
    return send(res, 200, 'text/html; charset=utf-8', body);
  }
  if (url.pathname === '/logo.png') {
    // A tiny valid PNG so the extractor sees a real image reference resolve; not fetched by default.
    return send(res, 200, 'image/png', Buffer.from('89504e470d0a1a0a', 'hex'));
  }
  return send(res, 404, 'text/html; charset=utf-8', '<!doctype html><title>Page Not Found</title><h1>Page Not Found</h1>');
});

function send(res, status, type, body) {
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

server.listen(0, '127.0.0.1', () => {
  process.stdout.write(`${JSON.stringify({ port: server.address().port })}\n`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
