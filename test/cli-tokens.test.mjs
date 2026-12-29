/**
 * a token map is an authorisation decision, so it is read, never guessed.
 *
 * Earlier output from the CLI using the memory store:
 *  - `serve --token <good>:alice --token <spec-with-no-separator>` → **exit 0**, printed
 *    `owners: alice` — the second token was dropped and no one was told, so the operator ran one
 *    credential believing two were live;
 *  - `serve --token <same-token>=alice --token <same-token>=bob` → exit 0, `owners: bob` (last
 *    assignment wins silently);
 *  - `serve --token YWI=:alice` (base64 with `=` padding) → `owners: :alice`; the server accepted
 *    `Bearer YWI` and answered **401** to `Bearer YWI=`. The padding was eaten by the split;
 *  - `serve --token <good>=alice` then `Bearer constructor` / `Bearer __proto__` / `Bearer
 *    toString` → **200**: the lookup was `tokens[token]`, so every inherited member of
 *    `Object.prototype` was a valid credential (a write under one answered 500 with
 *    `function Object() { [native code] } could not be cloned`);
 *  - `PRESENCEKIT_TOKEN` without `PRESENCEKIT_OWNER` → "no tokens configured", which is about the
 *    wrong input.
 *
 * Every one is now one sentence naming the source and shape, exit 2, before a store opens or a
 * socket binds; the token itself is never echoed. The contrasts keep working: a valid spec serves,
 * its token authenticates, a padded token authenticates with its padding, and a repeated spec with
 * the same owner is a no-op.
 *
 * Token literals are built from parts so no credential-shaped string lives in the source.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, '..', 'dist', 'cli', 'main.js');
const { readTokenSpecs } = await import('../dist/cli/main.js');

const TOK = ['k', '3', 'y'].join('');
const TOK2 = ['k', '4', 'y'].join('');
const PADDED = Buffer.from('ab').toString('base64'); // 'YWI=' — '=' padding, no ':' inside

function cleanEnv(extra = {}) {
  return { ...process.env, PRESENCEKIT_TOKENS: '', PRESENCEKIT_TOKEN: '', PRESENCEKIT_OWNER: '', ...extra };
}

function runCli(args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: cleanEnv(options.env) });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), options.killAfterMs ?? 15_000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, out, err, lines: err.trim().split('\n').filter(Boolean) });
    });
  });
}

/**
 * Spawn `serve`, wait for its banner, hand back the running server.
 *
 * Readiness is the banner's **last** line, not the URL: with separate banner writes, a helper that
 * resolved at the URL line returned a snapshot without `owners:` in 9 of 40 starts, so a test that
 * asserts on `out` failed about one run in five. `out`/`err` are live getters for the same reason —
 * a snapshot is only as complete as the moment it was taken.
 */
async function startServe(args, env = {}) {
  const child = spawn(process.execPath, [CLI, 'serve', '--store', 'memory', ...args], { env: cleanEnv(env) });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (err += chunk));
  const deadline = Date.now() + 5_000;
  while (!/Ctrl-C to stop/.test(out) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const match = out.match(/on (http:\/\/\S+)/);
  return {
    child,
    get out() {
      return out;
    },
    get err() {
      return err;
    },
    url: match ? match[1] : null,
    stop: () =>
      new Promise((resolve) => {
        child.removeAllListeners('close');
        child.on('close', resolve);
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 2_000);
      }),
  };
}

function assertRefused(refusal, flag, sentence) {
  assert.equal(refusal.code, 2, `expected exit 2, got ${refusal.code} (stdout: ${refusal.out}; stderr: ${refusal.err})`);
  assert.equal(refusal.lines.length, 1, `expected one line, got ${refusal.lines.length}: ${refusal.err}`);
  assert.ok(!/^\s+at /.test(refusal.err), `stderr must not be a stack: ${refusal.err}`);
  assert.ok(!/on http/.test(refusal.out), `a refusal must not start a server: ${refusal.out}`);
  assert.match(refusal.lines[0], sentence);
  if (flag) assert.ok(refusal.lines[0].includes(flag), `the sentence must name ${flag}: ${refusal.lines[0]}`);
}

test('an unreadable token spec is one line, exit 2, before a store or a socket', async () => {
  const store = mkdtempSync(join(tmpdir(), 'pk-tokens-'));
  for (const [spec, sentence] of [
    [['no', 'separator'].join(''), /has no owner/],
    [`${TOK}=`, /has an empty owner/],
    ['=alice', /has an empty token/],
    [`${TOK} ${TOK2}=alice`, /whitespace in its token/],
  ]) {
    const refusal = await runCli(['serve', '--store', `fs:${store}`, '--token', spec, '--port', '0']);
    assertRefused(refusal, '--token 1 of 1', sentence);
    // The sentence is about the spec, never about the credential.
    assert.ok(!refusal.err.includes(TOK), `the refusal echoed the token: ${refusal.err}`);
    assert.deepEqual(readdirSync(store), [], `store was opened for ${JSON.stringify(spec)}`);
  }
});

test('a good token beside an unreadable one refuses the whole run', async () => {
  const bad = ['no', 'separator'].join('');
  const refusal = await runCli(['serve', '--store', 'memory', '--token', `${TOK}=alice`, '--token', bad, '--port', '0']);
  assertRefused(refusal, '--token 2 of 2', /has no owner/);
  assert.ok(!refusal.out.includes('owners:'), `a half-configured server started: ${refusal.out}`);
  assert.ok(!refusal.err.includes(bad), `the refusal echoed the spec: ${refusal.err}`);
});

test('one token cannot name two owners, and repeating one owner is a no-op', async () => {
  const clash = await runCli(['serve', '--store', 'memory', '--token', `${TOK}=alice`, '--token', `${TOK}=bob`, '--port', '0']);
  assertRefused(clash, '--token 2 of 2', /two different owners \(alice, bob\) — one token, one owner/);

  const repeated = await startServe(['--token', `${TOK}=alice`, '--token', `${TOK}=alice`, '--port', '0']);
  try {
    assert.ok(repeated.url, `a repeated spec with the same owner did not start: ${repeated.err}`);
    assert.match(repeated.out, /owners: alice$/m);
    const ok = await fetch(`${repeated.url}/api/listings`, { headers: { authorization: `Bearer ${TOK}` } });
    assert.equal(ok.status, 200);
  } finally {
    await repeated.stop();
  }
});

test('an environment list is read entry by entry, and a bad entry is named', async () => {
  const good = await startServe(['--port', '0'], { PRESENCEKIT_TOKENS: `${TOK}=alice,${TOK2}=bob` });
  try {
    assert.ok(good.url, good.err);
    assert.match(good.out, /owners: alice, bob$/m);
  } finally {
    await good.stop();
  }

  const bad = await runCli(['serve', '--store', 'memory', '--port', '0'], {
    env: { PRESENCEKIT_TOKENS: `${TOK}=alice,broken` },
  });
  assertRefused(bad, 'PRESENCEKIT_TOKENS entry 2 of 2', /has no owner/);
});

test('PRESENCEKIT_TOKEN without PRESENCEKIT_OWNER names the pair, not "no tokens configured"', async () => {
  const refusal = await runCli(['serve', '--store', 'memory', '--port', '0'], { env: { PRESENCEKIT_TOKEN: TOK } });
  assertRefused(refusal, null, /PRESENCEKIT_TOKEN is set without PRESENCEKIT_OWNER/);

  const both = await startServe(['--port', '0'], { PRESENCEKIT_TOKEN: TOK, PRESENCEKIT_OWNER: 'alice' });
  try {
    assert.ok(both.url, both.err);
    const ok = await fetch(`${both.url}/api/listings`, { headers: { authorization: `Bearer ${TOK}` } });
    assert.equal(ok.status, 200);
  } finally {
    await both.stop();
  }
});

test('a padded token keeps its padding: the spec is split at its last separator', async () => {
  const served = await startServe(['--token', `${PADDED}:alice`, '--port', '0']);
  try {
    assert.ok(served.url, served.err);
    assert.match(served.out, /owners: alice$/m, `the owner was not alice: ${served.out}`);
    const real = await fetch(`${served.url}/api/listings`, { headers: { authorization: `Bearer ${PADDED}` } });
    assert.equal(real.status, 200, 'the configured token did not authenticate');
    const truncated = await fetch(`${served.url}/api/listings`, {
      headers: { authorization: `Bearer ${PADDED.replace(/=$/, '')}` },
    });
    assert.equal(truncated.status, 401, 'a truncated token authenticated');
  } finally {
    await served.stop();
  }
});

test('the static-token provider is a map, not an object lookup (a host supplies a plain object)', async () => {
  const { tokenIdentityProvider } = await import('../dist/index.js');
  // A host's map from JSON is a plain object — the provider must not consult its prototype.
  const provider = tokenIdentityProvider({ [TOK]: 'alice' });
  for (const name of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', '']) {
    assert.equal(await provider.ownerFrom(name), null, `${JSON.stringify(name)} authenticated`);
  }
  assert.deepEqual(await provider.ownerFrom(TOK), { ownerId: 'alice', actorId: 'token:alice' });
  // A null-prototype map (what the CLI builds) works the same way.
  const bare = Object.create(null);
  bare[TOK] = 'alice';
  assert.deepEqual(await tokenIdentityProvider(bare).ownerFrom(TOK), { ownerId: 'alice', actorId: 'token:alice' });
});

test('an unconfigured inherited property name is not a credential', async () => {
  const served = await startServe(['--token', `${TOK}=alice`, '--port', '0']);
  try {
    assert.ok(served.url, served.err);
    for (const name of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
      const res = await fetch(`${served.url}/api/listings`, { headers: { authorization: `Bearer ${name}` } });
      assert.equal(res.status, 401, `${name} authenticated against a one-token server`);
    }
    const wrong = await fetch(`${served.url}/api/listings`, { headers: { authorization: `Bearer ${TOK2}` } });
    assert.equal(wrong.status, 401);
    const right = await fetch(`${served.url}/api/listings`, { headers: { authorization: `Bearer ${TOK}` } });
    assert.equal(right.status, 200);
  } finally {
    await served.stop();
  }
});

test('readTokenSpecs: one map with no prototype, split at the last separator, every problem named', () => {
  const { tokens, problems } = readTokenSpecs(
    { token: [`${PADDED}:alice`, `${TOK}=bob`] },
    {},
  );
  assert.deepEqual(problems, []);
  assert.equal(Object.getPrototypeOf(tokens), null, 'the token map inherits from Object.prototype');
  assert.equal(tokens[PADDED], 'alice');
  assert.equal(tokens[TOK], 'bob');

  const env = readTokenSpecs({}, { PRESENCEKIT_TOKEN: TOK, PRESENCEKIT_OWNER: 'carol' });
  assert.deepEqual(env.problems, []);
  assert.equal(env.tokens[TOK], 'carol');

  const bad = readTokenSpecs({ token: ['a', 'b=owner', 'c=o1', 'c=o2', 'd='] }, {});
  assert.equal(bad.problems.length, 3, JSON.stringify(bad.problems));
  for (const problem of bad.problems) {
    assert.ok(!problem.includes('d=') && !problem.includes('b=owner'), `a problem echoed a spec: ${problem}`);
  }
});
