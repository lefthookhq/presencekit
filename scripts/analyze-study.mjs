#!/usr/bin/env node
/**
 * Classifies a `presencekit import --json` run and reports the failure histogram.
 *
 *   node dist/cli/main.js import --from-file .data/study.json --store fs:.data/study --owner you --json > .data/run.json
 *   node scripts/analyze-study.mjs .data/run.json [--markdown .data/study-report.md]
 *
 * Classes are decided from what the import actually recorded — HTTP status, the fetch error text,
 * the final URL, and the distilled facts — never from a guess about the site.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';

const args = process.argv.slice(2);
const input = args[0];
if (!input) {
  console.error('usage: analyze-study.mjs <import-run.json> [--markdown <out.md>] [--json <out.json>]');
  process.exit(2);
}
const markdownOut = valueAfter('--markdown');
const jsonOut = valueAfter('--json');

function valueAfter(flag) {
  const index = args.indexOf(flag);
  return index === -1 ? null : args[index + 1] ?? null;
}

const raw = await readFile(input, 'utf8');
let results;
try {
  results = JSON.parse(raw);
} catch (error) {
  console.error(`${input} is not valid JSON (the run may have been interrupted): ${error.message}`);
  process.exit(2);
}
if (!Array.isArray(results)) {
  console.error('expected the JSON array printed by `presencekit import --json`');
  process.exit(2);
}

const AUTH = /(sign in|sign-in|log in|login|password|single sign|sso|create an account|authoriz)/i;
const SOFT_404 = /(not found|404|page (does not|doesn't) exist|no longer available|removed|page unavailable)/i;
const TIMEOUT = /(timeout|timed out|etimedout|aborterror|the operation was aborted)/i;
const DNS = /(enotfound|eai_again|getaddrinfo|dns)/i;
const TLS = /(certificate|ssl|tls|cert_)/i;
const ROBOTS = /blocked by robots/i;
const REFUSED = /(econnrefused|econnreset|socket hang up)/i;
const NON_HTML = /(pdf|officedocument|msword|octet-stream)/i;
const WAF = /(just a moment|access denied|forbidden|challenged|technical difficulties|captcha|are you a robot|request blocked)/i;

function classify(result) {
  const observation = result.observation;
  const error = typeof result.error === 'string' ? result.error : '';
  if (!observation) {
    if (ROBOTS.test(error)) return 'policy-blocked';
    if (TIMEOUT.test(error)) return 'timeout';
    if (DNS.test(error)) return 'dns-failure';
    if (TLS.test(error)) return 'tls-failure';
    if (REFUSED.test(error)) return 'connection-refused';
    return error ? 'fetch-failed-other' : 'no-observation';
  }
  const status = observation.httpStatus;
  if (status === 404 || status === 410) return 'dead-404';
  if (status >= 500) return 'server-error-5xx';
  if (status === 401 || status === 403) {
    // A 403 from a site with a WAF title is a bot challenge, not an authentication wall; the
    // difference decides whether a browser-backed fetch adapter would help or not.
    const heading = [observation.facts?.title, observation.facts?.name, observation.facts?.headings?.[0]]
      .filter(Boolean)
      .join(' ');
    return WAF.test(heading) ? 'blocked-bot-challenge' : 'blocked-auth-wall';
  }
  if (status === 429) return 'rate-limited-429';
  if (status >= 300) return 'redirect-unresolved';
  if (status < 200) return 'odd-status';

  // 2xx from here: judge the content, not the status code.
  const facts = observation.facts;
  const heading = [facts.title, facts.name].filter(Boolean).join(' ');
  const description = facts.description ?? '';
  const requested = new URL(observation.url);
  let final;
  try {
    final = new URL(observation.fetch.finalUrl);
  } catch {
    final = requested;
  }
  const requestedPath = requested.pathname.replace(/\/+$/, '') || '/';
  const finalPath = final.pathname.replace(/\/+$/, '') || '/';

  // A sign-in wall is a page *about* authenticating, not a page that mentions signing in.
  if (AUTH.test(heading) && description.length < 120) return 'login-wall';
  if (SOFT_404.test(heading) || SOFT_404.test(description)) return 'soft-404';
  if (NON_HTML.test(String(observation.contentType ?? ''))) return 'non-html-document';
  if (requestedPath !== finalPath && (finalPath === '/' || finalPath.split('/').length <= 2)) {
    return 'deeplink-rotted';
  }
  if (!facts.name && !facts.title && !facts.description) return 'parse-failure';
  return 'clean';
}

const buckets = new Map();
const hosts = new Map();
for (const result of results) {
  const klass = classify(result);
  const url = result?.listing?.url ?? '(unknown)';
  if (!buckets.has(klass)) buckets.set(klass, []);
  buckets.get(klass).push({
    url,
    name: result?.listing?.name ?? null,
    status: result?.observation?.httpStatus ?? null,
    finalUrl: result?.observation?.fetch?.finalUrl ?? null,
    error: result?.error ?? null,
    descriptionLength: (result?.observation?.facts?.description ?? '').length,
  });
  try {
    const host = new URL(url).host.replace(/^www\./, '');
    hosts.set(host, (hosts.get(host) ?? 0) + 1);
  } catch {
    /* ignore */
  }
}

const order = [
  'clean',
  'deeplink-rotted',
  'login-wall',
  'soft-404',
  'non-html-document',
  'dead-404',
  'blocked-bot-challenge',
  'blocked-auth-wall',
  'policy-blocked',
  'rate-limited-429',
  'redirect-unresolved',
  'odd-status',
  'timeout',
  'dns-failure',
  'tls-failure',
  'connection-refused',
  'parse-failure',
  'fetch-failed-other',
  'no-observation',
];
const present = [...new Set([...order, ...buckets.keys()])].filter((klass) => buckets.has(klass));
const total = results.length;
const clean = buckets.get('clean')?.length ?? 0;

// Three kinds of outcome, and they are not interchangeable:
//   blocked   — the page exists, access was refused or policy forbade it
//   state     — the program is alive but the pin rotted (actionable, not an error)
//   failure   — we looked and something is actually wrong
const BLOCKED = ['blocked-bot-challenge', 'blocked-auth-wall', 'policy-blocked'];
const STATES = ['deeplink-rotted'];
const count = (classes) => classes.reduce((sum, klass) => sum + (buckets.get(klass)?.length ?? 0), 0);

const health = { healthy: 0, degraded: 0, unhealthy: 0, unknown: 0 };
const axisByStatus = { allowed: {}, content: {}, performance: {} };
for (const result of results) {
  for (const score of result?.health ?? []) {
    axisByStatus[score.axis][score.status] = (axisByStatus[score.axis][score.status] ?? 0) + 1;
  }
}

const lines = [];
lines.push(`# Import run: ${total} URLs`);
lines.push('');
lines.push(`Clean: ${clean}/${total} (${((clean / total) * 100).toFixed(0)}%) · distinct hosts: ${hosts.size}`);
lines.push('');
lines.push(
  `Blocked (page exists, access refused): ${count(BLOCKED)} · product states (link rotted): ${count(STATES)} · ` +
    `failures: ${total - clean - count(BLOCKED) - count(STATES)}`,
);
lines.push('');
lines.push('| Class | Count | Share |');
lines.push('|---|---|---|');
for (const klass of present) {
  const count = buckets.get(klass).length;
  lines.push(`| ${klass} | ${count} | ${((count / total) * 100).toFixed(0)}% |`);
}
lines.push('');
lines.push('| Axis | Statuses |');
lines.push('|---|---|');
for (const [axis, statuses] of Object.entries(axisByStatus)) {
  lines.push(`| ${axis} | ${Object.entries(statuses).map(([status, count]) => `${status} ${count}`).join(', ') || '—'} |`);
}
for (const klass of present) {
  if (klass === 'clean') continue;
  lines.push('');
  lines.push(`## ${klass} (${buckets.get(klass).length})`);
  lines.push('');
  for (const item of buckets.get(klass)) {
    const detail = [
      item.status === null ? null : `HTTP ${item.status}`,
      item.finalUrl && item.finalUrl !== item.url ? `→ ${item.finalUrl}` : null,
      item.error ? `error: ${item.error.slice(0, 120)}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    lines.push(`- ${item.url}${detail ? ` — ${detail}` : ''}`);
  }
}

const report = lines.join('\n');
console.log(report);
if (markdownOut) {
  await writeFile(markdownOut, `${report}\n`, 'utf8');
  console.error(`\nwrote ${markdownOut}`);
}
if (jsonOut) {
  const summary = {
    source: basename(input),
    total,
    clean,
    cleanShare: Number((clean / total).toFixed(3)),
    distinctHosts: hosts.size,
    classes: Object.fromEntries(present.map((klass) => [klass, buckets.get(klass)])),
    axisStatusCounts: axisByStatus,
  };
  await writeFile(jsonOut, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  console.error(`wrote ${jsonOut}`);
}
