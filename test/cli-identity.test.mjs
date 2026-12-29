import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// One invocation, one caller. The CLI's `--owner` (default `local`) is the view every verb reads and
// writes through, and `--actor` (default `cli:<owner>`) is the name every event it writes carries.
// Two doors used to disagree with that:
//  · `list` fell back to the whole store when `--owner` was *omitted* — so a bare `list` printed
//    another owner's row and id, and `show <that id>` in the same default scope answered "no listing";
//  · `import` and `check` wrote `actor: null`, while `status` wrote `cli:<owner>` — a reader of the
//    events could not tell the local operator from nobody.

const CLI = resolve('dist/cli/main.js');
const PAGE = `<!doctype html><html><head><title>Acme Partner Program</title>
<meta name="description" content="Join the Acme partner program.">
<link rel="canonical" href="/page.html"></head>
<body><h1>Partner Program</h1><p>Apply to be a partner of Acme and list your integration.</p>
<a href="/apply">Apply</a></body></html>`;

async function fixture() {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/page.html`,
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
  const dir = mkdtempSync(join(tmpdir(), 'pk-identity-'));
  return { dir, store: join(dir, 'store'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('CLI list is the caller’s view: a bare list never prints a row it cannot open', async () => {
  const site = await fixture();
  const work = scratch();
  const g = ['--store', `fs:${work.store}`, '--min-interval', '0'];
  try {
    const imported = await run(['import', site.url, '--owner', 'alice', ...g, '--json']);
    assert.equal(imported.code, 0, imported.err);
    const aliceId = JSON.parse(imported.out)[0].listing.id;

    // The measured defect: a bare `list` (owner `local`) printed alice's row, then `show <that id>`
    // — same scope — said "no listing". Both are now the caller's rows, and there are none.
    const bare = await run(['list', ...g]);
    assert.equal(bare.code, 0, bare.err);
    assert.match(
      bare.out,
      /no listings for owner local — 1 listing\(s\) in this store belong to another owner/,
      `a bare list must say whose view is empty, and never print another owner's row:\n${bare.out}`,
    );
    assert.ok(!bare.out.includes(site.url), 'alice’s url is not in the local owner’s view');
    assert.deepEqual(JSON.parse((await run(['list', '--json', ...g])).out), []);

    // `--owner` typed or not, the view is the same owner's: `list` and `show` cannot disagree.
    const aliceList = JSON.parse((await run(['list', '--owner', 'alice', '--json', ...g])).out);
    assert.deepEqual(
      aliceList.map((row) => row.listing.id),
      [aliceId],
    );
    const opened = await run(['show', aliceId, '--owner', 'alice', ...g]);
    assert.equal(opened.code, 0, opened.err);

    // Every id a `list` prints is openable in the same scope — the invariant the leak broke.
    for (const row of aliceList) {
      const shown = await run(['show', row.listing.id, '--owner', 'alice', ...g]);
      assert.equal(shown.code, 0, `list printed ${row.listing.id} but show refused it: ${shown.err}`);
    }

    // A filtered-empty answer names whose view is empty, not "this store".
    const filtered = await run(['list', '--status', 'applied', '--owner', 'alice', ...g]);
    assert.equal(filtered.code, 0, filtered.err);
    assert.match(filtered.out, /owner alice has 1 listing\(s\)/, filtered.out);
    assert.ok(!filtered.out.includes('no listings yet'), 'the store is not empty — alice has a row');

    // And another owner still sees nothing of hers, by either door.
    assert.match((await run(['list', '--owner', 'bob', ...g])).out, /no listings for owner bob/);
    assert.equal((await run(['show', aliceId, ...g])).code, 2);
  } finally {
    await site.close();
    work.cleanup();
  }
});

test('CLI events name the caller: import, check and status all say who acted', async () => {
  const site = await fixture();
  const work = scratch();
  const g = ['--store', `fs:${work.store}`, '--min-interval', '0', '--owner', 'alice'];
  try {
    const imported = await run(['import', site.url, ...g, '--json']);
    assert.equal(imported.code, 0, imported.err);
    const id = JSON.parse(imported.out)[0].listing.id;

    const checked = await run(['check', id, ...g]);
    assert.equal(checked.code, 0, checked.err);
    const moved = await run(['status', id, '--to', 'applied', ...g]);
    assert.equal(moved.code, 0, moved.err);

    const detail = JSON.parse((await run(['show', id, '--json', ...g])).out);
    const actors = detail.events.map((event) => `${event.type}=${event.actor}`);
    assert.deepEqual(actors, ['imported=cli:alice', 'checked=cli:alice', 'status_changed=cli:alice'], actors);
    assert.ok(
      detail.events.every((event) => event.actor !== null),
      'no CLI-written event is anonymous',
    );

    // `--actor` wins, on the same verbs (it used to be documented only under `status`).
    const second = await run(['check', id, '--actor', 'human:casey', ...g]);
    assert.equal(second.code, 0, second.err);
    const after = JSON.parse((await run(['show', id, '--json', ...g])).out);
    assert.equal(after.events[after.events.length - 1].actor, 'human:casey');

    // The flag is discoverable where the others are.
    const help = await run(['--help']);
    assert.match(help.out, /--actor <id>\s+who this invocation is/);
  } finally {
    await site.close();
    work.cleanup();
  }
});

test('engine: check honours the actor it is given, and a host launch actor is still the fallback', async () => {
  const { MemoryStore, PresenceEngine } = await import('../dist/index.js');
  const { PAGE_V1, fakeFetcher } = await import('./helpers/fixtures.mjs');
  const URL = 'https://directory.example.com/partners/acme-sync';
  const fetcher = fakeFetcher({ [URL]: PAGE_V1 });
  const store = new MemoryStore();
  const engine = new PresenceEngine({
    store,
    fetcher,
    actor: 'mcp:alice',
    now: () => new Date('2026-12-08T12:00:00.000Z'),
    fetchMode: 'third-party',
  });
  await engine.init();
  const [imported] = await engine.importUrls([URL], { ownerId: 'alice' });
  const id = imported.listing.id;

  // No per-call actor: the engine's launch identity (the MCP process boundary) is what events name.
  await engine.check({ ids: [id], ownerId: 'alice' });
  let events = await store.listEvents(id, 10);
  assert.equal(events.at(-1).type, 'checked');
  assert.equal(events.at(-1).actor, 'mcp:alice');

  // A per-call actor wins — a one-shot caller can name itself.
  await engine.check({ ids: [id], ownerId: 'alice', actor: 'cli:alice' });
  events = await store.listEvents(id, 10);
  assert.equal(events.at(-1).actor, 'cli:alice');

  // And an explicit `null` falls through to the launch actor, exactly like `importUrls`.
  await engine.check({ ids: [id], ownerId: 'alice', actor: null });
  events = await store.listEvents(id, 10);
  assert.equal(events.at(-1).actor, 'mcp:alice');
});
