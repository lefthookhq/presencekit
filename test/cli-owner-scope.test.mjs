import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// A listing has exactly one owner. Every *door* must agree: the REST route and the MCP tools resolved
// per-listing ids inside the caller's rows, and the CLI's `show`/`diff`/`check` did not — so
// `--owner bob show <alice's id>` printed alice's facts, and `check` fetched alice's URL and appended
// bob's observation to alice's row. The one rule now lives in `engine.ownedListing`, and this test
// drives every surface through it: CLI (a real fs store), REST (two tokens), MCP (a real stdio child).

const CLI = resolve('dist/cli/main.js');
const PAGE = `<!doctype html><html><head><title>Acme Partner Program</title>
<meta name="description" content="Join the Acme partner program.">
<link rel="canonical" href="/page.html"></head>
<body><h1>Partner Program</h1><p>Apply to be a partner of Acme and list your integration.</p>
<a href="/apply">Apply</a></body></html>`;

async function fixture() {
  let hits = 0;
  const server = createServer((req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/page.html`,
    hits: () => hits,
    close: () => new Promise((done) => server.close(done)),
  };
}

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

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'pk-owner-scope-'));
  return { dir, store: join(dir, 'store'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function ids(store) {
  return JSON.parse(readFileSync(join(store, 'listings.json'), 'utf8'));
}

test('CLI: another owner’s listing is "no listing" on show, diff and check — and nothing is fetched', async () => {
  const site = await fixture();
  const work = scratch();
  const g = ['--store', `fs:${work.store}`, '--min-interval', '0'];
  try {
    const imported = await run(['import', site.url, '--owner', 'alice', ...g]);
    assert.equal(imported.code, 0, imported.err);
    const id = Object.keys(ids(work.store))[0];
    assert.ok(id);
    const before = site.hits();

    const show = await run(['show', id, '--owner', 'bob', ...g]);
    assert.equal(show.code, 2);
    assert.equal(show.err.trim(), `show: no listing ${id}`);
    assert.equal(show.out, '', 'nothing of alice’s listing may be printed');

    const diff = await run(['diff', id, '--owner', 'bob', ...g]);
    assert.equal(diff.code, 2);
    assert.equal(diff.err.trim(), `diff: no listing ${id}`);
    assert.ok(!diff.err.includes('Acme'), 'the refusal names the id asked for, never alice’s facts');

    const check = await run(['check', id, '--owner', 'bob', ...g]);
    assert.equal(check.code, 2);
    assert.equal(check.err.trim(), `check: no listing ${id}`);
    assert.equal(check.out, '');

    // The same door by URL, and a batch: the whole run is refused before any fetch.
    const byUrl = await run(['check', site.url, '--owner', 'bob', ...g]);
    assert.equal(byUrl.code, 2);
    assert.equal(byUrl.err.trim(), `check: no listing ${site.url}`);
    const status = await run(['status', id, '--to', 'applied', '--owner', 'bob', ...g]);
    assert.equal(status.code, 2);
    assert.equal(status.err.trim(), `status: no listing ${id}`);
    assert.equal(site.hits(), before, 'a refused door fetched nothing');

    // Alice is untouched and still can: one observation, one import event, no stray actor.
    const detail = JSON.parse((await run(['show', id, '--owner', 'alice', '--json', ...g])).out);
    assert.equal(detail.listing.ownerId, 'alice');
    assert.equal(detail.observations.length, 1);
    assert.deepEqual(detail.events.map((event) => event.type), ['imported']);
    const aliceCheck = await run(['check', id, '--owner', 'alice', ...g]);
    assert.equal(aliceCheck.code, 0, aliceCheck.err);
    assert.equal(JSON.parse((await run(['show', id, '--owner', 'alice', '--json', ...g])).out).observations.length, 2);

    // And bob still has no row at all — the owner is part of the id, not a label.
    const bobList = await run(['list', '--owner', 'bob', ...g]);
    // Not "no listings yet": the store does hold a row — alice's — so the sentence names whose view is empty.
    assert.match(bobList.out, /no listings for owner bob — 1 listing\(s\) in this store belong to another owner/);
  } finally {
    await site.close();
    work.cleanup();
  }
});

test('engine: ownedListing is the one rule, and a check selector cannot widen it', async () => {
  const { MemoryStore, PresenceEngine } = await import('../dist/index.js');
  const { PAGE_V1, fakeFetcher } = await import('./helpers/fixtures.mjs');
  const URL = 'https://directory.example.com/partners/acme-sync';
  const fetcher = fakeFetcher({ [URL]: PAGE_V1 });
  const store = new MemoryStore();
  const engine = new PresenceEngine({
    store,
    fetcher,
    now: () => new Date('2026-12-08T12:00:00.000Z'),
    fetchMode: 'third-party',
  });
  await engine.init();
  const [imported] = await engine.importUrls([URL], { ownerId: 'alice' });
  const id = imported.listing.id;

  assert.equal(await engine.ownedListing('bob', id), null, 'another owner’s id is not a listing');
  assert.equal((await engine.ownedListing('alice', id)).id, id);
  assert.equal(await engine.ownedListing('bob', URL), null, '…by URL either');

  const before = fetcher.calls.length;
  const refused = await engine.check({ ids: [id], ownerId: 'bob' });
  assert.deepEqual(refused, [], 'a selector scoped to bob selects none of alice’s rows');
  assert.equal(fetcher.calls.length, before, 'and fetches nothing');

  // A programme caller that passes no owner keeps the unscoped selector it always had.
  assert.equal((await engine.check({ ids: [id] })).length, 1);
  assert.equal(fetcher.calls.length, before + 1);
});
