import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NODE_FLOOR,
  NPM_FLOOR,
  effectiveNpmCommand,
  parseVersion,
  preflightProblems,
  versionAtLeast,
  whichExecutable,
} from '../scripts/release-preflight.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts/release-preflight.mjs');

test('versions are compared numerically, not as strings', () => {
  assert.equal(versionAtLeast('11.10.0', '11.5.1'), true, '11.10.0 is above 11.5.1');
  assert.equal(versionAtLeast('10.9.7', '11.5.1'), false);
  assert.equal(versionAtLeast('11.5.1', '11.5.1'), true);
  assert.equal(versionAtLeast('11.5.0', '11.5.1'), false);
  assert.equal(versionAtLeast('12.0.0', '11.5.1'), true);
  assert.equal(versionAtLeast('v11.21.3', '11.5.1'), true, 'a leading v is npm’s own spelling');
  assert.equal(versionAtLeast('11.5.1-rc.1', '11.5.1'), false, 'a prerelease of the floor is not the floor');
  assert.equal(versionAtLeast('11.5.1', '11.5.1-rc.1'), true);
  assert.equal(versionAtLeast('nonsense', '11.5.1'), null, 'unreadable is never a pass');
  assert.equal(versionAtLeast('11.5.1', null), null);
  assert.deepEqual(parseVersion('22.22.2'), { major: 22, minor: 22, patch: 2, prerelease: null });
  assert.equal(parseVersion('11'), null);
});

test('pnpm’s npm-path setting wins over PATH, and an empty answer falls back to npm', () => {
  assert.equal(effectiveNpmCommand(undefined), 'npm');
  assert.equal(effectiveNpmCommand(''), 'npm');
  assert.equal(effectiveNpmCommand('undefined'), 'npm', '`pnpm config get` prints `undefined`, not nothing');
  assert.equal(effectiveNpmCommand('null'), 'npm');
  assert.equal(effectiveNpmCommand('  /opt/npm/bin/npm  '), '/opt/npm/bin/npm');
});

test('the binary the publishing path would run is the first hit on PATH', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pk-which-'));
  try {
    const first = join(dir, 'npm');
    writeFileSync(first, '#!/bin/sh\necho 11.21.3\n');
    chmodSync(first, 0o755);
    assert.equal(whichExecutable('npm', { pathEnv: `${dir}:/nonexistent`, platform: 'linux' }), first);
    assert.equal(whichExecutable('npm', { pathEnv: '/nonexistent', platform: 'linux' }), null);
    const nonExecutable = join(dir, 'npm-not-exec');
    writeFileSync(nonExecutable, 'x');
    chmodSync(nonExecutable, 0o644);
    assert.equal(whichExecutable(nonExecutable, { platform: 'linux' }), null, 'a file that cannot be executed is not the binary');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the pass shape the release job creates is a pass', () => {
  assert.deepEqual(
    preflightProblems({ nodeVersion: '22.22.2', npmVersion: '11.21.3', npmCommand: '/opt/hostedtoolcache/node/22.22.2/x64/bin/npm', configuredNpmPath: 'undefined' }),
    [],
  );
  assert.deepEqual(preflightProblems({ nodeVersion: '24.24.0', npmVersion: '11.21.3', npmCommand: 'npm', configuredNpmPath: '' }), []);
});

test('fail closed: every way the publishing path can be short names itself', () => {
  const base = { nodeVersion: '22.22.2', npmVersion: '11.21.3', npmCommand: 'npm', configuredNpmPath: '' };

  assert.match(preflightProblems({ ...base, npmVersion: '10.9.7' }).join('\n'), /npm 10\.9\.7 .* below npm's 11\.5\.1 trusted-publishing floor/);
  assert.match(preflightProblems({ ...base, npmVersion: null }).join('\n'), /cannot read a version from/);
  assert.match(preflightProblems({ ...base, nodeVersion: '22.13.0' }).join('\n'), /node 22\.13\.0 is below the 22\.14\.0 floor/);
  assert.match(preflightProblems({ ...base, nodeVersion: null }).join('\n'), /node \(unreadable\) is below the 22\.14\.0 floor/);

  // an `npm-path` override is the silent way to publish with an old npm — it must be named, not hidden
  const overridden = preflightProblems({ ...base, configuredNpmPath: '/usr/local/bin/npm', npmCommand: '/usr/local/bin/npm', npmVersion: '9.8.1' });
  assert.match(overridden.join('\n'), /the `npm-path` setting \(\/usr\/local\/bin\/npm\)/);
  assert.match(overridden.join('\n'), /npm 9\.8\.1/);
});

test('the CLI exits 1 on an npm below the floor and 0 on one above it, without a registry', () => {
  const run = (npmScript) => {
    const dir = mkdtempSync(join(tmpdir(), 'pk-preflight-'));
    try {
      const npm = join(dir, 'npm');
      writeFileSync(npm, `#!/bin/sh\n${npmScript}\n`);
      chmodSync(npm, 0o755);
      // pnpm stays reachable (it is what answers `pnpm config get npm-path`); our npm shadows PATH's
      const path = `${dir}:${process.env.PATH}`;
      try {
        const out = execFileSync(process.execPath, [SCRIPT], { encoding: 'utf8', env: { ...process.env, PATH: path } });
        return { status: 0, out };
      } catch (error) {
        return { status: error.status, out: String(error.stdout ?? '') };
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const pass = run('echo 11.21.3');
  assert.equal(pass.status, 0);
  assert.match(pass.out, /npm version\s+11\.21\.3\s+\(floor 11\.5\.1\)/);
  assert.match(pass.out, /ok {2}the npm this `pnpm changeset publish` would run can mint a token/);
  assert.match(pass.out, /the live OIDC exchange is not exercised here/, 'the caveat travels with the pass');

  const fail = run('echo 10.9.7');
  assert.equal(fail.status, 1, 'a floor miss is an exit 1, not a warning');
  assert.match(fail.out, /FAIL {2}npm 10\.9\.7 .* below npm's 11\.5\.1 trusted-publishing floor/);

  const unreadable = run('exit 3');
  assert.equal(unreadable.status, 1);
  assert.match(unreadable.out, /cannot read a version from/);

  assert.ok(NODE_FLOOR === '22.14.0' && NPM_FLOOR === '11.5.1');
});
