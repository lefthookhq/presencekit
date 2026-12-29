import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const CORE_DIR = new URL('../src/core/', import.meta.url).pathname;

const FORBIDDEN_IMPORTS = ['node:http', 'node:https', 'node:net', 'node:tls', 'node:dns', 'node:child_process', 'undici', 'axios', 'node-fetch'];

async function coreFiles() {
  const names = await readdir(CORE_DIR);
  return names.filter((name) => name.endsWith('.ts')).map((name) => join(CORE_DIR, name));
}

test('core purity: no core file imports a network module or an adapter', async () => {
  const files = await coreFiles();
  assert.ok(files.length >= 6, `expected the core to have files, found ${files.length}`);
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    for (const moduleName of FORBIDDEN_IMPORTS) {
      assert.ok(
        !source.includes(`from '${moduleName}`) && !source.includes(`from "${moduleName}`),
        `${file} imports ${moduleName}; fetching belongs behind the Fetcher port`,
      );
    }
    assert.ok(!/from '\.\.\/adapters/.test(source), `${file} imports an adapter; core may depend on ports only`);
  }
});

test('core purity: no core file calls fetch() directly', async () => {
  for (const file of await coreFiles()) {
    const source = await readFile(file, 'utf8');
    assert.ok(!/(?<![.\w])fetch\s*\((?!request:)/.test(source), `${file} calls fetch() — that is the adapter's job`);
  }
});

test('core purity: the only fs usage in core is none', async () => {
  for (const file of await coreFiles()) {
    const source = await readFile(file, 'utf8');
    assert.ok(!source.includes("from 'node:fs"), `${file} touches the filesystem; storage is a port`);
  }
});

test('the public API exports the ports and adapters a host needs', async () => {
  const api = await import('../dist/index.js');
  for (const name of [
    'PresenceEngine',
    'extractFacts',
    'computeHealth',
    'diffFacts',
    'canTransition',
    'HostRateLimiter',
    'createNullDiscoveryProvider',
    'MemoryStore',
    'FsStore',
    'SqliteStore',
    'PostgresStore',
    'HttpFetcher',
    'createStoreFromSpec',
  ]) {
    assert.ok(name in api, `missing export: ${name}`);
  }
});
