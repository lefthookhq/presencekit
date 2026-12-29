#!/usr/bin/env node
/**
 * `pnpm release:preflight` — the one question the release job asks before it may publish:
 * does the npm binary `pnpm publish` will actually shell out to meet npm's trusted-publishing floor?
 *
 * Why it exists. pnpm 10.12.1 — the `packageManager` this repo declares and the lockfile was written
 * by — has no OIDC implementation of its own. Its publish path packs a tarball and then runs
 * `runNpm(opts.npmPath, ['publish', …])`, where `npmPath` is pnpm's `npm-path` setting and otherwise
 * falls back to the bare name `npm` — that is, the binary on PATH. npm's trusted publishing requires
 * npm CLI ≥ 11.5.1 on Node ≥ 22.14.0, and Node 22.22.2 (the engines floor) ships npm 10.9.7, which
 * cannot mint the token. So the release workflow pins npm 11 **inside the release job only**, and this
 * script reads the same binary that path would run, executes it, and fails closed.
 *
 * Caveats it cannot settle (documented in docs/release-checklist.md):
 *  - whether npm's live OIDC exchange completes with a pnpm-packed tarball is unverified — that needs
 *    an authorized publication to the registry;
 *  - npm runs under whatever `node` is first on PATH (setup-node's 22.22.2 in the release job), not
 *    under the node bundled with it, so the node floor is checked against the running process;
 *  - a `npm-path` setting in any rc file overrides PATH, which is why the effective path is read from
 *    pnpm's own config rather than assumed.
 *
 * It never talks to a registry, never mints a token and never publishes.
 */
import { execFileSync } from 'node:child_process';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** npm's trusted-publishing floor (`Trusted publishing for npm packages`, docs.npmjs.com). */
export const NPM_FLOOR = '11.5.1';
/** The node floor the same document states. */
export const NODE_FLOOR = '22.14.0';

/** `1.2.3` / `1.2.3-rc.1` → `{ major, minor, patch, prerelease }`; anything else → null. */
export function parseVersion(text) {
  const match = String(text ?? '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (match === null) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] ?? null };
}

/**
 * Is `version` at least `floor`? Numeric comparison, not string comparison (`11.10.0` beats `11.5.1`);
 * a prerelease of the floor is below it (`11.5.1-rc.1` is not `11.5.1`). An unreadable version is
 * `null` — never a pass — because a floor nobody can parse is a floor nobody can claim.
 */
export function versionAtLeast(version, floor) {
  const a = parseVersion(version);
  const b = parseVersion(floor);
  if (a === null || b === null) return null;
  for (const part of ['major', 'minor', 'patch']) {
    if (a[part] !== b[part]) return a[part] > b[part];
  }
  if (a.prerelease === b.prerelease) return true;
  if (a.prerelease === null) return true; // 1.2.3 > 1.2.3-rc.1
  if (b.prerelease === null) return false; // 1.2.3-rc.1 < 1.2.3
  return a.prerelease >= b.prerelease; // lexical is imperfect for numeric identifiers; the floor has none
}

/** The command pnpm's publish path would run: its `npm-path` setting, else `npm` on PATH. */
export function effectiveNpmCommand(configuredNpmPath) {
  const configured = String(configuredNpmPath ?? '').trim();
  if (configured === '' || configured === 'undefined' || configured === 'null') return 'npm';
  return configured;
}

/** Resolve an executable against a PATH string, the way a shell would (first hit wins). */
export function whichExecutable(name, { pathEnv = process.env.PATH ?? '', platform = process.platform, access = accessSync } = {}) {
  if (name.includes('/') || (platform === 'win32' && name.includes('\\'))) {
    try {
      access(name, fsConstants.X_OK);
      return name;
    } catch {
      return null;
    }
  }
  const suffixes = platform === 'win32' ? ['', '.cmd', '.exe'] : [''];
  for (const dir of pathEnv.split(delimiter)) {
    if (dir === '') continue;
    for (const suffix of suffixes) {
      const candidate = join(dir, name + suffix);
      try {
        if (!statSync(candidate).isFile()) continue;
        if (platform !== 'win32') access(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        // not this one
      }
    }
  }
  return null;
}

/**
 * The problems, as sentences a maintainer can act on. Empty means "the publishing path can mint a
 * token on this machine"; anything else means the release job must not run.
 */
export function preflightProblems({ nodeVersion, npmVersion, npmCommand, configuredNpmPath, npmFloor = NPM_FLOOR, nodeFloor = NODE_FLOOR } = {}) {
  const problems = [];
  const override = effectiveNpmCommand(configuredNpmPath) !== 'npm';
  const where = override ? `the \`npm-path\` setting (${npmCommand})` : `\`npm\` on PATH (${npmCommand})`;

  if (npmVersion === null || npmVersion === undefined) {
    problems.push(`cannot read a version from ${where} — a publishing path whose npm cannot answer \`--version\` cannot be trusted to mint a token`);
  } else if (versionAtLeast(npmVersion, npmFloor) !== true) {
    problems.push(
      `npm ${npmVersion} at ${where} is below npm's ${npmFloor} trusted-publishing floor — pnpm 10.12.1 has no OIDC of its own, it shells out to this binary, and only npm ≥ ${npmFloor} can mint the token (Node 22.22.2 ships npm 10.9.7; pin npm 11 in the release job)`,
    );
  }

  if (nodeVersion === null || nodeVersion === undefined || versionAtLeast(nodeVersion, nodeFloor) !== true) {
    problems.push(`node ${nodeVersion ?? '(unreadable)'} is below the ${nodeFloor} floor npm's trusted publishing states — the npm process runs under the node on PATH`);
  }

  return problems;
}

/* --------------------------------------------------------------------------------------------- CLI */

function readConfiguredNpmPath() {
  try {
    return execFileSync('pnpm', ['config', 'get', 'npm-path'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return ''; // pnpm cannot answer — the fallback is npm on PATH, and the version check still bites
  }
}

function main(argv) {
  const json = argv.includes('--json');
  const configured = readConfiguredNpmPath();
  const command = effectiveNpmCommand(configured);
  const resolved = whichExecutable(command);
  const npmCommand = resolved ?? command;

  let npmVersion = null;
  if (resolved !== null) {
    try {
      npmVersion = execFileSync(resolved, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      npmVersion = null;
    }
  }

  const nodeVersion = process.versions.node;
  const problems = preflightProblems({ nodeVersion, npmVersion, npmCommand, configuredNpmPath: configured });

  const report = {
    ok: problems.length === 0,
    nodeVersion,
    nodeFloor: NODE_FLOOR,
    npmFloor: NPM_FLOOR,
    npmPathSetting: configured === '' ? '(unread or unset)' : configured,
    npmCommand,
    npmVersion,
    problems,
  };

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const row = (label, value) => process.stdout.write(`  ${label.padEnd(18)} ${value}\n`);
    process.stdout.write('release preflight — can the publishing path mint a trusted-publishing token?\n');
    row('node', `${nodeVersion}  (floor ${NODE_FLOOR})`);
    row('npm-path', `${report.npmPathSetting}  (pnpm’s own setting; unset means npm on PATH)`);
    row('npm binary', npmCommand);
    row('npm version', `${npmVersion ?? '(unreadable)'}  (floor ${NPM_FLOOR})`);
    if (problems.length === 0) {
      process.stdout.write('  ok  the npm this `pnpm changeset publish` would run can mint a token\n');
    } else {
      for (const problem of problems) process.stdout.write(`  FAIL  ${problem}\n`);
    }
    process.stdout.write(
      'note  the live OIDC exchange is not exercised here — no token is minted and nothing is published;\n' +
        '      that exchange is unverified and belongs to the publish gate (docs/release-checklist.md)\n',
    );
  }

  return problems.length === 0 ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = main(process.argv.slice(2));
}
