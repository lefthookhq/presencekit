/**
 * the `serve` banner is one record, so a reader that has the URL has the owners too.
 *
 * Measured before the change, on the built CLI (`dist/cli/main.js`), forty spawns of
 * `serve --token k3y=alice --port 0` where the probe stopped reading at the moment its buffer
 * matched `on http://…`: **9 of 40** starts saw a banner with no `owners:` line at all
 * (`"presencekit 0.0.0 on http://127.0.0.1:53644\n"`), because the banner was four separate
 * `console.log` writes and a pipe delivers what has been written, not what will be.
 *
 * That is not only a test problem. A supervisor — systemd's readiness grep, a `until curl` loop
 * that logs the owners it is about to authorise, a test helper — reads stdout line by line, and
 * nothing in the CLI's output said that the URL line was not the whole story. It is now: the
 * banner is built by `serveBanner()` and emitted in a single `process.stdout.write`, which a pipe
 * delivers whole (it is far under PIPE_BUF), so the URL line implies every line after it.
 *
 * The tests below pin it three ways: the string's exact shape, the built artifact's one call site
 * (a source pin — the shape of the write is what the guarantee rests on), and a real child process
 * that stops at its *first* data event and must already hold the complete banner.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const DIST = join(here, '..', 'dist', 'cli', 'main.js');
const CLI = DIST;
const TOK = ['k', '3', 'y'].join('');

const { serveBanner } = await import('../dist/cli/main.js');

test('the banner is one string: four lines, one trailing newline, whatever the owners', () => {
  assert.equal(
    serveBanner({ version: '0.0.0', url: 'http://127.0.0.1:8484', owners: ['alice'] }),
    'presencekit 0.0.0 on http://127.0.0.1:8484\n' +
      '  openapi: http://127.0.0.1:8484/openapi.json\n' +
      '  owners: alice\n' +
      '  Ctrl-C to stop\n',
  );
  // Several owners are one line, in the order they were configured.
  assert.match(serveBanner({ version: '1.2.3', url: 'http://h:1', owners: ['bob', 'alice'] }), /^ {2}owners: bob, alice$/m);
  // Exactly one trailing newline — a second one would be a blank line on every start.
  const banner = serveBanner({ version: '0.0.0', url: 'http://h:1', owners: ['a'] });
  assert.ok(banner.endsWith('\n') && !banner.endsWith('\n\n'), 'the banner must end in exactly one newline');
  assert.equal(banner.split('\n').length, 5, 'four lines plus the empty tail');
});

test('the built CLI emits the banner in one write, not four console.log lines', () => {
  const source = readFileSync(DIST, 'utf8');
  assert.match(source, /process\.stdout\.write\(serveBanner\(/, 'the banner must go through one write');
  // The four-line form it replaced: any `console.log` of a banner line would reintroduce the race.
  assert.doesNotMatch(source, /console\.log\(`presencekit \$\{/, 'a banner line is back on console.log');
  assert.doesNotMatch(source, /console\.log\('  Ctrl-C to stop'\)/, 'the banner tail is back on console.log');
});

/** Spawn `serve` and resolve at the FIRST stdout chunk, whatever it contains. */
function firstChunk(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'serve', '--store', 'memory', ...args], {
      env: { ...process.env, PRESENCEKIT_TOKENS: '', PRESENCEKIT_TOKEN: '', PRESENCEKIT_OWNER: '' },
    });
    let out = '';
    const timer = setTimeout(() => finish('timeout'), 6_000);
    let done = false;
    function finish(state) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill('SIGTERM');
      resolve({ state, out });
    }
    child.stdout.on('data', (chunk) => {
      out += chunk;
      finish('data');
    });
    child.on('close', () => finish('close'));
  });
}

test('a reader that stops at the first chunk already holds the whole banner', async () => {
  const first = await firstChunk(['--token', `${TOK}=alice`, '--port', '0']);
  assert.equal(first.state, 'data', `nothing was printed: ${JSON.stringify(first.out)}`);
  for (const line of [/^presencekit \S+ on http:\/\/\S+$/m, /^ {2}openapi: http:\/\/\S+\/openapi\.json$/m, /^ {2}owners: alice$/m, /^ {2}Ctrl-C to stop$/m]) {
    assert.match(first.out, line, `the first chunk was incomplete: ${JSON.stringify(first.out)}`);
  }
  assert.ok(first.out.endsWith('\n'), 'the banner did not finish with a newline');

  // Repeated, because the defect this replaces was a race: one clean start proves nothing.
  for (let i = 0; i < 8; i++) {
    const again = await firstChunk(['--token', `${TOK}=alice`, '--port', '0']);
    assert.equal(again.state, 'data');
    assert.match(again.out, /^ {2}owners: alice$/m, `start ${i + 2} arrived truncated: ${JSON.stringify(again.out)}`);
  }
});

test('nothing is written after the banner until Ctrl-C', async () => {
  const child = spawn(process.execPath, [CLI, 'serve', '--store', 'memory', '--token', `${TOK}=alice`, '--port', '0'], {
    env: { ...process.env, PRESENCEKIT_TOKENS: '', PRESENCEKIT_TOKEN: '', PRESENCEKIT_OWNER: '' },
  });
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  await new Promise((resolve) => {
    const poll = setInterval(() => {
      if (/Ctrl-C to stop/.test(out)) {
        clearInterval(poll);
        resolve();
      }
    }, 10);
    setTimeout(() => {
      clearInterval(poll);
      resolve();
    }, 5_000);
  });
  const atBanner = out;
  await new Promise((resolve) => setTimeout(resolve, 150));
  child.kill('SIGTERM');
  assert.equal(out, atBanner, `the banner was followed by more output: ${JSON.stringify(out.slice(atBanner.length))}`);
  assert.equal(atBanner.match(/presencekit \S+ on /g).length, 1, 'the banner was printed more than once');
});
