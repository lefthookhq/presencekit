import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The CLI decides it is the process entry point by comparing `process.argv[1]` with
// `import.meta.url`. Those are the same file but not the same string as soon as a path goes through a
// symlink (macOS `/var` → `/private/var`, so every `mktemp -d`; a `node_modules/.bin` shim) or holds
// a character a URL percent-encodes (a space). A verbatim comparison made the CLI exit 0 in silence —
// doing nothing and saying nothing — so these tests drive it through exactly those paths.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'dist', 'cli', 'main.js');

function cli(file, args = ['--help'], cwd = ROOT) {
  const result = spawnSync(process.execPath, [file, ...args], { cwd, encoding: 'utf8' });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

async function scratch(prefix) {
  return mkdtemp(join(tmpdir(), `presencekit-entry-${prefix}-`));
}

const realHelp = cli(CLI);

test('the CLI answers when run by its own path (the control)', () => {
  assert.equal(realHelp.code, 0, realHelp.stderr);
  assert.match(realHelp.stdout, /^presencekit — URL-first presence\/listings kernel/);
  assert.match(realHelp.stdout, /presencekit import <url…>/);
});

test('a symlinked directory does not silence the CLI', async () => {
  const dir = await scratch('symdir');
  // `tmpdir()` itself is under /var on macOS; a link beside it makes the argv path differ from the
  // path Node resolves, which is the whole failure mode.
  const link = join(dir, 'cli-link');
  await symlink(join(ROOT, 'dist', 'cli'), link);
  const run = cli(join(link, 'main.js'));
  await rm(dir, { recursive: true, force: true });

  assert.notEqual(run.stdout, '', `exited ${run.code} with no output: ${run.stderr}`);
  assert.equal(run.code, realHelp.code);
  assert.equal(run.stdout, realHelp.stdout);
});

test('a symlinked file does not silence the CLI', async () => {
  const dir = await scratch('symfile');
  const link = join(dir, 'presencekit');
  await symlink(CLI, link);
  const run = cli(link);
  await rm(dir, { recursive: true, force: true });

  assert.notEqual(run.stdout, '', `exited ${run.code} with no output: ${run.stderr}`);
  assert.equal(run.code, realHelp.code);
  assert.equal(run.stdout, realHelp.stdout);
});

test('a path with a space answers, though a URL escapes it to %20', async () => {
  const dir = await scratch('space');
  const spaced = join(dir, 'a dir with space');
  await mkdir(spaced);
  await cp(join(ROOT, 'dist'), join(spaced, 'dist'), { recursive: true });
  const run = cli(join(spaced, 'dist', 'cli', 'main.js'));
  await rm(dir, { recursive: true, force: true });

  // No symlink here at all: `file://` + a raw space is simply not the URL Node records.
  assert.notEqual(run.stdout, '', `exited ${run.code} with no output: ${run.stderr}`);
  assert.equal(run.code, realHelp.code);
  assert.equal(run.stdout, realHelp.stdout);
});

test('the CLI also works from an unrelated cwd, where argv[1] is absolute but relative imports are not', async () => {
  const dir = await scratch('cwd');
  const link = join(dir, 'link');
  await symlink(join(ROOT, 'dist', 'cli'), link);
  // A relative argv[1] resolved from the scratch cwd: realpath must resolve against cwd, as Node did.
  const run = spawnSync(process.execPath, ['link/main.js', '--help'], { cwd: dir, encoding: 'utf8' });
  await rm(dir, { recursive: true, force: true });

  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, realHelp.stdout);
});

test('importing the module still runs nothing — the guard has to stay a guard', async () => {
  // A host may import the CLI module for `isEntryPoint`; that must never print help or parse args.
  // The wait matters: `main()` is async, so a guard that let it run would still print only after the
  // promise settled — a bare import can look innocent while the process is already doing work.
  const url = pathToFileURL(CLI).href;
  const script =
    `await import(${JSON.stringify(url)}); ` +
    `await new Promise((resolve) => setTimeout(resolve, 150)); ` +
    `if (process.exitCode) throw new Error('import set exitCode ' + process.exitCode);`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
  });

  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '', 'importing the CLI printed a command\'s output');
});

test('isEntryPoint: real paths that agree are the entry point, and only those', async () => {
  const { isEntryPoint } = await import(pathToFileURL(CLI).href);
  const dir = await scratch('unit');
  const link = join(dir, 'main.js');
  await symlink(CLI, link);
  const self = pathToFileURL(realpathSync(CLI)).href;

  assert.equal(isEntryPoint(CLI, self), true);
  assert.equal(isEntryPoint(link, self), true, 'a symlink to this module is this module');
  assert.equal(
    isEntryPoint(join(ROOT, 'dist', 'cli', '..', 'cli', 'main.js'), self),
    true,
    'a path with `..` is the same file, and realpath normalises it',
  );
  assert.equal(isEntryPoint(join(dir, 'other.js'), self), false);
  assert.equal(isEntryPoint(undefined, self), false, 'no argv[1] (node -e, a REPL) is never the entry point');
  assert.equal(isEntryPoint(CLI, 'not a url'), false);
  assert.equal(isEntryPoint(CLI, `data:text/javascript,`), false);

  await rm(dir, { recursive: true, force: true });
});
