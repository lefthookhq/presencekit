import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { KERNEL_VERSION } from '../dist/index.js';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

/**
 * Check the shape of the package here. A version that
 * is typed out by hand disagrees with the tarball the moment `changeset version` bumps it, and an
 * export map that loses an entry point breaks a consumer that only finds out in production.
 */

test('KERNEL_VERSION is read from package.json, never a literal', () => {
  assert.equal(KERNEL_VERSION, manifest.version);
});

test('manifest ships the entry points and the bin a consumer installs', () => {
  assert.equal(manifest.bin?.presencekit, './dist/cli/main.js');
  const entryPoints = ['.', './mcp', './adapters/fs', './adapters/sqlite', './adapters/postgres', './adapters/memory', './adapters/http'];
  for (const spec of entryPoints) {
    assert.ok(manifest.exports?.[spec], `export map is missing ${spec}`);
  }
  assert.ok(manifest.files?.includes('dist'), 'files must ship dist, or the tarball has no code');
  assert.ok(!manifest.dependencies || Object.keys(manifest.dependencies).length === 0, 'the kernel has zero runtime dependencies');
});
