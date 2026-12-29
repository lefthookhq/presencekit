/**
 * End-to-end demonstration against a real HTTP server whose page content we can
 * change between checks: import → check → diff, using the shipped CLI.
 *
 * Run from the repo root: node scripts/demo-drift.mjs
 */
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const run = promisify(execFile);
const cli = new URL('../dist/cli/main.js', import.meta.url).pathname;

const page = (description, links) => `<!doctype html>
<html lang="en"><head>
<title>Acme Sync — Partner Directory</title>
<meta name="description" content="${description}">
<meta property="og:site_name" content="Acme Sync">
<meta property="og:image" content="/logo-512.png">
<link rel="canonical" href="URL">
<script type="application/ld+json">{"@type":"Organization","name":"Acme Sync","category":"Data Integration"}</script>
</head><body>
<nav aria-label="breadcrumb"><ol><li>Partners</li><li>Integration Platforms</li></ol></nav>
<h1>Acme Sync</h1>
<p>${description}</p>
${links.map((href) => `<a href="${href}">${href}</a>`).join('\n')}
<img src="/logo-512.png" alt="Acme Sync"></body></html>`;

const v1 = page(
  'Acme Sync keeps your CRM, billing and support tools in step with one API. Certified integrations, SOC 2 compliant, trusted by thousands of revenue teams.',
  ['/partners', '/pricing', 'https://docs.acme.example'],
);
const v2 = page(
  'Acme Sync unifies revenue operations data for enterprises, now serving 900 customers worldwide.',
  ['/partners', 'https://docs.acme.example'],
);

let body = v1;
let origin = '';
const server = createServer((req, res) => {
  if (req.url === '/robots.txt') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('User-agent: *\nCrawl-delay: 0\n');
    return;
  }
  const html = body.replaceAll('URL', `${origin}/partners/acme-sync`);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
origin = `http://127.0.0.1:${server.address().port}`;
const url = `${origin}/partners/acme-sync`;
const store = `fs:${await mkdtemp(join(tmpdir(), 'presencekit-demo-'))}`;
const args = ['--store', store, '--owner', 'demo', '--min-interval', '50'];

const step = async (label, argv) => {
  const { stdout } = await run('node', [cli, ...argv]);
  console.log(`\n$ presencekit ${argv.filter((a) => !a.startsWith('fs:')).join(' ')}\n${stdout.trim()}`);
};

await step('import', ['import', url, ...args]);
body = v2;
await step('check after the page changed', ['check', url, ...args]);
await step('diff', ['diff', url, ...args]);
await step('show (checks that produced each score)', ['show', url, ...args]);

await new Promise((resolve) => server.close(resolve));
await rm(store.slice(3), { recursive: true, force: true });
