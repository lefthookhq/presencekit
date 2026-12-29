import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore, PresenceEngine, createMcpHandler } from '../dist/index.js';
import { PAGE_V1, PAGE_V2, fakeFetcher } from './helpers/fixtures.mjs';

const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

let fixture;
let origin;
let page = PAGE_V1;
let fetches = 0;

/** A real HTTP fixture: the MCP child process uses the real fetcher, so this is an end-to-end run. */
before(async () => {
  fixture = createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('no robots here');
      return;
    }
    if (req.url === '/partners/acme' || req.url === '/partners/acme/pricing') {
      fetches += 1;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page.replaceAll('/partners/acme-sync', '/partners/acme'));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<!doctype html><html><body><h1>Not found</h1></body></html>');
  });
  await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${fixture.address().port}`;
});

after(async () => {
  await new Promise((resolve) => fixture.close(resolve));
});

/** Minimal MCP stdio client: one process, JSON per line, responses matched by id. */
async function connect() {
  const storeDir = await mkdtemp(join(tmpdir(), 'presencekit-mcp-'));
  const child = spawn(
    'node',
    [CLI, 'mcp', '--store', `fs:${storeDir}`, '--owner', 'owner-mcp', '--min-interval', '0'],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const pending = new Map();
  const unsolicited = [];
  let nextId = 0;
  let stderr = '';

  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    const waiter = pending.get(message.id);
    if (waiter) {
      pending.delete(message.id);
      waiter(message);
    } else {
      unsolicited.push(message);
    }
  });

  const sendRaw = (text) => child.stdin.write(`${text}\n`);
  const send = (message) => sendRaw(JSON.stringify(message));
  const request = (method, params) => {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}; stderr: ${stderr}`)), 15000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    });
  };
  const callTool = async (name, args = {}) => {
    const response = await request('tools/call', { name, arguments: args });
    assert.equal(response.error, undefined, `unexpected protocol error: ${JSON.stringify(response.error)}`);
    const result = response.result;
    return { ...result, body: JSON.parse(result.content[0].text) };
  };

  return {
    child,
    send,
    sendRaw,
    request,
    callTool,
    unsolicited,
    storeDir,
    stderr: () => stderr,
    close: () =>
      new Promise((resolve) => {
        child.once('exit', resolve);
        child.stdin.end();
      }),
  };
}

test('mcp: initialize negotiates a protocol version and advertises tools', async () => {
  const client = await connect();
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '0.0.0' },
    });
    assert.equal(init.jsonrpc, '2.0');
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'presencekit');
    assert.equal(init.result.capabilities.tools.listChanged, false);

    // Notifications take no response — nothing may appear on stdout for them.
    client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

    const list = await client.request('tools/list');
    assert.deepEqual(
      list.result.tools.map((tool) => tool.name).sort(),
      ['check_listing', 'get_diff', 'import_listing', 'list_listings', 'transition_listing'],
    );
    for (const tool of list.result.tools) {
      assert.equal(tool.inputSchema.type, 'object', `${tool.name} declares an input schema`);
      assert.ok(tool.description.length > 20, `${tool.name} explains itself`);
    }
    assert.equal(client.unsolicited.length, 0, 'no response was written for the notification');
  } finally {
    await client.close();
  }
});

test('mcp: import_listing pins a real URL and returns three axes, never one score', async () => {
  const client = await connect();
  try {
    const url = `${origin}/partners/acme`;
    const imported = await client.callTool('import_listing', { url });
    assert.equal(imported.isError, undefined);
    assert.equal(imported.body.created, true);
    assert.equal(imported.body.listing.url, url);
    assert.deepEqual(imported.body.listing.axes.map((a) => a.axis).sort(), ['allowed', 'content', 'performance']);
    assert.ok(imported.body.listing.axes.every((a) => a.checks.length > 0), 'each score keeps its checks');

    const listed = await client.callTool('list_listings', {});
    assert.equal(listed.body.count, 1);
    assert.equal(listed.body.listings[0].url, url);

    // A bad URL is refused before any network call.
    const before = fetches;
    const bad = await client.callTool('import_listing', { url: 'javascript:alert(1)' });
    assert.equal(bad.isError, true);
    assert.match(bad.body.error, /absolute http\(s\) URL/);
    assert.equal(fetches, before, 'the fetcher was never called');

    // A 404 is a liveness signal, not a transport failure: the pin, the observation and the
    // unhealthy `allowed` axis all come back, so the caller can see the page is gone.
    const missing = await client.callTool('import_listing', { url: `${origin}/partners/gone` });
    assert.equal(missing.isError, undefined);
    assert.equal(missing.body.listing.observedStatus, 404);
    assert.equal(missing.body.listing.axes.find((a) => a.axis === 'allowed').status, 'unhealthy');
  } finally {
    await client.close();
  }
});

test('mcp: check_listing re-scores through the same engine and get_diff reports drift', async () => {
  const client = await connect();
  try {
    const url = `${origin}/partners/acme`;
    const imported = await client.callTool('import_listing', { url });
    assert.equal(imported.isError, undefined);

    // One observation is a baseline, and the kernel says so instead of inventing a delta.
    const baseline = await client.callTool('get_diff', { listing: url });
    assert.equal(baseline.isError, undefined);
    assert.equal(baseline.body.diff, null);
    assert.match(baseline.body.reason, /baseline is not a delta/);

    page = PAGE_V2;
    try {
      const checked = await client.callTool('check_listing', { listing: imported.body.listing.id });
      assert.equal(checked.isError, undefined);
      assert.ok(checked.body.drift.counts.material >= 1, JSON.stringify(checked.body.drift.counts));
      assert.deepEqual(checked.body.listing.axes.map((a) => a.axis).sort(), ['allowed', 'content', 'performance']);

      const diff = await client.callTool('get_diff', { listing: url });
      assert.ok(diff.body.diff.changes.length > 0);
      assert.ok(diff.body.diff.changes.some((change) => change.field === 'description'));

      const listed = await client.callTool('list_listings', { status: 'verified' });
      assert.equal(listed.body.count, 1, 'status filter goes through the engine, not a local re-implementation');
      const other = await client.callTool('list_listings', { status: 'live' });
      assert.equal(other.body.count, 0);
    } finally {
      page = PAGE_V1;
    }
  } finally {
    await client.close();
  }
});

test('mcp: protocol errors are protocol errors, tool errors are tool results', async () => {
  const client = await connect();
  try {
    const unknownMethod = await client.request('resources/list');
    assert.equal(unknownMethod.error.code, -32601);

    const unknownTool = await client.request('tools/call', { name: 'drop_database', arguments: {} });
    assert.equal(unknownTool.error.code, -32602);
    assert.deepEqual(unknownTool.error.data.tools.sort(), [
      'check_listing',
      'get_diff',
      'import_listing',
      'list_listings',
      'transition_listing',
    ]);

    const notFound = await client.callTool('get_diff', { listing: 'listing-that-does-not-exist' });
    assert.equal(notFound.isError, true);
    assert.match(notFound.body.error, /listing not found/);

    client.sendRaw('this is not json');
    const parseError = await new Promise((resolve) => {
      const timer = setInterval(() => {
        if (client.unsolicited.length) {
          clearInterval(timer);
          resolve(client.unsolicited.shift());
        }
      }, 20);
    });
    assert.equal(parseError.error.code, -32700);
    assert.equal(parseError.id, null);
  } finally {
    await client.close();
  }
});

test('mcp: transition_listing walks the status machine and refuses with the kernel\'s allowed set', async () => {
  const client = await connect();
  try {
    const imported = await client.callTool('import_listing', { url: `${origin}/partners/acme` });
    assert.equal(imported.isError, undefined);
    const id = imported.body.listing.id;
    const status = imported.body.listing.status;
    assert.equal(status, 'verified', 'a fetched import lands at verified');

    // An illegal move is a refusal, not a protocol error: the kernel's sentence plus the table's
    // own set, read where the listing is now — never a hand-kept list in the tool.
    const refused = await client.callTool('transition_listing', { listing: id, to: 'live' });
    assert.equal(refused.isError, true);
    assert.deepEqual(refused.body, {
      error: 'illegal transition verified → live; allowed: applied, lapsed, target',
      from: 'verified',
      to: 'live',
      allowed: ['applied', 'lapsed', 'target'],
    });

    // The whole legal walk, one move at a time.
    const walk = [
      ['applied', 'verified'],
      ['in_review', 'applied'],
      ['live', 'in_review'],
    ];
    for (const [to, from] of walk) {
      const moved = await client.callTool('transition_listing', { listing: id, to });
      assert.equal(moved.isError, undefined, `${from} → ${to} was refused: ${JSON.stringify(moved.body)}`);
      assert.equal(moved.body.from, from);
      assert.equal(moved.body.to, to);
      assert.equal(moved.body.listing.status, to);
    }

    // A no-op is a refusal too, and says where the listing can go from live.
    const noop = await client.callTool('transition_listing', { listing: id, to: 'live' });
    assert.equal(noop.isError, true);
    assert.equal(noop.body.error, 'already live');
    assert.deepEqual(noop.body.allowed, ['lapsed', 'in_review']);

    // The moved listing is readable through every other tool — one store, one engine.
    const listed = await client.callTool('list_listings', { status: 'live' });
    assert.equal(listed.body.count, 1);
    assert.equal(listed.body.listings[0].id, id);

    // A missing or unknown `to` is a usage error naming all eight words, never a refusal.
    for (const args of [{ listing: id }, { listing: id, to: 'launched' }]) {
      const bad = await client.callTool('transition_listing', args);
      assert.equal(bad.isError, true);
      assert.match(bad.body.error, /transition_listing needs "to" to be one of:/);
      for (const word of ['target', 'verified', 'applied', 'in_review', 'live', 'rejected', 'declined', 'lapsed']) {
        assert.match(bad.body.error, new RegExp(`\\b${word}\\b`), `the error names ${word}`);
      }
    }
  } finally {
    await client.close();
  }
});

test('mcp: a transition records one status_changed event with its actor, and another owner cannot move a row', async () => {
  const store = new MemoryStore();
  const fetcher = fakeFetcher({ 'https://directory.example.com/partners/acme': PAGE_V1 });
  const engine = new PresenceEngine({ store, fetcher, now: () => new Date('2026-12-08T12:00:00.000Z') });
  await engine.init();
  const alice = createMcpHandler({ engine, ownerId: 'owner-alice', actor: 'mcp:alice' });
  const bob = createMcpHandler({ engine, ownerId: 'owner-bob' });

  const imported = await alice.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'import_listing', arguments: { url: 'https://directory.example.com/partners/acme' } },
  });
  const id = JSON.parse(imported.result.content[0].text).listing.id;

  const call = (handler, rpcId, args) =>
    handler
      .handle({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: { name: 'transition_listing', arguments: args } })
      .then((response) => ({ ...response.result, body: JSON.parse(response.result.content[0].text) }));

  // The launch actor is the default; an explicit `actor` argument wins over it.
  const first = await call(alice, 2, { listing: id, to: 'applied' });
  assert.equal(first.isError, undefined, JSON.stringify(first.body));
  const second = await call(alice, 3, { listing: id, to: 'in_review', actor: 'human:casey' });
  assert.equal(second.body.from, 'applied');

  const events = (await store.listEvents(id)).filter((event) => event.type === 'status_changed');
  assert.deepEqual(
    events.map((event) => ({ actor: event.actor, data: event.data })),
    [
      { actor: 'mcp:alice', data: { from: 'verified', to: 'applied' } },
      { actor: 'human:casey', data: { from: 'applied', to: 'in_review' } },
    ],
  );

  // Another owner's row is "not found" — never a move, never "forbidden" — and nothing changed.
  const stolen = await call(bob, 4, { listing: id, to: 'live' });
  assert.equal(stolen.isError, true);
  assert.match(stolen.body.error, /listing not found/);
  assert.equal((await store.getListing(id)).status, 'in_review');
  assert.equal((await store.listEvents(id)).filter((event) => event.type === 'status_changed').length, 2);
});

test('mcp: the launch owner is the boundary — another owner\'s listing is not found', async () => {
  const store = new MemoryStore();
  const routes = { 'https://directory.example.com/partners/acme': PAGE_V1 };
  const fetcher = fakeFetcher(routes);
  const engine = new PresenceEngine({
    store,
    fetcher,
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  await engine.init();
  const alice = createMcpHandler({ engine, ownerId: 'owner-alice' });
  const bob = createMcpHandler({ engine, ownerId: 'owner-bob' });

  const imported = await alice.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'import_listing', arguments: { url: 'https://directory.example.com/partners/acme' } },
  });
  const id = JSON.parse(imported.result.content[0].text).listing.id;

  const bobList = await bob.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_listings', arguments: {} } });
  assert.equal(JSON.parse(bobList.result.content[0].text).count, 0, 'bob sees none of alice\'s rows');

  const bobRead = await bob.handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'check_listing', arguments: { listing: id } },
  });
  assert.equal(bobRead.result.isError, true, 'another owner\'s id is "not found", never a check');
  assert.equal(fetcher.calls.length, 1, 'bob\'s refused check never fetched');
});
