import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsStore, StoreReadError } from '../dist/index.js';

/**
 * The fs adapter is the default store, and its layout is documented as human-readable, so people do
 * open these files. Before this suite, every unreadable file produced a `SyntaxError` stack trace —
 * no file name, no remedy — and `listings.json` holding `{"lst_1": "oops"}` printed "no listings
 * yet": a listing that plainly existed in the store presented as an empty store. Two rules now hold,
 * and they are different rules because the two cases are different:
 *
 *  - `listings.json` unreadable or not a map of listings  → `StoreReadError`, one sentence, exit 2,
 *    and **nothing written** (the file is the only copy of the pins; guessing is data loss).
 *  - a JSONL file's last line with no terminator          → that write never became a record, so it
 *    is dropped, the file is repaired atomically, and a notice says so (never silent).
 *  - a JSONL line that failed *with* its newline          → written and damaged since: a refusal
 *    naming the file and the 1-based line number.
 */

const run = promisify(execFile);
const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

const LISTING = {
  id: 'lst_1',
  url: 'https://a.example/listing',
  type: 'partner_directory',
  name: 'A',
  ownerId: 'me',
  claimState: 'claimable',
  status: 'verified',
  howWeKnow: 'imported',
  programUrl: null,
  lastCheckedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  tags: [],
};

async function storeDir({ listings = { [LISTING.id]: LISTING }, lines = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'presencekit-fs-integrity-'));
  await mkdir(join(root, 'observations'), { recursive: true });
  await writeFile(join(root, 'listings.json'), `${JSON.stringify(listings, null, 2)}\n`, 'utf8');
  if (lines !== null) await writeFile(join(root, 'observations', `${LISTING.id}.jsonl`), lines, 'utf8');
  return root;
}

async function cli(args) {
  try {
    const { stdout, stderr } = await run('node', [CLI, ...args]);
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

/* ------------------------------------------------------------------------------------------------
 * listings.json — a refusal that names the file, writes nothing, and never says "no listings yet"
 * ---------------------------------------------------------------------------------------------- */

test('listings.json truncated mid-value: one line naming the file, exit 2, file untouched', async () => {
  const root = await storeDir();
  const path = join(root, 'listings.json');
  const whole = await readFile(path, 'utf8');
  const half = whole.slice(0, 120);
  await writeFile(path, half, 'utf8');

  const result = await cli(['list', '--store', `fs:${root}`, '--owner', 'me']);
  assert.equal(result.code, 2, 'a store that cannot be read is a usage error, not a crash');
  const said = `${result.stdout}${result.stderr}`;
  assert.match(said, /listings\.json is not valid JSON/);
  assert.match(said, /wrote nothing/);
  assert.ok(!/\n\s+at /.test(said), `no stack trace:\n${said}`);
  assert.equal((said.match(/\n/g) ?? []).length, 1, `one line, got:\n${said}`);
  assert.equal(await readFile(path, 'utf8'), half, 'a refused read never rewrites the store');
});

test('listings.json truncated at the very end says the text ends mid-value', async () => {
  const root = await storeDir();
  await writeFile(join(root, 'listings.json'), '{"lst_1": ', 'utf8');
  const error = await new FsStore(root).init().then(
    () => assert.fail('init must refuse'),
    (cause) => cause,
  );
  assert.ok(error instanceof StoreReadError);
  assert.match(error.message, /ends mid-value \(it was truncated\)/);
});

test('listings.json holding null is a named refusal, not a TypeError', async () => {
  const root = await storeDir();
  await writeFile(join(root, 'listings.json'), 'null', 'utf8');
  const result = await cli(['list', '--store', `fs:${root}`, '--owner', 'me']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /holds null, not a map of listings keyed by id/);
  assert.doesNotMatch(result.stderr, /Cannot convert undefined or null/);
});

test('listings.json holding an array is refused rather than read as empty', async () => {
  const root = await storeDir();
  await writeFile(join(root, 'listings.json'), '[]', 'utf8');
  const result = await cli(['list', '--store', `fs:${root}`, '--owner', 'me']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /holds a JSON array, not a map of listings keyed by id/);
});

test('an entry that is not a listing object is named — never "no listings yet"', async () => {
  const root = await storeDir();
  await writeFile(join(root, 'listings.json'), '{"lst_1":"oops"}', 'utf8');
  const result = await cli(['list', '--store', `fs:${root}`, '--owner', 'me']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /entry "lst_1" is not a listing object/);
  assert.doesNotMatch(result.stdout, /no listings yet/);
});

test('an entry whose id disagrees with its map key is refused naming both ids', async () => {
  const root = await storeDir();
  await writeFile(join(root, 'listings.json'), JSON.stringify({ lst_1: { ...LISTING, id: 'lst_2' } }), 'utf8');
  const result = await cli(['list', '--store', `fs:${root}`, '--owner', 'me']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /entry "lst_1" holds id "lst_2"/);
});

test('listings.json that cannot be read at all (EISDIR) names the file and the code', async () => {
  const root = await mkdtemp(join(tmpdir(), 'presencekit-fs-integrity-'));
  await mkdir(join(root, 'listings.json'));
  const error = await new FsStore(root).init().then(
    () => assert.fail('init must refuse'),
    (cause) => cause,
  );
  assert.ok(error instanceof StoreReadError);
  assert.match(error.message, /listings\.json cannot be read \(EISDIR/);
});

/* ------------------------------------------------------------------------------------------------
 * JSONL — the crash signature is recovered, damage made after the write is not
 * ---------------------------------------------------------------------------------------------- */

test('a record and an unfinished trailing write: the record is kept, the fragment dropped and reported', async () => {
  const notices = [];
  const whole = `${JSON.stringify({ id: 'obs_1', listingId: LISTING.id })}\n`;
  const root = await storeDir({ lines: `${whole}${JSON.stringify({ id: 'obs_2', listingId: LISTING.id }).slice(0, 12)}` });
  const store = new FsStore(root, { onNotice: (notice) => notices.push(notice) });
  await store.init();

  const rows = await store.listObservations(LISTING.id);
  assert.deepEqual(rows.map((row) => row.id), ['obs_1'], 'the finished record survives');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].droppedLines, 1);
  assert.match(notices[0].file, /^observations\/lst_1\.jsonl$/);
  assert.match(notices[0].message, /dropped 1 unfinished trailing line/);
  assert.equal(await readFile(join(root, 'observations', `${LISTING.id}.jsonl`), 'utf8'), whole, 'repaired to exactly the record');
});

test('the repair happens once: the next read is silent and the file is unchanged', async () => {
  const notices = [];
  const whole = `${JSON.stringify({ id: 'obs_1', listingId: LISTING.id })}\n`;
  const root = await storeDir({ lines: `${whole}{"id":"obs` });
  const store = new FsStore(root, { onNotice: (notice) => notices.push(notice) });
  await store.init();
  await store.listObservations(LISTING.id);
  const repaired = await readFile(join(root, 'observations', `${LISTING.id}.jsonl`), 'utf8');
  await store.listObservations(LISTING.id);
  assert.equal(notices.length, 1);
  assert.equal(await readFile(join(root, 'observations', `${LISTING.id}.jsonl`), 'utf8'), repaired);
});

test('a complete last record without its newline is kept and terminated, so the next append cannot run into it', async () => {
  const notices = [];
  const one = JSON.stringify({ id: 'obs_1', listingId: LISTING.id });
  const root = await storeDir({ lines: `${one}\n${one}` });
  const store = new FsStore(root, { onNotice: (notice) => notices.push(notice) });
  await store.init();
  const rows = await store.listObservations(LISTING.id);
  assert.equal(rows.length, 2, 'both records were complete, so both are kept');
  assert.equal(notices[0].droppedLines, 0);
  assert.match(notices[0].message, /added the missing newline/);
  assert.ok((await readFile(join(root, 'observations', `${LISTING.id}.jsonl`), 'utf8')).endsWith(`${one}\n`));
});

test('damage in the middle of a JSONL file keeps its newline and is refused by line number, file untouched', async () => {
  const good = JSON.stringify({ id: 'obs_1', listingId: LISTING.id });
  const bad = `${good.slice(0, 5)}JUNK${good.slice(9)}`;
  const body = `${good}\n${bad}\n${good}\n`;
  const root = await storeDir({ lines: body });
  const result = await cli(['show', LISTING.id, '--store', `fs:${root}`, '--owner', 'me']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /observations\/lst_1\.jsonl line 2 is not valid JSON/);
  assert.ok(!/\n\s+at /.test(result.stderr), `no stack trace:\n${result.stderr}`);
  assert.equal(await readFile(join(root, 'observations', `${LISTING.id}.jsonl`), 'utf8'), body, 'damage mid-file is never repaired by guessing');
});

test('blank lines inside a JSONL file are skipped and are not damage', async () => {
  const good = JSON.stringify({ id: 'obs_1', listingId: LISTING.id });
  const notices = [];
  const root = await storeDir({ lines: `${good}\n\n${good}\n\n` });
  const store = new FsStore(root, { onNotice: (notice) => notices.push(notice) });
  await store.init();
  assert.equal((await store.listObservations(LISTING.id)).length, 2);
  assert.equal(notices.length, 0);
});

/* ------------------------------------------------------------------------------------------------
 * The CLI door: a crash-truncated store still answers, and says what it dropped
 * ---------------------------------------------------------------------------------------------- */

test('the CLI reads a store after a crash: the listing renders, stderr carries one notice, exit 0', async () => {
  const good = JSON.stringify({ id: 'obs_1', listingId: LISTING.id });
  const root = await storeDir({ lines: `${good}\n{"id":"obs_2","listingId":"lst_1","fetch` });
  const first = await cli(['show', LISTING.id, '--store', `fs:${root}`, '--owner', 'me']);
  assert.equal(first.code, 0, `show must work after a crash:\n${first.stderr}`);
  assert.match(first.stdout, /lst_1/);
  assert.match(first.stderr, /^presencekit: .*dropped 1 unfinished trailing line/m);

  const second = await cli(['show', LISTING.id, '--store', `fs:${root}`, '--owner', 'me']);
  assert.equal(second.code, 0);
  assert.equal(second.stderr, '', 'the repair is reported once, not on every run');
});
