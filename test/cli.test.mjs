import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PAGE_V1, PAGE_V2 } from './helpers/fixtures.mjs';

const run = promisify(execFile);
const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

let server;
let origin;
let dataDir;
let page = PAGE_V1;

before(async () => {
  server = createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('no robots here');
      return;
    }
    if (req.url.startsWith('/partners/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page.replaceAll('/partners/acme-sync', '/partners/acme'));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<html><head><title>Not found</title></head><body><h1>Not found</h1></body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  dataDir = await mkdtemp(join(tmpdir(), 'presencekit-cli-'));
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const baseArgs = () => ['--store', `fs:${dataDir}`, '--min-interval', '0', '--owner', 'owner-1'];

test('cli: import → list → show → check → diff against a real HTTP server', async () => {
  const url = `${origin}/partners/acme`;

  const imported = await run('node', [CLI, 'import', url, ...baseArgs(), '--json']);
  const importPayload = JSON.parse(imported.stdout);
  assert.equal(importPayload.length, 1);
  assert.equal(importPayload[0].error, null);
  assert.equal(importPayload[0].listing.url, url);
  assert.equal(importPayload[0].health.length, 3);

  const listed = await run('node', [CLI, 'list', ...baseArgs()]);
  assert.match(listed.stdout, /partners\/acme/);
  assert.match(listed.stdout, /1 listing\(s\)/);

  const shown = await run('node', [CLI, 'show', url, ...baseArgs()]);
  assert.match(shown.stdout, /allowed: healthy/);
  assert.match(shown.stdout, /✓ allowed\.reachable/);

  page = PAGE_V2;
  const checked = await run('node', [CLI, 'check', url, ...baseArgs(), '--json']);
  const checkPayload = JSON.parse(checked.stdout);
  assert.equal(checkPayload.length, 1);
  assert.ok(checkPayload[0].drift.counts.material >= 1, JSON.stringify(checkPayload[0].drift.counts));

  const diffed = await run('node', [CLI, 'diff', url, ...baseArgs()]);
  assert.match(diffed.stdout, /material/);
  assert.match(diffed.stdout, /description/);
});

test('cli: a 404 page is a liveness signal, and the process still reports honestly', async () => {
  const missing = `${origin}/does-not-exist`;
  const run404 = await run('node', [CLI, 'import', missing, ...baseArgs(), '--json']).catch((e) => e);
  const payload = JSON.parse(run404.stdout);
  assert.equal(payload[0].observation.httpStatus, 404);
  const allowed = payload[0].health.find((s) => s.axis === 'allowed');
  assert.equal(allowed.status, 'unhealthy');
});

test('cli: --dry-run imports nothing', async () => {
  const before = await run('node', [CLI, 'list', ...baseArgs(), '--json']);
  const countBefore = JSON.parse(before.stdout).length;
  const dry = await run('node', [CLI, 'import', `${origin}/partners/dry`, ...baseArgs(), '--dry-run']);
  assert.match(dry.stdout, /would import/);
  const afterRun = await run('node', [CLI, 'list', ...baseArgs(), '--json']);
  assert.equal(JSON.parse(afterRun.stdout).length, countBefore);
});

test('cli: --from-file takes a JSON array of URLs or study rows, and refuses a row it cannot pin', async () => {
  const file = join(dataDir, 'urls.json');
  const writeFile = (body) => import('node:fs/promises').then((fs) => fs.writeFile(file, body));
  await writeFile(
    JSON.stringify([`${origin}/partners/one`, { program_url: `${origin}/partners/two`, name: 'Two' }]),
  );
  const result = await run('node', [CLI, 'import', '--from-file', file, ...baseArgs(), '--json']);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.length, 2, 'a string and a study row (program_url) both import');

  // A junk row used to be dropped in silence — 3 rows in, 2 imported, no mention of the third.
  // It now refuses the file: nothing imported, one line, exit 2. A partial import is a mass-apply.
  await writeFile(
    JSON.stringify([`${origin}/partners/one`, { program_url: `${origin}/partners/two` }, 'not-a-url']),
  );
  const refused = await run('node', [CLI, 'import', '--from-file', file, ...baseArgs()]).catch((error) => error);
  assert.equal(refused.code, 2);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /1 of 3 entries cannot be imported \(entry 3 not-a-url is not an absolute http\(s\) URL/);
  assert.doesNotMatch(refused.stderr, /\n\s+at /, 'a usage error is one sentence, not a stack');
});

test('cli: discovery names no provider, says which surfaces still work, and points at the host seam', async () => {
  const result = await run('node', [CLI, 'discovery']);
  assert.match(result.stdout, /discovery provider: null/);
  assert.match(result.stdout, /startServer\(\{ discovery \}\)/);
  assert.match(result.stdout, /GET \/api\/discovery/);
});

test('cli: unknown command exits 2 with help', async () => {
  const result = await run('node', [CLI, 'frobnicate']).catch((e) => e);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /unknown command/);
});

test('cli: runs when invoked through a node_modules/.bin symlink (what npm install creates)', async () => {
  // `npm install presencekit` links node_modules/.bin/presencekit at dist/cli/main.js, so argv[1] is
  // the link and import.meta.url is the real file. Comparing them verbatim made the installed CLI
  // exit 0 in silence; scripts/install-proof.mjs caught it against a packed tarball.
  const dir = await mkdtemp(join(tmpdir(), 'presencekit-bin-'));
  const link = join(dir, 'presencekit');
  await symlink(CLI, link);
  const result = await run('node', [link, 'discovery', '--store', 'memory']);
  assert.match(result.stdout, /discovery provider: null/);
});
