import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NPM_FLOOR, parseVersion, versionAtLeast } from '../scripts/release-preflight.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW = join(ROOT, '.github/workflows/release.yml');
const PACKAGE = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

/** One top-level job, from its `  name:` line to the next key at the same indent. */
export function jobBlock(yaml, name) {
  const start = yaml.search(new RegExp(`^  ${name}:\\s*$`, 'm'));
  if (start === -1) return null;
  const rest = yaml.slice(start + 1);
  const next = rest.search(/^  [a-z][\w-]*:\s*$/m);
  return next === -1 ? rest : rest.slice(0, next);
}

/** Everything above `jobs:` — the workflow-wide settings no job may loosen, including `on:`. */
export function topLevel(yaml) {
  const at = yaml.search(/^jobs:\s*$/m);
  return at === -1 ? yaml : yaml.slice(0, at);
}

/** The body of a `workflow_dispatch` input, by name — the lines indented under `${name}:`. */
export function workflowInput(yaml, name) {
  const lines = topLevel(yaml).split('\n');
  const start = lines.findIndex((line) => line.trim() === `${name}:`);
  if (start === -1) return null;
  const indent = lines[start].match(/^\s*/)[0].length;
  const block = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') continue;
    if (line.match(/^\s*/)[0].length <= indent) break;
    block.push(line);
  }
  return block.join('\n');
}

/** The engines floor the package declares, as an exact version (`^22.22.2 || …` → `22.22.2`). */
export function enginesFloor(engines) {
  const match = String(engines ?? '').match(/\^?(\d+\.\d+\.\d+)/);
  return match === null ? null : match[1];
}

/** The `on:` block still declares a push trigger — the read-only bars' signal on every main merge. */
export function runsBarsOnMainPushes(head) {
  const at = head.indexOf('\n  push:\n');
  if (at === -1) return false;
  const line = head.slice(at).split('\n').find((candidate) => candidate.includes('branches:'));
  return line !== undefined && line.replace(/ /g, '') === 'branches:[main]';
}

/**
 * The release workflow is the only place the four deploy bars matter: publishing is the moment a
 * "deploy ready" claim becomes a download. These are the invariants that keep the bars in front of
 * that moment, that keep a push from publishing, and that keep the npm CLI the publishing path shells
 * out to capable of minting a token.
 *
 * A text check, not a YAML parse, because the kernel ships zero runtime dependencies and a test
 * should not add one to prove a file it already has.
 */
export function releaseGateProblems(yaml, { engines, packageManager } = {}) {
  const problems = [];
  const floor = enginesFloor(engines);
  const pnpm = String(packageManager ?? '').replace(/^pnpm@/, '');
  const head = topLevel(yaml);
  const gate = jobBlock(yaml, 'deploy-bars');
  const release = jobBlock(yaml, 'release');

  /* a main push still runs the read-only bars — that is the deploy-ready signal, not a publish */
  if (!/^on:\s*$/m.test(head)) problems.push('no `on:` trigger block');
  if (!/^ {2}push:\s*$/m.test(head)) problems.push('no `push` trigger — a main push must still run the read-only deploy bars');
  else if (!runsBarsOnMainPushes(head)) problems.push('the `push` trigger is not restricted to `main`');

  /* publishing needs an explicit, default-off opt-in, and only a dispatch can provide it */
  if (!/^ {2}workflow_dispatch:\s*$/m.test(head)) problems.push('no `workflow_dispatch` trigger — publishing must be a manual, deliberate act');
  else if (!/^ {4}inputs:\s*$/m.test(head)) problems.push('the `workflow_dispatch` trigger declares no `inputs:` — there is nothing to opt into');
  const publish = workflowInput(yaml, 'publish');
  if (publish === null) {
    problems.push('no `publish` input on `workflow_dispatch` — a dispatch must be able to decline, and to say so');
  } else {
    if (!/^\s+type:\s*boolean\s*$/m.test(publish)) problems.push('the `publish` input is not `type: boolean` — a free-text input is one typo away from publishing');
    const fallback = publish.match(/^\s+default:\s*(\S+)\s*$/m)?.[1];
    if (fallback !== 'false') problems.push(`the \`publish\` input defaults to ${fallback ?? '(nothing)'} — it must default to false, so a dispatch that says nothing publishes nothing`);
    if (parseVersion(publish.match(/^\s+default:\s*(\S+)\s*$/m)?.[1] ?? '') !== null) problems.push('the `publish` input has a version-shaped default — a boolean opt-in is not a value to guess');
  }

  /* the deploy-bars job is the gate itself */
  if (gate === null) {
    problems.push('no `deploy-bars` job');
  } else {
    if (!/^\s+- run: pnpm proof:deploy\s*$/m.test(gate)) problems.push('the deploy-bars job does not run `pnpm proof:deploy`');
    if (/continue-on-error/.test(gate)) problems.push('the gate may not continue on error — that is a gate that reports and proceeds');
    if (/^ {4}if:/m.test(gate)) problems.push('a conditional gate is not a gate');
    if (!/fetch-depth:\s*0/.test(gate)) problems.push('proof:clean archives HEAD with git — the checkout needs full history');
    if (/id-token:\s*write|contents:\s*write|pull-requests:\s*write/.test(gate)) {
      problems.push('the deploy-bars job must not hold write or OIDC permissions — it only reads');
    }
    if (/npm@[0-9]|(?<![a-z])npm install/.test(gate)) problems.push('the deploy-bars job must not install or pin npm — a second npm in the read-only gate is a second publishing path');
  }

  /* the release job is gated by the bars, by a dispatch, by the opt-in, and by main + repo */
  if (release === null) {
    problems.push('no `release` job');
  } else {
    if (!/^\s+needs:\s*(\[\s*)?deploy-bars\s*\]?\s*$/m.test(release)) problems.push('the release job does not `needs: deploy-bars`');
    if (!/^ {4}if:.*refs\/heads\/main/m.test(release)) problems.push('the release job is not restricted to `refs/heads/main` — a manual dispatch from a branch could publish');
    if (!/^ {4}if:.*github\.repository\s*==/m.test(release)) problems.push('the release job does not pin `github.repository` — a fork dispatch could reach the npm identity');
    if (!/^ {4}if:.*github\.event_name\s*==\s*'workflow_dispatch'/m.test(release)) {
      problems.push('the release job is not restricted to a `workflow_dispatch` event — a push to main would version and publish with no human decision');
    }
    if (!/^ {4}if:.*inputs\.publish\s*==\s*true/m.test(release)) {
      problems.push('the release job does not require `inputs.publish == true` — a dispatch with the default would publish');
    }
    if (!/contents:\s*write/.test(release)) problems.push('the release job cannot push the version commit (`contents: write`)');
    if (!/id-token:\s*write/.test(release)) problems.push('the release job cannot mint a provenance/OIDC token (`id-token: write`)');

    /* pnpm 10.12.1 shells out to npm for publishing; that npm must be new enough to mint the token */
    const pinned = release.match(/npm install --global npm@(\d+\.\d+\.\d+)/)?.[1];
    if (pinned === undefined) {
      problems.push('the release job does not pin an npm CLI — pnpm 10.12.1 has no OIDC of its own and Node 22.22.2 ships npm 10.9.7, below the trusted-publishing floor');
    } else {
      if (versionAtLeast(pinned, NPM_FLOOR) !== true) problems.push(`the release job pins npm ${pinned}, below npm's ${NPM_FLOOR} trusted-publishing floor`);
      if (parseVersion(pinned)?.major !== 11) problems.push(`the release job pins npm ${pinned} — the compatible line for Node 22.22.2 is npm 11`);
    }
    const preflight = release.indexOf('node scripts/release-preflight.mjs');
    if (preflight === -1) {
      problems.push('the release job does not run `node scripts/release-preflight.mjs` — a pin is unverified until the binary that path would run is executed');
    } else if (pinned !== undefined && release.indexOf('npm install --global npm@') > preflight) {
      problems.push('the preflight runs before the npm pin — it would measure the wrong binary');
    }
  }

  /* workflow-wide default is read-only: write grants live in the one guarded job */
  const permissionsAt = head.search(/^permissions:\s*$/m);
  if (permissionsAt === -1) problems.push('no workflow-level `permissions:` — the default token is not read-only');
  else if (/write/.test(head.slice(permissionsAt))) {
    problems.push('workflow-level permissions grant write — only the guarded release job may write');
  }

  /* one exact toolchain, matching what the lockfile was proven under */
  if (floor === null) problems.push('package.json declares no exact `engines.node` floor');
  for (const [name, job] of [['deploy-bars', gate], ['release', release]]) {
    if (job === null) continue;
    const nodeVersions = [...job.matchAll(/^\s+node-version:\s*(\S+)(?:\s+#.*)?$/gm)].map((m) => m[1]);
    if (nodeVersions.length === 0) problems.push(`the ${name} job declares no node version`);
    for (const version of nodeVersions) {
      if (!/^\d+\.\d+\.\d+$/.test(version)) problems.push(`the ${name} job uses node ${version} — not an exact declared version`);
      else if (floor !== null && version !== floor) problems.push(`the ${name} job uses node ${version}, but package.json’s floor is ${floor}`);
    }
    const pnpmVersions = [...job.matchAll(/^\s+version:\s*(\S+)(?:\s+#.*)?$/gm)].map((m) => m[1]);
    if (pnpmVersions.length === 0) problems.push(`the ${name} job declares no pnpm version`);
    for (const version of pnpmVersions) {
      if (pnpm !== '' && version !== pnpm) problems.push(`the ${name} job uses pnpm ${version}, but package.json declares ${packageManager}`);
    }
  }
  if (gate !== null && release !== null) {
    const gatePnpm = gate.match(/^\s+version:\s*(\S+)(?:\s+#.*)?$/m)?.[1];
    const releasePnpm = release.match(/^\s+version:\s*(\S+)(?:\s+#.*)?$/m)?.[1];
    if (gatePnpm !== undefined && releasePnpm !== undefined && gatePnpm !== releasePnpm) {
      problems.push(`the gate installs with pnpm ${gatePnpm} and the release builds with pnpm ${releasePnpm}`);
    }
  }
  return problems;
}

const CHECKED_IN = readFileSync(WORKFLOW, 'utf8');
const OPTIONS = { engines: PACKAGE.engines?.node, packageManager: PACKAGE.packageManager };
const bites = (yaml, pattern) => assert.match(releaseGateProblems(yaml, OPTIONS).join('\n'), pattern);

test('the checked-in release workflow gates publishing on the deploy bars', () => {
  assert.deepEqual(releaseGateProblems(CHECKED_IN, OPTIONS), []);
});

test('each invariant bites: remove it and the check names it', () => {
  const real = CHECKED_IN;

  bites(real.replace(/^    needs: deploy-bars\n/m, ''), /does not `needs: deploy-bars`/);
  bites(real.replace('      - run: pnpm proof:deploy\n', ''), /does not run `pnpm proof:deploy`/);
  bites(real.replace('      - run: pnpm proof:deploy\n', '      - run: pnpm proof:deploy\n        continue-on-error: true\n'), /continue on error/);
  bites(real.replace('          fetch-depth: 0 # proof:clean archives HEAD with git; a shallow clone cannot\n', ''), /full history/);
  bites(real.replace('  deploy-bars:', '  proof-bars:'), /no `deploy-bars` job/);
});

test('the release job is main-only and pinned to this repository', () => {
  const real = CHECKED_IN;
  bites(real.replace(/^ {4}if: .*\n/m, ''), /not restricted to `refs\/heads\/main`/);
  bites(real.replace(/^ {4}if: .*\n/m, "    if: github.repository == 'lefthookhq/presencekit'\n"), /not restricted to `refs\/heads\/main`/);
  bites(real.replace(/^ {4}if: .*\n/m, "    if: github.ref == 'refs/heads/main'\n"), /does not pin `github\.repository`/);
});

test('a push to main runs the bars and cannot version or publish', () => {
  // the push trigger survives, so the deploy-ready signal still fires on every merge
  bites(real_CLEAN(), /no `push` trigger/);
  function real_CLEAN() {
    return CHECKED_IN.replace(/^ {2}push:\n {4}branches: \[main\]\n/m, '');
  }

  // drop the event guard and the job becomes reachable from a push
  bites(CHECKED_IN.replace(/ && github\.event_name == 'workflow_dispatch'/, ''), /not restricted to a `workflow_dispatch` event/);
  // a dispatch with the default must not publish
  bites(CHECKED_IN.replace(/ && inputs\.publish == true/, ''), /does not require `inputs\.publish == true`/);
  bites(CHECKED_IN.replace(' && inputs.publish == true', ' && true'), /does not require `inputs\.publish == true`/);
});

test('the publish opt-in is boolean, default false, and cannot be guessed', () => {
  bites(CHECKED_IN.replace('        type: boolean\n', '        type: string\n'), /not `type: boolean`/);
  bites(CHECKED_IN.replace('        default: false\n', '        default: true\n'), /must default to false/);
  bites(CHECKED_IN.replace('        default: false\n', ''), /defaults to \(nothing\)/);
  bites(CHECKED_IN.replace('  workflow_dispatch:\n', ''), /no `workflow_dispatch` trigger/);
  bites(CHECKED_IN.replace('    inputs:\n      publish:', '      publish:'), /declares no `inputs:`/);
});

test('the release job pins an npm that can mint a trusted-publishing token, and the gate pins none', () => {
  bites(CHECKED_IN.replace(/      - name: Pin the npm CLI trusted publishing needs\n        run: npm install --global npm@11\.21\.3 --no-audit --no-fund\n/, ''), /does not pin an npm CLI/);
  bites(CHECKED_IN.replace('npm@11.21.3', 'npm@10.9.7'), /below npm's 11\.5\.1 trusted-publishing floor/);
  bites(CHECKED_IN.replace('npm@11.21.3', 'npm@12.0.0'), /the compatible line for Node 22\.22\.2 is npm 11/);
  bites(CHECKED_IN.replace('npm@11.21.3', 'npm@11.5.0'), /below npm's 11\.5\.1 trusted-publishing floor/);
  bites(
    CHECKED_IN.replace('      - run: pnpm install --frozen-lockfile\n      - run: pnpm proof:deploy\n', '      - run: npm install --global npm@11.21.3\n      - run: pnpm proof:deploy\n'),
    /deploy-bars job must not install or pin npm/,
  );
});

test('the preflight runs, runs after the pin, and the script it names exists', () => {
  bites(CHECKED_IN.replace('      - name: Preflight — the publishing path\'s npm can mint a token\n        run: node scripts/release-preflight.mjs\n', ''), /does not run `node scripts\/release-preflight\.mjs`/);
  const swapped = CHECKED_IN.replace(
    '      - name: Pin the npm CLI trusted publishing needs\n        run: npm install --global npm@11.21.3 --no-audit --no-fund\n      - name: Preflight — the publishing path\'s npm can mint a token\n        run: node scripts/release-preflight.mjs\n',
    '      - name: Preflight — the publishing path\'s npm can mint a token\n        run: node scripts/release-preflight.mjs\n      - name: Pin the npm CLI trusted publishing needs\n        run: npm install --global npm@11.21.3 --no-audit --no-fund\n',
  );
  bites(swapped, /preflight runs before the npm pin/);
  assert.ok(existsSync(join(ROOT, 'scripts/release-preflight.mjs')), 'scripts/release-preflight.mjs exists');
  assert.equal(PACKAGE.scripts?.['release:preflight'], 'node scripts/release-preflight.mjs', 'package.json tells a maintainer the same command');
});

test('write and OIDC grants exist only in the guarded release job', () => {
  bites(CHECKED_IN.replace('permissions:\n  contents: read\n', 'permissions:\n  contents: write\n'), /workflow-level permissions grant write/);
  bites(CHECKED_IN.replace('permissions:\n  contents: read\n', ''), /no workflow-level `permissions:`/);
  bites(
    CHECKED_IN.replace(
      '    permissions:\n      contents: read\n    steps:\n      - uses: actions/checkout@v4',
      '    permissions:\n      contents: read\n      id-token: write\n    steps:\n      - uses: actions/checkout@v4',
    ),
    /must not hold write or OIDC permissions/,
  );
});

test('one exact toolchain, the one the package declares', () => {
  bites(CHECKED_IN.replaceAll('node-version: 22.22.2', 'node-version: 22.22.1'), /uses node 22\.22\.1, but package\.json’s floor is 22\.22\.2/);
  bites(CHECKED_IN.replace(/node-version: 22\.22\.2 # .*\n/, 'node-version: 22\n'), /not an exact declared version/);
  bites(
    CHECKED_IN.replace('          version: 10.12.1 # one toolchain', '          version: 10 # one toolchain'),
    /uses pnpm 10, but package\.json declares pnpm@10\.12\.1|gate installs with pnpm 10\.12\.1 and the release builds with pnpm 10/,
  );
});

test('the gate job runs nothing that writes to a registry', () => {
  const gate = jobBlock(CHECKED_IN, 'deploy-bars');
  assert.doesNotMatch(gate, /changeset publish|npm publish|gh release/);
  assert.match(gate, /permissions:\n\s+contents: read/, 'the gate job reads the repo and nothing else');
});
