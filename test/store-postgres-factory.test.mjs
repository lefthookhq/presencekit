import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The postgres spec is a dynamic import of `pg` — the one door that depends on what is *installed*,
// not on what the kernel ships. These tests build a scratch copy of the built adapter beside a stub
// `pg` package, so they exercise the real import path (and the connection string it must carry)
// without installing or connecting to anything.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SPEC = 'postgres://presence:s3cret-pass@db.example:5432/presence?sslmode=require';

const PG_STUB = `class Pool {
  constructor(config) {
    this.config = config;
    this.ends = 0;
    globalThis.__pools = globalThis.__pools ?? [];
    globalThis.__pools.push(this);
  }
  async query(text, values) {
    this.queries = this.queries ?? [];
    this.queries.push({ text, values });
    return { rows: [] };
  }
  async end() {
    this.ends += 1;
  }
}
module.exports = { Pool };
`;

/** A scratch dir holding the built adapters, optionally with a stub `pg` beside them. */
async function scratch({ withPg }) {
  const dir = await mkdtemp(join(tmpdir(), withPg ? 'presencekit-pg-yes-' : 'presencekit-pg-no-'));
  await cp(join(ROOT, 'dist'), join(dir, 'dist'), { recursive: true });
  if (withPg) {
    const pkg = join(dir, 'node_modules', 'pg');
    await mkdir(pkg, { recursive: true });
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: 'pg', version: '0.0.1-stub', main: 'index.js' }));
    await writeFile(join(pkg, 'index.js'), PG_STUB);
  }
  const factory = pathToFileURL(join(dir, 'dist', 'adapters', 'factory.js')).href;
  return { dir, ...(await import(factory)) };
}

test('a postgres: spec opens a pool with the connection string verbatim, and the store owns it', async () => {
  const { createStoreFromSpec } = await scratch({ withPg: true });
  globalThis.__pools = [];
  const store = await createStoreFromSpec(SPEC);
  assert.equal(store.name, 'postgres', 'the spec resolves to the postgres adapter');
  const [pool] = globalThis.__pools;
  assert.ok(pool, 'a Pool was constructed — the spec is not a dead door');
  assert.deepEqual(pool.config, { connectionString: SPEC }, 'the connection string reaches the driver intact');
  await store.init();
  assert.match(pool.queries[0].text, /CREATE TABLE IF NOT EXISTS presence_listings/);
  await store.close();
  assert.equal(pool.ends, 1, 'a pool the store opened is closed by the store, once');
  assert.equal(pool.config.connectionString, SPEC, 'closing does not rewrite the config');
});

test('postgresql: is the same spec as postgres:', async () => {
  const { createStoreFromSpec } = await scratch({ withPg: true });
  globalThis.__pools = [];
  const url = 'postgresql://u@h:5432/d';
  const store = await createStoreFromSpec(url);
  assert.equal(store.name, 'postgres');
  assert.equal(globalThis.__pools[0].config.connectionString, url);
});

test('a host-supplied client wins, is used, and is never closed by the store', async () => {
  const { createStoreFromSpec } = await scratch({ withPg: false });
  const calls = [];
  let ends = 0;
  const store = await createStoreFromSpec('postgres://u@h/d', {
    pg: {
      async query(text, values) {
        calls.push({ text, values });
        return { rows: [] };
      },
      async end() {
        ends += 1;
      },
    },
  });
  assert.equal(store.name, 'postgres', 'no driver is needed when the client is supplied');
  await store.init();
  assert.equal(calls.length, 1, 'the supplied client is the one that queried');
  await store.close();
  assert.equal(ends, 0, 'the host owns its client: close() must not end it');
});

test('with no pg resolvable the spec is a named error that never echoes the password', async () => {
  const { createStoreFromSpec, StoreSpecError } = await scratch({ withPg: false });
  const error = await createStoreFromSpec(SPEC).then(
    () => null,
    (cause) => cause,
  );
  assert.ok(error instanceof StoreSpecError, 'a configuration error, not a bare Error');
  assert.equal(error.spec, SPEC);
  assert.match(error.message, /`pg` package does not resolve/, 'names the missing driver');
  assert.match(error.message, /pnpm add pg/, 'names the install command');
  assert.match(error.message, /createStoreFromSpec\(.+?\{\s*pg/, 'names the injected-client remedy');
  assert.ok(!error.message.includes('s3cret-pass'), 'a connection string carries a password: never print it');
});

test('postgres: with no connection string is a named error, not an fs directory', async () => {
  const { createStoreFromSpec, StoreSpecError } = await scratch({ withPg: true });
  for (const spec of ['postgres:', 'postgresql:']) {
    const error = await createStoreFromSpec(spec).then(
      () => null,
      (cause) => cause,
    );
    assert.ok(error instanceof StoreSpecError, spec);
    assert.match(error.message, /has no connection string/, spec);
  }
});

test('an empty spec is refused rather than becoming a store named after nothing', async () => {
  const { createStoreFromSpec, StoreSpecError } = await scratch({ withPg: false });
  const error = await createStoreFromSpec('   ').then(
    () => null,
    (cause) => cause,
  );
  assert.ok(error instanceof StoreSpecError);
  assert.match(error.message, /store spec is empty/);
});

test('the CLI answers a postgres spec it cannot open in one line, exit 2 — no stack, no password', async () => {
  const { dir } = await scratch({ withPg: false });
  // realpath: on macOS the scratch dir sits under /var, a symlink to /private/var, and the CLI's
  // isMain compares argv[1] to import.meta.url verbatim (see the note in STATE — that is its own,
  // separate defect, not this unit's).
  const cli = realpathSync(join(dir, 'dist', 'cli', 'main.js'));
  const run = spawnSync(process.execPath, [cli, 'list', '--store', SPEC], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(run.status, 2, `expected exit 2, got ${run.status}: ${run.stderr}`);
  assert.match(run.stderr, /pnpm add pg/);
  assert.ok(!run.stderr.includes('s3cret-pass'), 'the connection string (password and all) stays out of stderr');
  assert.ok(!/\n\s+at /.test(run.stderr), `no stack trace: ${run.stderr}`);
});
