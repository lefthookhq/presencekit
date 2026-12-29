import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { ownerIsolationVerdict } from '../scripts/quickstart-proof.mjs';

// Deploy bar #4 — `pnpm proof:quickstart`, the README run verbatim — was red on a green tree.
// Its owner step grepped the empty-list output for the words `no listings yet`, and the owner filter
// stopped printing that sentence for an empty *view*: a store holding another owner's rows reads
// `no listings for owner someone-else — 1 listing(s) in this store belong to another owner`, because
// a reader told "no listings yet" would go looking for a bug in `import`. The prose got more honest,
// the grep did not, and nothing in the suite ran the step, so the bar stayed red unnoticed.
//
// The verdict now reads the rows (`list --json`) and the two claims the sentence must make. These
// tests pin the predicate, and run it against the real CLI so the proof and the product cannot drift
// apart in silence again.

const CLI = resolve('dist/cli/main.js');

const HONEST = 'no listings for owner someone-else — 1 listing(s) in this store belong to another owner';
const OLD_STORE_SENTENCE = 'no listings yet — try: presencekit list';

const rows = (ownerId, count = 1) =>
  JSON.stringify(
    Array.from({ length: count }, (_, index) => ({
      listing: { id: `lst_${index}`, url: 'http://127.0.0.1/page', ownerId },
    })),
  );

const verdict = (overrides = {}) =>
  ownerIsolationVerdict({
    owner: 'you@example.com',
    otherOwner: 'someone-else',
    ownedJson: rows('you@example.com'),
    otherJson: '[]',
    otherText: HONEST,
    ...overrides,
  });

test('the honest shape passes: one row for the documented owner, none for the other, and a sentence that names the view', () => {
  const result = verdict();
  assert.equal(result.ok, true);
  assert.match(result.detail, /^1 row for you@example\.com; someone-else has none/);
});

test('a re-worded sentence that keeps the two claims still passes — the verdict is not a phrase list', () => {
  const result = verdict({ otherText: 'someone-else sees no listings; rows here belong to another owner.' });
  assert.equal(result.ok, true, result.detail);
});

test('the old empty-store sentence fails by name: an empty view is not an empty store', () => {
  const result = verdict({ otherText: OLD_STORE_SENTENCE });
  assert.equal(result.ok, false);
  assert.match(result.detail, /claims the store is empty/);
});

test('a sentence that does not name whose view is empty fails', () => {
  const result = verdict({ otherText: 'no listings' });
  assert.equal(result.ok, false);
  assert.match(result.detail, /does not name whose view is empty/);
});

test('the other owner seeing a row fails, whatever the sentence says', () => {
  const result = verdict({ otherJson: rows('you@example.com') });
  assert.equal(result.ok, false);
  assert.match(result.detail, /the other owner sees 1 row\(s\), expected 0/);
});

test('a documented owner with no row, two rows, or a row that is not theirs fails', () => {
  assert.match(verdict({ ownedJson: '[]' }).detail, /has 0 row\(s\), expected 1/);
  assert.match(verdict({ ownedJson: rows('you@example.com', 2) }).detail, /has 2 row\(s\), expected 1/);
  assert.match(verdict({ ownedJson: rows('mallory') }).detail, /carries 1 row\(s\) that are not theirs/);
});

test('unreadable JSON is a failed verdict, not a thrown script', () => {
  assert.match(verdict({ ownedJson: 'not json' }).detail, /list --json did not parse/);
  assert.match(verdict({ otherJson: '{"listings":[]}' }).detail, /is not an array/);
});

/* ------------------------------------------------------- the real CLI, the same predicate */

const PAGE = `<!doctype html><html><head><title>Acme Partner Program</title>
<meta name="description" content="Join the Acme partner program.">
<link rel="canonical" href="/page.html"></head>
<body><h1>Partner Program</h1><p>Apply to be a partner of Acme and list your integration.</p>
<a href="/apply">Apply</a></body></html>`;

function run(args) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, ...args]);
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('close', (code) => done({ code, out, err }));
  });
}

test('measured through the CLI: the documented owner has the row, the other owner is told whose view is empty', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(404);
      return res.end('');
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/page.html`;
  const dir = mkdtempSync(join(tmpdir(), 'pk-quickstart-owner-'));
  const g = ['--store', `fs:${join(dir, 'store')}`, '--min-interval', '0'];
  try {
    const imported = await run(['import', url, '--owner', 'you@example.com', ...g]);
    assert.equal(imported.code, 0, imported.err);
    assert.match(imported.out, /1 ok/);

    const owned = await run(['list', '--owner', 'you@example.com', '--json', ...g]);
    const otherRows = await run(['list', '--owner', 'someone-else', '--json', ...g]);
    const otherText = await run(['list', '--owner', 'someone-else', ...g]);
    assert.equal(otherText.code, 0, otherText.err);

    // The CLI's own contract, asserted here rather than only through the predicate: the row is the
    // documented owner's, the other owner's list is empty, and the sentence names the view instead
    // of claiming the store has nothing in it.
    const parsed = JSON.parse(owned.out);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].listing.ownerId, 'you@example.com');
    assert.deepEqual(JSON.parse(otherRows.out), []);
    assert.match(otherText.out, /someone-else/);
    assert.doesNotMatch(otherText.out, /no listings yet/);

    const result = ownerIsolationVerdict({
      owner: 'you@example.com',
      otherOwner: 'someone-else',
      ownedJson: owned.out,
      otherJson: otherRows.out,
      otherText: otherText.out,
    });
    assert.equal(result.ok, true, result.detail);
  } finally {
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  }
});
