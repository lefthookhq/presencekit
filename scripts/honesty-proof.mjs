#!/usr/bin/env node
/**
 * `pnpm proof:honest` — deploy bar #3, executable.
 *
 * The kernel claims: "a check that does not apply reports `ok: null`, names why, and is excluded
 * from the score — it is never counted as a pass." This script is the proof. It builds the whole
 * matrix of listing types and page states (no network), computes health for every row, and asserts:
 *
 *   - every score row passes the audit in `src/core/honesty.ts` (no `ok: null` without a reason,
 *     no applicable check carrying a reason, no duplicate or misfiled check, at least one check per
 *     axis);
 *   - the score is exactly `round(passed weight / applicable weight * 100)` for every row, so an
 *     inapplicable check cannot have contributed anything;
 *   - a `blocked` axis carries `score: null`, never a number;
 *   - every reason in `INAPPLICABLE_REASONS` is produced by at least one real state (no dead
 *     vocabulary, no state we forgot to model);
 *   - `docs/honesty.md` documents exactly that vocabulary (no undocumented reason, no doc row that
 *     no longer exists).
 *
 * Pure helpers are exported so `test/honesty.test.mjs` can test them on their real inputs.
 */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

const URL_PINNED = 'https://directory.example.com/partners/acme-sync';

const LONG_DESCRIPTION =
  'Acme Sync keeps your CRM, billing and support tools in step with one API. Certified integrations, SOC 2 compliant, trusted by thousands of revenue teams.';

/* -------------------------------------------------------------- matrix */

export function page({ title = 'Acme Sync — Partner Directory', description = LONG_DESCRIPTION, canonical = URL_PINNED, image = true, body = '' } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
  <title>${title}</title>
  ${description === null ? '' : `<meta name="description" content="${description}" />`}
  <meta property="og:site_name" content="Acme Sync" />
  ${image ? '<meta property="og:image" content="/assets/logo-512.png" />' : ''}
  ${canonical ? `<link rel="canonical" href="${canonical}" />` : ''}
</head>
<body>
  <h1>Acme Sync</h1>
  ${body || '<p>Acme Sync is a certified integration platform that works with 40+ CRMs &amp; billing systems.</p><a href="/partners/acme-sync/pricing">Pricing</a><a href="https://acme.example/docs">Docs</a><img src="/assets/logo-512.png" alt="Acme Sync logo" />'}
</body>
</html>`;
}

export function listing(overrides = {}) {
  return {
    id: 'lst_proof',
    url: URL_PINNED,
    type: 'partner_directory',
    name: 'Acme Sync',
    ownerId: 'owner-proof',
    claimState: 'claimable',
    status: 'verified',
    howWeKnow: 'imported',
    programUrl: null,
    lastCheckedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    tags: [],
    ...overrides,
  };
}

export function observation(html, { status = 200, contentType = 'text/html', id = 'obs_1', finalUrl = URL_PINNED } = {}) {
  return {
    id,
    listingId: 'lst_proof',
    url: URL_PINNED,
    fetchedAt: '2026-12-09T00:00:00.000Z',
    httpStatus: status,
    contentType,
    bytes: html.length,
    contentHash: `${id}-${html.length}`,
    facts: null, // filled by the caller, which has extractFacts
    fetch: { mode: 'third-party', finalUrl, attempts: 1, redirects: [], durationMs: 5, userAgent: 'proof', respectRobots: true },
    snapshotId: null,
    rawHtml: null,
  };
}

/**
 * Every state that can change what the health model says. Each entry is a full `HealthContext`,
 * built lazily by the caller (which needs `extractFacts` from the built package).
 */
export function contextSpecs() {
  const specs = [
    ['partner-directory, clean', () => ({ listing: listing(), html: page() })],
    ['industry-directory', () => ({ listing: listing({ type: 'industry_directory' }), html: page() })],
    ['marketplace', () => ({ listing: listing({ type: 'marketplace' }), html: page() })],
    ['review-site (no vendor copy field)', () => ({ listing: listing({ type: 'review_site' }), html: page() })],
    ['app-store', () => ({ listing: listing({ type: 'app_store' }), html: page() })],
    ['other surface with unknown rules', () => ({ listing: listing({ type: 'other' }), html: page() })],
    ['403 bot challenge', () => ({ listing: listing(), html: '<html><head><title>Just a moment...</title></head><body></body></html>', status: 403 })],
    ['401 sign-in wall', () => ({ listing: listing(), html: '<html><head><title>Sign in</title></head></html>', status: 401 })],
    ['451 legal refusal', () => ({ listing: listing(), html: '<html><head><title>Unavailable</title></head></html>', status: 451 })],
    ['404 not found', () => ({ listing: listing(), html: '<!doctype html><html><head><title>Not found</title></head><body><h1>Not found</h1></body></html>', status: 404 })],
    ['non-HTML document (PDF)', () => ({ listing: listing(), html: '%PDF-1.7 stub', contentType: 'application/pdf' })],
    ['unclaimable surface', () => ({ listing: listing({ claimState: 'unclaimable' }), html: page() })],
    ['unclaimed surface', () => ({ listing: listing({ claimState: 'unclaimed' }), html: page() })],
    ['no canonical link', () => ({ listing: listing(), html: page({ canonical: null }) })],
    ['no description, title only', () => ({ listing: listing(), html: page({ description: null }) })],
    ['no image asset', () => ({ listing: listing(), html: page({ image: false, body: '<p>Acme Sync is a certified integration platform that works with 40+ CRMs and billing systems.</p>' }) })],
    ['outbound links resolved', () => ({
      listing: listing(),
      html: page(),
      links: [{ url: 'https://acme.example/docs', ok: true, status: 200 }],
    })],
    ['outbound link broken', () => ({
      listing: listing(),
      html: page(),
      links: [
        { url: 'https://acme.example/docs', ok: true, status: 200 },
        { url: 'https://acme.example/gone', ok: false, status: 404 },
      ],
    })],
    ['approved copy master wired', () => ({
      listing: listing(),
      html: page(),
      approved: {
        oneLiner: LONG_DESCRIPTION,
        blocks: {},
        claims: [],
        canonicalUrls: [URL_PINNED],
        logos: {},
      },
    })],
    ['performance provider wired', () => ({
      listing: listing(),
      html: page(),
      performance: { referralSessions: 12, conversions: 2, windowDays: 30 },
    })],
    ['program rules override with banned claims', () => ({
      listing: listing(),
      html: page(),
      rules: {
        programUrl: null,
        shape: 'tech',
        requiredFields: ['name', 'description'],
        bannedClaimPatterns: ['\\bguaranteed\\b'],
        descriptionLengths: [80, 160],
        logoMinPx: 512,
      },
    })],
    ['previous observation (page changed)', () => ({ listing: listing(), html: page(), previous: true })],
    ['listing rejected', () => ({ listing: listing({ status: 'rejected' }), html: page() })],
    ['listing lapsed', () => ({ listing: listing({ status: 'lapsed' }), html: page() })],
    ['deeplink rotted to the section root', () => ({
      listing: listing({ url: 'https://directory.example.com/partners/acme-sync/pricing' }),
      html: page(),
      finalUrl: 'https://directory.example.com/partners',
      pinnedUrl: 'https://directory.example.com/partners/acme-sync/pricing',
    })],
    /* --- checks with distinct inapplicability reasons --- */
    ['204 no content, with a body that is not the page', () => ({ listing: listing(), html: page(), status: 204 })],
    ['no image on a surface that declares no logo minimum', () => ({
      listing: listing({ type: 'review_site' }),
      html: page({ image: false, body: '<p>Acme Sync is a certified integration platform that works with 40+ CRMs and billing systems.</p>' }),
    })],
    ['image present, no image probe configured', () => ({ listing: listing(), html: page() })],
    ['image measured, one asset left unread (image budget)', () => ({
      listing: listing(),
      html: page(),
      assets: [{ url: 'https://directory.example.com/assets/logo-512.png', ok: true, status: 200, width: 512, height: 512, format: 'png' }],
      assetsUnchecked: ['https://directory.example.com/assets/other.png'],
    })],
    ['no image asset could be read', () => ({
      listing: listing(),
      html: page(),
      assets: [{ url: 'https://directory.example.com/assets/logo-512.png', ok: null, status: null, width: null, height: null, format: null, reason: 'robots' }],
    })],
    ['outbound links refused by robots.txt', () => ({
      listing: listing(),
      html: page(),
      links: [{ url: 'https://acme.example/docs', ok: null, status: null, reason: 'robots' }],
    })],
    ['link budget leaves links unread', () => ({
      listing: listing(),
      html: page(),
      links: [{ url: 'https://acme.example/docs', ok: true, status: 200 }],
      linksUnchecked: ['https://acme.example/gone'],
    })],
    ['every outbound link uses a scheme the checker cannot read', () => ({
      listing: listing(),
      html: page(),
      links: [],
      linksUncheckable: ['ftp://files.acme.example/docs'],
    })],
    ['checker answered nothing while links existed', () => ({
      listing: listing(),
      html: page(),
      links: [],
      linksUnchecked: ['https://acme.example/docs'],
    })],
    ['page links only to itself', () => ({ listing: listing(), html: page(), links: [] })],
    ['description rule is not a floor/ceiling pair', () => ({
      listing: listing(),
      html: page(),
      rules: {
        programUrl: null,
        shape: 'tech',
        requiredFields: ['name', 'description'],
        bannedClaimPatterns: [],
        descriptionLengths: [80, 120, 160],
        logoMinPx: 512,
      },
    })],
    ['document serves another company (identity: unrelated)', () => ({
      listing: listing(),
      html: page(),
      identity: {
        verdict: 'unrelated',
        policy: 'expectation',
        reason: 'the page names "Globex Corporation"; this listing is "Acme Sync"',
        matched: null,
        seen: 'Globex Corporation',
        evidence: { expected: 'acme sync', seen: 'globex corporation' },
      },
    })],
    ['identity policy cannot answer (identity: unknown)', () => ({
      listing: listing(),
      html: page(),
      identity: {
        verdict: 'unknown',
        policy: 'expectation',
        reason: 'the page names no listing this policy can confirm (a generic directory shell)',
        matched: null,
        seen: 'Partner Directory',
        evidence: { expected: 'acme sync', seen: 'partner directory' },
      },
    })],
  ];
  return specs;
}

/* -------------------------------------------------------------- docs */

/** The machine-readable table in `docs/honesty.md`: | `reason` | … | Understands both a doc that lists all eight and a doc that lists none. */
export function parseDocumentedReasons(markdown) {
  const reasons = new Set();
  for (const line of markdown.split('\n')) {
    const match = /^\|\s*`([a-z][a-z-]*)`\s*\|/.exec(line.trim());
    if (match) reasons.add(match[1]);
  }
  return [...reasons].sort();
}

/* -------------------------------------------------------------- run */

export async function runMatrix(kernel) {
  const { computeHealth, extractFacts, auditHealth, REASON_KEYS } = kernel;
  const rows = [];
  const byReason = new Map();
  const reasonless = [];

  for (const [name, build] of contextSpecs()) {
    const spec = build();
    const listingRow = spec.listing;
    const obs = observation(spec.html, {
      status: spec.status ?? 200,
      contentType: spec.contentType ?? 'text/html',
      finalUrl: spec.finalUrl ?? listingRow.url,
    });
    obs.facts = extractFacts(spec.html, obs.fetch.finalUrl);
    const context = {
      listing: listingRow,
      observation: obs,
      now: () => new Date('2026-12-09T12:00:00.000Z'),
    };
    if (spec.rules) context.rules = spec.rules;
    if (spec.approved) context.approved = spec.approved;
    if (spec.performance) context.performance = spec.performance;
    if (spec.links) context.links = spec.links;
    if (spec.linksUnchecked) context.linksUnchecked = spec.linksUnchecked;
    if (spec.linksUncheckable) context.linksUncheckable = spec.linksUncheckable;
    if (spec.assets) context.assets = spec.assets;
    if (spec.assetsUnchecked) context.assetsUnchecked = spec.assetsUnchecked;
    if (spec.identity) context.identity = spec.identity;
    if (spec.previous) {
      context.previous = { ...obs, id: 'obs_prev', contentHash: `${obs.contentHash}-before` };
    }

    const scores = computeHealth(context);
    const report = auditHealth(scores);
    for (const score of scores) {
      for (const check of score.checks) {
        if (check.ok !== null) continue;
        if (!check.reason) {
          reasonless.push(`${name}: ${check.id}`);
          continue;
        }
        const entry = byReason.get(check.reason) ?? { count: 0, contexts: new Set(), checks: new Set(), axes: new Set() };
        entry.count += 1;
        entry.contexts.add(name);
        entry.checks.add(check.id);
        entry.axes.add(score.axis);
        byReason.set(check.reason, entry);
      }
    }
    rows.push({ name, scores, report });
  }

  const missing = REASON_KEYS.filter((reason) => !byReason.has(reason));
  return { rows, byReason, missing, reasonless, reasonKeys: REASON_KEYS };
}

export function summarize(rows, byReason, missing, documented, reasonless = []) {
  const problems = rows.flatMap((row) => row.report.problems.map((problem) => `${row.name}: ${problem}`));
  const totalRows = rows.reduce((sum, row) => sum + row.report.rows, 0);
  const inapplicable = rows.reduce((sum, row) => sum + row.report.inapplicable, 0);
  const checks = rows.reduce((sum, row) => sum + row.report.checks, 0);
  const produced = [...byReason.keys()].sort();
  const undocumented = produced.filter((reason) => !documented.includes(reason));
  const staleDocRows = documented.filter((reason) => !produced.includes(reason));

  const checksOut = [
    {
      label: 'every row passes the honesty audit',
      ok: problems.length === 0,
      note: problems.length === 0 ? `${rows.length} contexts · ${totalRows} score rows · ${checks} checks` : problems.slice(0, 5).join('; '),
    },
    {
      label: 'every inapplicable check names a reason',
      ok: reasonless.length === 0,
      note:
        reasonless.length === 0
          ? `${inapplicable} ok:null check(s) across ${produced.length} reason(s), none bare`
          : `bare ok:null: ${reasonless.join('; ')}`,
    },
    {
      label: 'every reason is produced by a real state',
      ok: missing.length === 0,
      note: missing.length === 0 ? `${produced.length} of ${produced.length} reasons exercised` : `never produced: ${missing.join(', ')}`,
    },
    {
      label: 'every reason is documented in docs/honesty.md',
      ok: undocumented.length === 0 && staleDocRows.length === 0,
      note:
        undocumented.length || staleDocRows.length
          ? [undocumented.length ? `undocumented: ${undocumented.join(', ')}` : '', staleDocRows.length ? `documented but never produced: ${staleDocRows.join(', ')}` : ''].filter(Boolean).join('; ')
          : `${produced.length} documented, ${produced.length} defined`,
    },
  ];
  return {
    ok: checksOut.every((check) => check.ok),
    checks: checksOut,
    problems,
    totals: { contexts: rows.length, rows: totalRows, checks, inapplicable },
    byReason: Object.fromEntries(
      [...byReason.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([reason, entry]) => [
        reason,
        { count: entry.count, axes: [...entry.axes], contexts: [...entry.contexts], checks: [...entry.checks] },
      ]),
    ),
  };
}

async function main(argv) {
  const args = argv.slice(2);
  const verbose = args.includes('--verbose');
  const json = args.includes('--json');
  const unknown = args.filter((arg) => arg !== '--verbose' && arg !== '--json');
  if (unknown.length) {
    console.error(`honesty proof: unknown argument(s) ${unknown.join(' ')} — try --verbose or --json`);
    process.exit(2);
  }

  let kernel;
  try {
    kernel = await import(pathToFileURL(join(ROOT, 'dist', 'index.js')).href);
  } catch (error) {
    console.error(`honesty proof: dist/index.js is not built (${error.message}) — run \`pnpm build\` first`);
    process.exit(2);
  }

  const doc = await readFile(join(ROOT, 'docs', 'honesty.md'), 'utf8').catch(() => null);
  if (doc === null) {
    console.error('honesty proof: docs/honesty.md is missing — the vocabulary must be documented');
    process.exit(2);
  }
  const documented = parseDocumentedReasons(doc);
  const { rows, byReason, missing, reasonless, reasonKeys } = await runMatrix(kernel);
  const result = summarize(rows, byReason, missing, documented, reasonless);

  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log(`honesty proof: ${result.totals.contexts} contexts · ${result.totals.rows} score rows · ${result.totals.checks} checks\n`);
    for (const check of result.checks) console.log(`${check.ok ? 'ok   ' : 'FAIL '} ${check.label} — ${check.note}`);
    console.log('\nreason                          seen  axes            checks');
    for (const [reason, entry] of Object.entries(result.byReason)) {
      console.log(`${reason.padEnd(31)} ${String(entry.count).padStart(4)}  ${entry.axes.join('+').padEnd(15)} ${entry.checks.join(', ')}`);
    }
    if (result.problems.length) {
      console.log(`\n${result.problems.length} problem(s):`);
      for (const problem of result.problems) console.log(`  - ${problem}`);
    }
    if (verbose) {
      console.log('\nper-context:');
      for (const row of rows) {
        const axes = row.scores.map((score) => `${score.axis}=${score.status}${score.score === null ? '' : `(${score.score})`}`).join(' ');
        console.log(`  ${row.name.padEnd(44)} ${axes}`);
      }
    }
    console.log(`\n${result.checks.filter((check) => check.ok).length} ok · ${result.checks.filter((check) => !check.ok).length} failed`);
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
