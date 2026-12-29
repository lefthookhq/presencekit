import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PAGE_V1 } from './helpers/fixtures.mjs';

const run = promisify(execFile);
const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

let server;
let origin;
let dataDir;
let url;

before(async () => {
  server = createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('no robots here');
      return;
    }
    if (req.url.startsWith('/partners/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE_V1.replaceAll('/partners/acme-sync', '/partners/acme'));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<html><head><title>Not found</title></head><body><h1>Not found</h1></body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  dataDir = await mkdtemp(join(tmpdir(), 'presencekit-cli-status-'));
  url = `${origin}/partners/acme`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

/** execFile rejects on a non-zero exit; the CLI's exit code is part of what these tests assert. */
async function cli(args) {
  try {
    const { stdout, stderr } = await run('node', [CLI, ...args]);
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

const base = () => ['--store', `fs:${dataDir}`, '--min-interval', '0'];

// Reads name `--owner owner-1` like the writes do: a per-listing verb resolves inside the caller's
// rows, so an unowned `show` is a different owner's view and answers "no listing" (tick 51). These
// reads used to omit it, which is how the leak this file's fixtures leaned on stayed invisible.

let seq = 0;

async function importedId() {
  // A fresh URL per call: the tests share one fs store, so re-importing the same page would reuse
  // a listing another test already moved.
  seq += 1;
  const unique = `${url}?case=${seq}`;
  const result = await cli(['import', unique, ...base(), '--owner', 'owner-1', '--json']);
  assert.equal(result.code, 0, result.stderr);
  const [payload] = JSON.parse(result.stdout);
  assert.equal(payload.error, null);
  // A page that answers 2xx is checked on import, so a fresh listing starts `verified`, not `target`.
  assert.equal(payload.listing.status, 'verified');
  return payload.listing.id;
}

test('status: an illegal move is refused, and the refusal names the kernel’s allowed set', async () => {
  const id = await importedId();
  const refused = await cli(['status', id, '--to', 'live', ...base(), '--owner', 'owner-1']);
  assert.equal(refused.code, 1, refused.stderr);
  assert.match(refused.stderr, /illegal transition verified → live/);
  assert.match(refused.stderr, /allowed from verified: applied, lapsed, target/);
  // Nothing moved on a refusal.
  const shown = await cli(['show', id, ...base(), '--owner', 'owner-1', '--json']);
  assert.equal(JSON.parse(shown.stdout).listing.status, 'verified');
});

test('status: a legal move persists, prints the move, and records one status_changed event with its actor', async () => {
  const id = await importedId();
  const moved = await cli(['status', id, '--to', 'applied', ...base(), '--owner', 'owner-1', '--actor', 'human:casey']);
  assert.equal(moved.code, 0, moved.stderr);
  assert.match(moved.stdout, /status: verified → applied/);

  const detail = JSON.parse((await cli(['show', id, ...base(), '--owner', 'owner-1', '--json'])).stdout);
  assert.equal(detail.listing.status, 'applied');
  const events = detail.events.filter((event) => event.type === 'status_changed');
  assert.equal(events.length, 1);
  assert.equal(events[0].actor, 'human:casey');
  assert.deepEqual(events[0].data, { from: 'verified', to: 'applied' });
});

test('status: without --actor the record still says who moved it (the CLI owner)', async () => {
  const id = await importedId();
  assert.equal((await cli(['status', id, '--to', 'applied', ...base(), '--owner', 'owner-1'])).code, 0);
  const detail = JSON.parse((await cli(['show', id, ...base(), '--owner', 'owner-1', '--json'])).stdout);
  const [event] = detail.events.filter((item) => item.type === 'status_changed');
  assert.equal(event.actor, 'cli:owner-1');
});

test('status: --to is validated against the table, and the error names all eight words', async () => {
  const id = await importedId();
  for (const args of [
    ['status', id, ...base(), '--owner', 'owner-1'],
    ['status', id, '--to', 'published', ...base(), '--owner', 'owner-1'],
  ]) {
    const result = await cli(args);
    assert.equal(result.code, 2, result.stderr);
    assert.match(
      result.stderr,
      /--to <status> is required; one of: target, verified, applied, in_review, live, rejected, declined, lapsed/,
    );
  }
});

test('status: a missing listing and another owner’s listing are both "no listing", exit 2', async () => {
  const id = await importedId();
  const unknown = await cli(['status', 'no-such-id', '--to', 'lapsed', ...base(), '--owner', 'owner-1']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /status: no listing no-such-id/);

  const other = await cli(['status', id, '--to', 'applied', ...base(), '--owner', 'someone-else']);
  assert.equal(other.code, 2);
  assert.match(other.stderr, /status: no listing/);
  const detail = JSON.parse((await cli(['show', id, ...base(), '--owner', 'owner-1', '--json'])).stdout);
  assert.equal(detail.listing.status, 'verified', 'another owner’s CLI must not move the row');
});

test('status: a no-op is refused as "already", and the allowed set follows the current state', async () => {
  const id = await importedId();
  assert.equal((await cli(['status', id, '--to', 'applied', ...base(), '--owner', 'owner-1'])).code, 0);
  const again = await cli(['status', id, '--to', 'applied', ...base(), '--owner', 'owner-1']);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /already applied/);
  assert.match(again.stderr, /allowed from applied: in_review, rejected, declined, lapsed/);
});

test('status: the walk out of `verified` is the table’s, step by step', async () => {
  const id = await importedId();
  for (const [to, from] of [
    ['applied', 'verified'],
    ['in_review', 'applied'],
    ['live', 'in_review'],
  ]) {
    const step = await cli(['status', id, '--to', to, ...base(), '--owner', 'owner-1']);
    assert.equal(step.code, 0, step.stderr);
    assert.match(step.stdout, new RegExp(`status: ${from} → ${to}`));
  }
  const detail = JSON.parse((await cli(['show', id, ...base(), '--owner', 'owner-1', '--json'])).stdout);
  assert.equal(detail.listing.status, 'live');
  assert.equal(detail.events.filter((event) => event.type === 'status_changed').length, 3);
});

test('status: --json carries from, to and the moved listing', async () => {
  const id = await importedId();
  const result = await cli(['status', id, '--to', 'lapsed', ...base(), '--owner', 'owner-1', '--json']);
  assert.equal(result.code, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.from, 'verified');
  assert.equal(payload.to, 'lapsed');
  assert.equal(payload.listing.status, 'lapsed');
});
