/**
 * Importing the kernel must not load `node:sqlite` — and a CLI run must not either.
 *
 * Some Node releases emit `ExperimentalWarning: SQLite is an experimental feature` the moment `node:sqlite`
 * is *loaded*, not when a database is opened. `store-sqlite.ts` had a static
 * `import { DatabaseSync } from 'node:sqlite'`, and `adapters/factory.ts` imports it, and the CLI
 * imports the factory at module load — so every `presencekit <anything>` run printed the warning
 * on stderr, including `--help`, and every consumer doing `import 'presencekit'` saw it once.
 * That makes "one line on stderr" true only under `NODE_NO_WARNINGS=1`, which the CLI tests set.
 *
 * What this suite pins:
 *  - `import('presencekit')` and `import('presencekit/adapters/factory')` in a fresh process emit
 *    nothing on stderr;
 *  - `presencekit --help` and an fs-store `presencekit list` emit nothing on stderr;
 *  - a sqlite store works and preserves the runtime’s own warning behavior when used,
 *    not removed (a "fix" that deleted the import would fail the end-to-end case);
 *  - the built adapter carries no static `node:sqlite` import (so the lazy import cannot regress).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'dist/cli/main.js');
const INDEX = join(ROOT, 'dist/index.js');
const FACTORY = join(ROOT, 'dist/adapters/factory.js');
const SQLITE = join(ROOT, 'dist/adapters/store-sqlite.js');

/**
 * Run a child with a *clean* environment: the suite's own process may inherit NODE_NO_WARNINGS or
 * NODE_OPTIONS from a parent, and the whole point is what an ordinary user's process sees.
 */
async function child(args, { env = {} } = {}) {
  const base = { ...process.env };
  delete base.NODE_NO_WARNINGS;
  delete base.NODE_OPTIONS;
  try {
    const { stdout, stderr } = await run('node', args, { cwd: ROOT, env: { ...base, ...env } });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

/** A child whose only job is to import one module and exit — no output, no work. */
const importOnly = (file) => child(['--input-type=module', '-e', `await import(${JSON.stringify(file)});`]);

test('importing the kernel does not load node:sqlite, so it does not warn', async () => {
  const result = await importOnly(INDEX);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '', `importing dist/index.js wrote to stderr:\n${result.stderr}`);
});

test('importing the store factory alone does not load node:sqlite', async () => {
  const result = await importOnly(FACTORY);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '', `importing dist/adapters/factory.js wrote to stderr:\n${result.stderr}`);
});

test('presencekit --help is silent on stderr', async () => {
  const result = await child([CLI, '--help']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /Usage/);
  assert.equal(result.stderr, '', `--help wrote to stderr:\n${result.stderr}`);
});

test('a CLI run that touches no sqlite store is silent on stderr', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'presencekit-lazy-fs-'));
  const result = await child([CLI, 'list', '--store', `fs:${join(dir, 'store')}`, '--owner', 'a@example.com']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /no listings yet/);
  assert.equal(result.stderr, '', `fs-store list wrote to stderr:\n${result.stderr}`);
});

test('a sqlite store works and preserves the current Node runtime’s warning behavior', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'presencekit-lazy-sqlite-'));
  const db = join(dir, 'presence.db');
  const script = `
    const { createStoreFromSpec } = await import(${JSON.stringify(FACTORY)});
    const store = await createStoreFromSpec('sqlite:${db}');
    await store.init();
    await store.putListing({
      id: 'l1', url: 'https://acme.example/partners', ownerId: 'a@example.com',
      type: 'partner_directory', status: 'target', tags: [], name: null,
      claimState: 'unclaimable', howWeKnow: 'imported', programUrl: null, lastCheckedAt: null,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    });
    const back = await store.getListing('l1');
    await store.close();
    process.stdout.write(JSON.stringify({ name: store.name, url: back && back.url }));
  `;
  const result = await child(['--input-type=module', '-e', script.replaceAll('\n', ' ')]);
  assert.equal(result.code, 0, `sqlite child failed:\n${result.stderr}`);
  assert.deepEqual(JSON.parse(result.stdout), { name: 'sqlite', url: 'https://acme.example/partners' });
  // Node releases differ. Compare with a direct import in the same clean runtime.
  const control = await importOnly('node:sqlite');
  assert.equal(control.code, 0);
  if (/ExperimentalWarning: SQLite/.test(control.stderr)) {
    assert.match(result.stderr, /ExperimentalWarning: SQLite/);
  } else {
    assert.equal(control.stderr, '');
    assert.equal(result.stderr, '');
  }
});

test('the built adapter has no static node:sqlite import, only the lazy one', async () => {
  const source = await readFile(SQLITE, 'utf8');
  assert.doesNotMatch(source, /^\s*import\s[^\n]*from\s+['"]node:sqlite['"]/m);
  assert.match(source, /await import\(['"]node:sqlite['"]\)/);
});
