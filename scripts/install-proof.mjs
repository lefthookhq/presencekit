#!/usr/bin/env node
/**
 * Install and exercise the locally packed release candidate.
 *
 * What it proves, in order:
 *   1. the tarball `npm pack` produces at the version changesets will release contains exactly the
 *      files a consumer needs (dist + README + LICENSE, no src/, test/ or scripts/);
 *   2. it declares no required runtime dependencies and runs headlessly without React;
 *   3. it installs into a scratch project from the tarball alone (no registry, no link, no
 *      PRESENCEKIT_LOCAL) and the installed CLI imports, lists, re-checks and diffs a real listing;
 *   4. the explicitly supplied host adapter runs against that same installed copy with
 *      `PRESENCEKIT_LOCAL` unset, and its declared pin is satisfiable by the packed version;
 *   5. a negative control: the same capability without the kernel installed fails with its own
 *      stated message instead of silently reaching into a checkout. That is the failure mode a
 *      wrong pin produces in production.
 *
 *   node scripts/install-proof.mjs [--version 0.1.0] [--capability <dir>] [--report <file>]
 *                                  [--no-build] [--keep] [--strict]
 *
 * The standalone proof reports why it skips checks 4 and 5. Use --strict to require an adapter.
 */

import { spawn } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAILURE_MODE_DOC = 'docs/install-proof.md';

const args = parseArgs(process.argv.slice(2));
const checks = [];
let workdir = null;
let fixtureProcess = null;

function parseArgs(argv) {
  const out = { build: true, keep: false, strict: false, version: null, capability: null, report: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--no-build') out.build = false;
    else if (arg === '--keep') out.keep = true;
    else if (arg === '--strict') out.strict = true;
    else if (arg === '--version') out.version = argv[++i];
    else if (arg === '--capability') {
      out.capability = argv[++i];
      if (!out.capability || out.capability.startsWith('--')) throw new Error('--capability needs a directory');
    }
    else if (arg === '--report') out.report = argv[++i];
    else throw new Error(`unknown argument: ${arg}`);
  }
  return out;
}

/**
 * `ok: null` plus a stated reason is the honest form (see `docs/honesty.md`). It only makes a run
 * red when the skip was not declared: a check that cannot be measured in this tree, with its reason
 * printed and counted, is not the same as a check that silently passed. `--strict` requires every
 * check, which is what an attended two-repo run should do.
 */
function record(id, ok, detail, { declared = false } = {}) {
  checks.push({ id, ok, detail, declared });
  const mark = ok === true ? 'ok  ' : ok === null ? 'skip' : 'FAIL';
  console.log(`${mark}  ${id}${detail ? ` — ${detail}` : ''}`);
  return ok;
}

async function run(cmd, cmdArgs, { cwd = ROOT, env = process.env, allowFailure = false } = {}) {
  const child = spawn(cmd, cmdArgs, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  const result = { code, stdout, stderr };
  if (code !== 0 && !allowFailure) {
    throw new Error(`${cmd} ${cmdArgs.join(' ')} exited ${code}\n${stderr || stdout}`);
  }
  return result;
}

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label}: expected JSON, got ${JSON.stringify(text.slice(0, 200))} (${error.message})`);
  }
}

/** Minimal semver range check for the shapes the capability actually uses (exact, ^, ~, >=). */
function satisfies(version, range) {
  const parse = (value) => {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
    if (!match) return null;
    return match.slice(1).map(Number);
  };
  const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  const current = parse(version);
  if (!current) return { ok: false, reason: `unparseable version ${version}` };
  for (const clause of String(range).split('||').map((part) => part.trim())) {
    const operator = clause.startsWith('^') ? '^' : clause.startsWith('~') ? '~' : clause.startsWith('>=') ? '>=' : '=';
    const base = parse(clause.replace(/^[\^~]|^>=/, ''));
    if (!base) return { ok: false, reason: `unparseable range ${range}` };
    const c = cmp(current, base);
    if (operator === '=' && c === 0) return { ok: true };
    if (operator === '>=' && c >= 0) return { ok: true };
    if (operator === '^' && c >= 0 && current[0] === base[0]) return { ok: true };
    if (operator === '~' && c >= 0 && current[0] === base[0] && current[1] === base[1]) return { ok: true };
  }
  return { ok: false, reason: `${version} does not satisfy ${range}` };
}

async function releaseVersion(currentVersion) {
  if (args.version) return { version: args.version, source: '--version' };
  const changesetBin = path.join(ROOT, 'node_modules', '.bin', 'changeset');
  if (!existsSync(changesetBin)) {
    return { version: currentVersion, source: 'package.json (changesets not installed)' };
  }
  const statusFile = path.join(workdir, 'changeset-status.json');
  const result = await run(changesetBin, ['status', '--output', statusFile], { allowFailure: true });
  if (result.code !== 0) {
    return { version: currentVersion, source: `package.json (changeset status exited ${result.code})` };
  }
  const status = parseJson(await readFile(statusFile, 'utf8'), 'changeset status');
  const release = Array.isArray(status.releases) ? status.releases.find((item) => item.name === 'presencekit') : null;
  if (!release?.newVersion) {
    return { version: currentVersion, source: 'package.json (no pending release)' };
  }
  return {
    version: release.newVersion,
    source: `changesets (${release.type} over ${release.oldVersion}, ${release.changesets.length} changeset(s))`,
  };
}

async function stagePackage(version) {
  const stage = path.join(workdir, 'stage');
  await mkdir(stage, { recursive: true });
  for (const entry of ['package.json', 'README.md', 'LICENSE', 'dist']) {
    const from = path.join(ROOT, entry);
    if (!existsSync(from)) throw new Error(`cannot stage ${entry}: missing (run the build first)`);
    await cp(from, path.join(stage, entry), { recursive: true });
  }
  const manifest = parseJson(await readFile(path.join(stage, 'package.json'), 'utf8'), 'staged package.json');
  manifest.version = version;
  await writeFile(path.join(stage, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { stage, manifest };
}

async function pack(stage) {
  const outDir = path.join(workdir, 'tarball');
  await mkdir(outDir, { recursive: true });
  const result = await run('npm', ['pack', '--json', '--pack-destination', outDir], { cwd: stage });
  const [info] = parseJson(result.stdout, 'npm pack');
  if (!info?.filename) throw new Error(`npm pack reported no filename: ${result.stdout}`);
  const tarball = path.join(outDir, path.basename(info.filename));
  return { tarball, info };
}

function assertTarballShape(info, manifest) {
  if (!Array.isArray(info.files)) return record('tarball.file-list', false, 'npm pack --json returned no file list');
  const files = info.files.map((file) => file.path);
  const required = ['package.json', 'README.md', 'LICENSE', 'dist/index.js', 'dist/index.d.ts', 'dist/cli/main.js', 'dist/mcp/server.js'];
  for (const entry of Object.values(manifest.exports ?? {})) {
    const targets = typeof entry === 'string' ? [entry] : Object.values(entry);
    for (const target of targets) required.push(target.replace(/^\.\//, ''));
  }
  const missing = required.filter((file) => !files.includes(file));
  const forbidden = files.filter((file) => /^(src|test|scripts)\//.test(file));
  if (missing.length) return record('tarball.file-list', false, `missing ${missing.join(', ')}`);
  if (forbidden.length) return record('tarball.file-list', false, `leaked source paths: ${forbidden.slice(0, 5).join(', ')}`);
  record('tarball.file-list', true, `${files.length} files, all required entries present, no src/test/scripts`);
  return true;
}

async function main() {
  workdir = await mkdtemp(path.join(tmpdir(), 'presencekit-install-proof-'));
  console.log(`workdir: ${workdir}\n`);

  const repoManifest = parseJson(await readFile(path.join(ROOT, 'package.json'), 'utf8'), 'package.json');

  if (args.build) {
    const build = await run('npm', ['run', 'build'], { allowFailure: true });
    if (!record('build', build.code === 0, build.code === 0 ? 'npm run build' : build.stderr.trim().split('\n').slice(-3).join(' | '))) {
      return finish();
    }
  }

  const { version, source } = await releaseVersion(repoManifest.version);
  record('release-version', true, `${version} (${source}); repo package.json says ${repoManifest.version}`);

  const { stage, manifest } = await stagePackage(version);
  const { tarball, info } = await pack(stage);
  record('pack', true, `${path.basename(tarball)} · ${info.size} bytes packed / ${info.unpackedSize} unpacked`);

  assertTarballShape(info, manifest);

  const noRuntimeDeps = !manifest.dependencies || Object.keys(manifest.dependencies).length === 0;
  const peers = Object.keys(manifest.peerDependencies ?? {});
  const onlyOptionalReact = peers.length === 1 && peers[0] === 'react'
    && manifest.peerDependenciesMeta?.react?.optional === true;
  const noOptionalDeps = !Object.keys(manifest.optionalDependencies ?? {}).length;
  record(
    'manifest.runtime',
    noRuntimeDeps && noOptionalDeps && onlyOptionalReact && manifest.bin?.presencekit === './dist/cli/main.js',
    `dependencies ${noRuntimeDeps ? 'none' : JSON.stringify(manifest.dependencies)} · peers ${peers.join(', ')} · optional React only ${onlyOptionalReact} · bin ${manifest.bin?.presencekit}`,
  );

  const pinned = ['.', './client', './headless', './browser', './react', './listings.css', './mcp', './adapters/fs', './adapters/sqlite', './adapters/postgres', './adapters/memory', './adapters/http'];
  const missingExports = pinned.filter((spec) => !manifest.exports?.[spec]);
  record(
    'manifest.exports',
    missingExports.length === 0,
    missingExports.length ? `missing ${missingExports.join(', ')}` : `${pinned.length} entry points`,
  );

  // ---- scratch project, installed from the tarball only -------------------------------------
  const project = path.join(workdir, 'project');
  await mkdir(project, { recursive: true });
  await writeFile(
    path.join(project, 'package.json'),
    `${JSON.stringify({ name: 'presencekit-install-proof', private: true, version: '0.0.0', type: 'module' }, null, 2)}\n`,
  );
  const install = await run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error', tarball], {
    cwd: project,
    allowFailure: true,
  });
  if (!record('install', install.code === 0, install.code === 0 ? `npm install ${path.basename(tarball)}` : install.stderr.trim().split('\n').slice(-4).join(' | '))) {
    return finish();
  }

  const installedDir = path.join(project, 'node_modules', 'presencekit');
  const installedManifest = parseJson(await readFile(path.join(installedDir, 'package.json'), 'utf8'), 'installed package.json');
  const topLevel = (await readdir(path.join(project, 'node_modules'))).filter((name) => !name.startsWith('.'));
  record(
    'install.shape',
    installedManifest.version === version && topLevel.length === 1 && topLevel[0] === 'presencekit',
    `node_modules = [${topLevel.join(', ')}] · presencekit@${installedManifest.version} · no transitive packages`,
  );

  // Exercise the installed exports from the consumer directory. A nested or
  // ambient React installation would otherwise mask an unintended dependency.
  const headless = path.join(project, 'headless-proof.mjs');
  await writeFile(headless, `import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createPresenceClient } from 'presencekit/client';
import { createListingsStore } from 'presencekit/headless';
const resolve = createRequire(import.meta.resolve('presencekit/react')).resolve;
assert.throws(() => resolve('react'), { code: 'MODULE_NOT_FOUND' });
const client = createPresenceClient({ api: 'seanstack', transport: async (url, options) => {
  assert.equal(url, '/api/presence/listings');
  assert.equal(options.method, 'GET');
  return Response.json({ listings: [] });
}});
const store = createListingsStore(client);
await store.refresh();
assert.equal(store.getSnapshot().loaded, true);
assert.deepEqual(store.getSnapshot().listings, []);
`);
  const probe = await run(process.execPath, [headless], { cwd: project, allowFailure: true });
  record('install.headless', probe.code === 0, probe.code === 0
    ? 'client and store loaded listings without React' : probe.stderr.slice(-600));

  const bin = path.join(project, 'node_modules', '.bin', 'presencekit');
  const binCheck = existsSync(bin);
  record('install.bin', binCheck, binCheck ? bin : 'bin link missing');

  const versionCheck = path.join(project, 'version-check.mjs');
  await writeFile(versionCheck, "const m = await import('presencekit');\nprocess.stdout.write(String(m.KERNEL_VERSION) + '\\n');\n");
  const versionRun = await run(process.execPath, [versionCheck], { cwd: project, allowFailure: true });
  record(
    'install.version',
    versionRun.code === 0 && versionRun.stdout.trim() === version,
    versionRun.code === 0
      ? `KERNEL_VERSION reports ${versionRun.stdout.trim()} (packed ${version}) — the package knows its own version`
      : versionRun.stderr.trim().split('\n').slice(-3).join(' | '),
  );

  // ---- fixture server ------------------------------------------------------------------------
  const fixture = spawn(process.execPath, [path.join(ROOT, 'scripts', 'proof-fixture-server.mjs')], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  fixtureProcess = fixture;
  const port = await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('fixture server did not announce a port within 10s')), 10_000);
    fixture.stdout.on('data', (chunk) => {
      buffer += chunk;
      const line = buffer.split('\n')[0];
      if (line) {
        clearTimeout(timer);
        resolve(parseJson(line, 'fixture server').port);
      }
    });
    fixture.on('error', reject);
  });
  const listingUrl = `http://127.0.0.1:${port}/partners/acme`;
  const storeSpec = `fs:${path.join(project, '.presencekit')}`;
  const flip = () => fetch(`http://127.0.0.1:${port}/__flip`).then((response) => response.json());

  record('fixture', true, `${listingUrl} (version ${(await fetch(`http://127.0.0.1:${port}/__state`).then((r) => r.json())).version})`);

  // ---- the installed CLI -------------------------------------------------------------------
  const cli = (cliArgs) => run(process.execPath, [bin, ...cliArgs, '--store', storeSpec, '--owner', 'proof@example.com', '--json'], { cwd: project, allowFailure: true });
  const importRun = await cli(['import', listingUrl]);
  const imported = importRun.code === 0 ? parseJson(importRun.stdout, 'import --json') : null;
  const importedResult = Array.isArray(imported) ? imported[0] : null;
  record(
    'cli.import',
    importRun.code === 0 && Boolean(importedResult?.listing?.id) && Array.isArray(importedResult?.health) && importedResult.health.length === 3,
    importRun.code === 0
      ? `id ${importedResult?.listing?.id} · axes ${importedResult?.health?.map((axis) => `${axis.axis}:${axis.status}`).join(' ')}`
      : importRun.stderr.trim().split('\n').slice(-3).join(' | '),
  );
  const id = importedResult?.listing?.id;

  const listRun = await cli(['list']);
  const listed = listRun.code === 0 ? parseJson(listRun.stdout, 'list --json') : null;
  record(
    'cli.list',
    listRun.code === 0 && Array.isArray(listed) && listed.length === 1 && listed[0].listing.id === id,
    listRun.code === 0 ? `${listed.length} listing(s) from the fs store in the scratch project` : listRun.stderr.trim().split('\n').slice(-3).join(' | '),
  );

  await flip();
  const checkRun = await cli(['check', id]);
  const checked = checkRun.code === 0 ? parseJson(checkRun.stdout, 'check --json') : null;
  const checkedResult = Array.isArray(checked) ? checked[0] : null;
  record(
    'cli.check',
    checkRun.code === 0 && checkedResult?.drift?.counts?.material >= 1,
    checkRun.code === 0
      ? `drift counts ${JSON.stringify(checkedResult?.drift?.counts)}`
      : checkRun.stderr.trim().split('\n').slice(-3).join(' | '),
  );

  const diffRun = await cli(['diff', id]);
  const diff = diffRun.code === 0 ? parseJson(diffRun.stdout, 'diff --json') : null;
  const changedFields = (diff?.changes ?? []).map((change) => change.field);
  record(
    'cli.diff',
    diffRun.code === 0 && changedFields.length > 0 && diff?.counts?.material >= 1,
    diffRun.code === 0
      ? `changes ${changedFields.join(', ') || '(none)'} · material ${diff?.counts?.material}`
      : diffRun.stderr.trim().split('\n').slice(-3).join(' | '),
  );

  const serveHelp = await run(process.execPath, [bin, 'serve', '--help'], { cwd: project, allowFailure: true });
  record(
    'cli.serve',
    serveHelp.code === 0 && /--port/.test(serveHelp.stdout + serveHelp.stderr),
    serveHelp.code === 0 ? 'serve --help exits 0 from the installed tarball' : (serveHelp.stderr || serveHelp.stdout).trim().split('\n').slice(-3).join(' | '),
  );

  const capabilityDir = args.capability ?? process.env.PRESENCE_CAPABILITY_DIR;
  if (!capabilityDir) {
    record('capability', null, 'no adapter supplied; use --capability <dir> to include the host checks', { declared: true });
    return finish();
  }
  if (!existsSync(path.join(capabilityDir, 'host.mjs'))) {
    record('capability', false, `no host.mjs in the supplied adapter directory: ${capabilityDir}`);
    return finish();
  }

  const capabilityManifest = parseJson(await readFile(path.join(capabilityDir, 'package.json'), 'utf8'), 'capability package.json');
  const pin = capabilityManifest.dependencies?.presencekit;
  const pinCheck = pin ? satisfies(version, pin) : { ok: false, reason: 'capability declares no presencekit dependency' };
  record('capability.pin', pinCheck.ok, pinCheck.ok ? `pin "${pin}" satisfied by packed ${version}` : `${version} vs pin "${pin}" — ${pinCheck.reason}`);

  const capTarget = path.join(project, 'proof-adapter');
  await mkdir(path.dirname(capTarget), { recursive: true });
  await cp(capabilityDir, capTarget, {
    recursive: true,
    filter: (from) => !from.split(path.sep).includes('node_modules') && !/\.test\.mjs$/.test(from),
  });

  const capabilityProof = path.join(project, 'capability-proof.mjs');
  await writeFile(capabilityProof, CAPABILITY_PROOF_SOURCE);
  // Resolution from *inside* the capability directory is the thing under test, so the probe has to
  // live there too: ESM mirrors `createRequire` do not see the capability's real resolution path.
  const resolveProbe = path.join(capTarget, '_resolve.mjs');
  await writeFile(resolveProbe, "export const resolved = import.meta.resolve('presencekit');\n");
  const proofEnv = { ...process.env };
  delete proofEnv.PRESENCEKIT_LOCAL;
  proofEnv.PRESENCE_STORE = `fs:${path.join(project, '.presence-capability')}`;
  proofEnv.PRESENCE_MIN_INTERVAL_MS = '0';
  proofEnv.PROOF_URL = listingUrl;
  proofEnv.PROOF_FLIP_URL = `http://127.0.0.1:${port}/__flip`;
  const proof = await run(process.execPath, [capabilityProof], { cwd: project, env: proofEnv, allowFailure: true });
  const proofResult = proof.code === 0 ? parseJson(proof.stdout.trim().split('\n').pop(), 'capability proof') : null;
  const insideScratch = proofResult?.resolved?.includes(path.join('node_modules', 'presencekit'));
  record(
    'capability.host',
    proof.code === 0 && proofResult?.importedStatus === 201 && proofResult?.axes === 3 && proofResult?.material >= 1 && insideScratch === true,
    proof.code === 0
      ? `kernel ${proofResult.kernelVersion} resolved from ${proofResult.resolved}; import 201, axes ${proofResult.axes}, drift material ${proofResult.material}, listings ${proofResult.listings}`
      : `${proof.stdout.trim().split('\n').slice(-1)[0]} ${proof.stderr.trim().split('\n').slice(-4).join(' | ')}`,
  );

  // ---- negative control: no kernel installed ------------------------------------------------
  const broken = path.join(workdir, 'broken');
  await mkdir(broken, { recursive: true });
  await cp(capTarget, path.join(broken, 'proof-adapter'), { recursive: true });
  const brokenProof = path.join(broken, 'capability-proof.mjs');
  await writeFile(brokenProof, CAPABILITY_PROOF_SOURCE);
  const brokenRun = await run(process.execPath, [brokenProof], {
    cwd: broken,
    env: { ...proofEnv, PRESENCE_STORE: `fs:${path.join(broken, '.presence')}` },
    allowFailure: true,
  });
  const brokenText = `${brokenRun.stdout}\n${brokenRun.stderr}`;
  record(
    'capability.missing-kernel',
    brokenRun.code !== 0 && /presencekit is not installed/.test(brokenText),
    brokenRun.code !== 0
      ? `fails closed with: ${(brokenText.match(/presencekit is not installed[^\n]*/) ?? [brokenText.trim().slice(0, 160)])[0]}`
      : 'a checkout was resolved without being installed — the proof is not isolating the pin',
  );

  return finish();
}

const CAPABILITY_PROOF_SOURCE = `import path from 'node:path';
import { pathToFileURL } from 'node:url';

const capDir = path.join(process.cwd(), 'proof-adapter');
let resolved = null;
try {
  ({ resolved } = await import(pathToFileURL(path.join(capDir, '_resolve.mjs')).href));
} catch {
  // Nothing installed to resolve — the capability's own error message is what we assert below.
}

const { resetKernelCacheForTests, loadKernel } = await import(pathToFileURL(path.join(capDir, 'kernel.mjs')).href);
resetKernelCacheForTests();
const kernel = await loadKernel({ env: {} }); // env with no PRESENCEKIT_LOCAL at all

const { createHost } = await import(pathToFileURL(path.join(capDir, 'host.mjs')).href);
const host = await createHost({ env: process.env, origin: 'http://capability.example' });
const actor = { tenantId: 'proof-tenant', userId: 'u-1', role: 'staff' };

const call = async (requestPath, init) => {
  const response = await host.api(new Request('http://capability.example' + requestPath, init), actor);
  if (!response) throw new Error('capability returned no response for ' + requestPath);
  return { status: response.status, body: await response.json() };
};

const imported = await call('/api/presence/import', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ url: process.env.PROOF_URL }),
});
const id = imported.body.listing?.id;
const axes = Object.keys(imported.body.listing?.axes ?? {}).length;
await fetch(process.env.PROOF_FLIP_URL); // the page changes between import and re-check
const checked = await call('/api/presence/listings/' + encodeURIComponent(id) + '/check', { method: 'POST' });
const listed = await call('/api/presence/listings');
await host.close();

process.stdout.write(
  JSON.stringify({
    resolved,
    kernelVersion: kernel.KERNEL_VERSION ?? null,
    importedStatus: imported.status,
    axes,
    status: checked.body.listing?.status ?? null,
    material: checked.body.listing?.drift?.counts?.material ?? 0,
    listings: Array.isArray(listed.body.listings) ? listed.body.listings.length : -1,
  }) + '\\n',
);
`;

async function finish() {
  if (fixtureProcess) {
    fixtureProcess.kill('SIGTERM');
    fixtureProcess = null;
  }
  const failed = checks.filter((check) => check.ok === false);
  const skipped = checks.filter((check) => check.ok === null);
  const declaredSkips = skipped.filter((check) => check.declared === true);
  const undeclared = skipped.filter((check) => check.declared !== true);
  // A declared skip is a printed, counted gap; `--strict` (and any CI that wants the two-repo shape)
  // turns it back into a failure.
  const blocking = failed.length + undeclared.length + (args.strict ? declaredSkips.length : 0);
  const passed = checks.filter((check) => check.ok === true).length;
  const summary = {
    ok: blocking === 0,
    checks,
    passed,
    failed: failed.length,
    skipped: skipped.length,
    declaredSkips: declaredSkips.map((check) => check.id),
    undeclaredSkips: undeclared.map((check) => check.id),
    workdir: args.keep ? workdir : null,
  };

  if (args.report) {
    const target = path.resolve(ROOT, args.report);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(summary, null, 2)}\n`);
    console.log(`\nreport: ${target}`);
  }

  const skips = [
    declaredSkips.length > 0 ? `${declaredSkips.length} declared skip(s)` : null,
    undeclared.length > 0 ? `${undeclared.length} undeclared skip(s)` : null,
  ].filter(Boolean).join(', ');
  console.log(`\n${blocking === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed.length} failed${skips ? `, ${skips}` : ''}`);
  if (declaredSkips.length > 0 && blocking === 0) {
    console.log(`declared skips (not measured in this tree): ${declaredSkips.map((check) => check.id).join(', ')} — \`--strict\` requires them`);
  }
  if (failed.length > 0) console.log(`failure modes: ${FAILURE_MODE_DOC}`);
  if (args.keep) console.log(`kept: ${workdir}`);
  else await rm(workdir, { recursive: true, force: true });
  process.exitCode = blocking === 0 ? 0 : 1;
}

main().catch(async (error) => {
  if (fixtureProcess) fixtureProcess.kill('SIGTERM');
  console.error(`\ninstall-proof crashed: ${error?.stack ?? error}`);
  console.error(`failure modes: ${FAILURE_MODE_DOC}`);
  if (workdir && !args?.keep) await rm(workdir, { recursive: true, force: true }).catch(() => {});
  process.exitCode = 1;
});
