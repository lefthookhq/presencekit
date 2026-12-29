/**
 * A URL the kernel cannot pin is a usage error, not a crash.
 *
 * The kernel is URL-first, so `import` is the door every surface shares. Before this suite that door
 * threw a bare `TypeError` from `new URL` in three different vocabularies:
 *  - the CLI printed a **stack trace** and exited 1, and a batch with one bad entry stopped mid-way
 *    with the earlier rows already imported (measured: `import good bad good` stored 1 of 3);
 *  - REST and MCP each carried their own copy of `/^https?:\/\/\S+$/i`, which accepts `https://[` —
 *    a string `new URL` refuses — so the regex was not the kernel's rule;
 *  - `--from-file` dropped an entry that held no URL **silently**: 4 rows in, "3 ok, 0 error(s)" out.
 *
 * What this suite pins: one validator (`isPinnableUrl`/`InvalidUrlError` in `core/extract.ts`), one
 * sentence on every surface, exit 2 (CLI) / 400 (REST) / tool error (MCP), no stack, no partial
 * batch, and no credential in the message.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  InvalidUrlError,
  MemoryStore,
  PresenceEngine,
  isPinnableUrl,
  redactUrl,
  startServer,
} from '../dist/index.js';
import { PAGE_V1 } from './helpers/fixtures.mjs';

const run = promisify(execFile);
const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

let fixture;
let origin;

before(async () => {
  fixture = createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('no robots here');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE_V1);
  });
  await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${fixture.address().port}`;
});

after(async () => {
  await new Promise((resolve) => fixture.close(resolve));
});

/** execFile rejects on a non-zero exit; the exit code is part of what these tests assert. */
async function cli(args) {
  try {
    const { stdout, stderr } = await run('node', [CLI, ...args], { env: { ...process.env, NODE_NO_WARNINGS: '1' } });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

const stackLine = /\n\s+at [^\n]+/;
const storeDir = () => mkdtemp(join(tmpdir(), 'presencekit-url-'));

function assertRefusal(result, expected) {
  assert.equal(result.code, 2, `exit code (stderr: ${result.stderr})`);
  assert.equal(result.stdout, '', 'a refusal writes nothing to stdout: --json consumers get no half-document');
  assert.ok(!stackLine.test(result.stderr), `stderr must be one sentence, got a stack:\n${result.stderr}`);
  assert.equal(result.stderr.trim().split('\n').length, 1, `one line expected, got:\n${result.stderr}`);
  assert.match(result.stderr, expected);
}

// --- the validator itself ---------------------------------------------------------------------

test('isPinnableUrl: one rule for every surface, and it is the kernel’s, not a regex’s', () => {
  const cases = [
    ['https://example.com/p', true],
    ['http://example.com', true],
    ['HTTPS://EXAMPLE.COM/P', true],
    ['  https://example.com/p  ', true],
    ['acme.example/partners', false], // a bare host, the most common human typo
    ['/partners/acme', false], // a relative path
    ['example', false],
    ['', false],
    ['ftp://example.com/x', false], // normalises, but cannot be pinned
    ['mailto:someone@example.com', false],
    ['https://[', false], // passes /^https?:\/\/\S+$/i and new URL() refuses it
    [null, false],
    [42, false],
  ];
  for (const [input, expected] of cases) {
    assert.equal(isPinnableUrl(input), expected, `${JSON.stringify(input)}`);
  }
});

test('the refusal never echoes a credential, and never spans lines', () => {
  assert.equal(redactUrl('https://user:s3cret@partner.example/p?q=1'), 'https://***@partner.example/p?q=1');
  const message = new InvalidUrlError('https://user:s3cret@').message;
  assert.ok(!message.includes('s3cret'), message);
  assert.ok(!message.includes('\n'), 'a refusal is one sentence');
  const long = new InvalidUrlError(`https://example.com/${'x'.repeat(400)}`).message;
  assert.ok(long.length < 260 && long.endsWith('— write it in full (https://host/path), not a bare host or a relative path'));
  assert.match(new InvalidUrlError('').message, /^an empty string is not an absolute http\(s\) URL/);
});

// --- the engine: a batch is all-or-nothing on URL validity --------------------------------------

test('the engine refuses the batch before any fetch, so no half-import can be left behind', async () => {
  const store = new MemoryStore();
  let calls = 0;
  const fetcher = {
    async fetch() {
      calls += 1;
      throw new Error('the fetcher must not be reached');
    },
  };
  const engine = new PresenceEngine({ store, fetcher });

  await assert.rejects(
    engine.importUrls([`${origin}/partners/acme`, 'not-a-url', `${origin}/partners/beta`], { ownerId: 'a@x' }),
    (error) => {
      assert.ok(error instanceof InvalidUrlError, `got ${error?.constructor?.name}: ${error?.message}`);
      assert.match(error.message, /^import entry 2 of 3: not-a-url is not an absolute http\(s\) URL/);
      return true;
    },
  );
  assert.equal(calls, 0, 'nothing was fetched');
  assert.deepEqual(await store.listListings({ ownerId: 'a@x' }), [], 'nothing was pinned');
});

test('a single bad URL is refused without the batch wording', async () => {
  const engine = new PresenceEngine({ store: new MemoryStore(), fetcher: { async fetch() { throw new Error('no'); } } });
  await assert.rejects(engine.importUrls(['acme.example/partners'], { ownerId: 'a@x' }), (error) => {
    assert.match(error.message, /^acme\.example\/partners is not an absolute http\(s\) URL/);
    return true;
  });
});

// --- the CLI: the door that used to print a stack ----------------------------------------------

test('the CLI answers a bad URL with one line and exit 2 — no stack, no partial batch', async () => {
  const dir = await storeDir();
  const base = ['--store', `fs:${dir}`, '--owner', 'a@x'];

  for (const bad of ['not-a-url', 'acme.example/partners', '']) {
    assertRefusal(await cli(['import', bad, ...base]), /is not an absolute http\(s\) URL/);
  }
  assertRefusal(await cli(['import', 'ftp://example.com/x', ...base]), /only http and https pages can be pinned \(this one is ftp:\)/);

  const batch = await cli(['import', `${origin}/partners/acme`, 'not-a-url', `${origin}/partners/beta`, ...base]);
  assertRefusal(batch, /^import entry 2 of 3: not-a-url is not an absolute http\(s\) URL/m);

  const listed = await cli(['list', '--json', ...base]);
  assert.deepEqual(JSON.parse(listed.stdout), [], 'a refused batch stores nothing — not even the entries before the bad one');
});

test('--from-file: an unreadable file, bad JSON, a non-array and a URL-less row are all refusals', async () => {
  const dir = await storeDir();
  const base = ['--store', `fs:${dir}`, '--owner', 'a@x'];
  const write = async (name, body) => {
    const file = join(dir, name);
    await writeFile(file, body);
    return file;
  };

  assertRefusal(await cli(['import', '--from-file', join(dir, 'missing.json'), ...base]), /cannot read the file \(no such file\)/);
  assertRefusal(
    await cli(['import', '--from-file', await write('bad.json', 'not json at all'), ...base]),
    /not valid JSON/,
  );
  assertRefusal(
    await cli(['import', '--from-file', await write('object.json', '{"url":"https://a.example"}'), ...base]),
    /expected a JSON array of URLs or objects, got the object/,
  );
  // The silent drop: entry 2 holds no URL. Before this unit the other entry imported and the summary
  // said "1 ok, 0 error(s)" — the row vanished without a word.
  const mixed = await write('mixed-bad.json', JSON.stringify([{ url: `${origin}/partners/acme` }, { name: 'no url' }]));
  assertRefusal(await cli(['import', '--from-file', mixed, ...base]), /1 of 2 entries cannot be imported \(entry 2: no url\/programUrl/);
  assert.deepEqual(JSON.parse((await cli(['list', '--json', ...base])).stdout), [], 'nothing imported');

  // and a credential in a file row is redacted too
  const cred = await write('cred.json', JSON.stringify(['https://user:s3cret@']));
  const refusal = await cli(['import', '--from-file', cred, ...base]);
  assertRefusal(refusal, /https:\/\/\*\*\*@ is not an absolute http\(s\) URL/);
  assert.ok(!refusal.stderr.includes('s3cret'));
});

test('--from-file: padded strings and the documented key names all import, and --dry-run fetches nothing', async () => {
  const dir = await storeDir();
  const base = ['--store', `fs:${dir}`, '--owner', 'a@x'];
  const file = join(dir, 'ok.json');
  await writeFile(
    file,
    JSON.stringify([`  ${origin}/partners/acme  `, { website: `${origin}/partners/beta` }, { programUrl: `${origin}/partners/gamma` }]),
  );

  const dry = await cli(['import', '--from-file', file, '--dry-run', ...base]);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.stdout.trim().split('\n').length, 3, dry.stdout);
  assert.deepEqual(JSON.parse((await cli(['list', '--json', ...base])).stdout), [], 'dry-run wrote nothing');

  const real = await cli(['import', '--from-file', file, ...base]);
  assert.equal(real.code, 0, real.stderr);
  const rows = JSON.parse((await cli(['list', '--json', ...base])).stdout);
  assert.equal(rows.length, 3);
  assert.deepEqual(
    rows.map((row) => new URL(row.listing.url).pathname).sort(),
    ['/partners/acme', '/partners/beta', '/partners/gamma'],
  );
});

// --- REST and MCP: the same sentence, in their own vocabulary -----------------------------------

test('REST: a URL the kernel cannot pin is a 400 with the kernel’s sentence', async () => {
  const engine = new PresenceEngine({ store: new MemoryStore(), fetcher: { async fetch() { throw new Error('no fetch expected'); } } });
  await engine.init();
  const server = await startServer({
    engine,
    tokens: { t1: 'a@x' },
    port: 0,
  });
  const post = async (body) => {
    const response = await fetch(`${server.url}/api/listings`, {
      method: 'POST',
      headers: { authorization: 'Bearer t1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    const missing = await post({});
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error, 'url_required');

    for (const url of ['not-a-url', 'https://[', 'ftp://example.com/x']) {
      const answer = await post({ url });
      assert.equal(answer.status, 400, `${url} → ${answer.status}`);
      assert.equal(answer.body.error, 'invalid_url');
      assert.match(answer.body.message, /is not an absolute http\(s\) URL/);
    }
    const cred = await post({ url: 'https://user:s3cret@' });
    assert.equal(cred.status, 400);
    assert.ok(!JSON.stringify(cred.body).includes('s3cret'), 'no credential in the body');
  } finally {
    await server.close();
  }
});

test('MCP: import_listing answers the same sentence as a tool result error', async () => {
  const dir = await storeDir();
  const child = spawn('node', [CLI, 'mcp', '--store', `fs:${dir}`, '--owner', 'a@x'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  const pending = new Map();
  let nextId = 0;
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    const waiter = pending.get(message.id);
    if (waiter) {
      pending.delete(message.id);
      waiter(message);
    }
  });
  const call = (method, params) =>
    new Promise((resolve) => {
      const id = ++nextId;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    for (const url of ['not-a-url', 'https://[']) {
      const answer = await call('tools/call', { name: 'import_listing', arguments: { url } });
      const result = answer.result;
      assert.equal(result.isError, true, `${url} should be a tool result error`);
      assert.match(result.content[0].text, /is not an absolute http\(s\) URL/);
    }
  } finally {
    child.kill();
  }
});
