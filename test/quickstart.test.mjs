import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  COVERED_PREFIXES,
  axisCell,
  documentedSample,
  fencedBlocks,
  intro,
  isPresencekitCommand,
  parseTable,
  quickstartCommands,
  section,
  shellCommands,
  substitute,
} from '../scripts/quickstart-proof.mjs';

const README = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

/* ------------------------------------------------------------------ parsing the README */

test('fencedBlocks finds every fenced block with its language', () => {
  const markdown = ['# t', '```sh', 'a', '```', '', '```ts', 'b', '```', '', '```', 'c', '```'].join('\n');
  assert.deepEqual(fencedBlocks(markdown), [
    { lang: 'sh', code: 'a' },
    { lang: 'ts', code: 'b' },
    { lang: '', code: 'c' },
  ]);
});

test('a fence inside a block does not open a second block', () => {
  const blocks = fencedBlocks('```sh\n```not-a-fence\n```\n');
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].code, '```not-a-fence');
});

test('section stops at the next `## ` heading and intro stops at the first', () => {
  const markdown = 'intro\n```sh\nx\n```\n## One\na\n## Two\nb\n';
  assert.equal(section(markdown, 'One'), 'a');
  assert.equal(section(markdown, 'Missing'), null);
  assert.match(intro(markdown), /^intro/);
  assert.doesNotMatch(intro(markdown), /## One/);
});

test('shellCommands drops comments and blanks but keeps the command verbatim', () => {
  const code = 'npx presencekit import <url> --store fs:./.presencekit --owner you@example.com\n# a note\n\n';
  assert.deepEqual(shellCommands(code), ['npx presencekit import <url> --store fs:./.presencekit --owner you@example.com']);
});

test('isPresencekitCommand accepts npx and bare forms, rejects the install line', () => {
  assert.equal(isPresencekitCommand('npx presencekit list'), true);
  assert.equal(isPresencekitCommand('presencekit check --all'), true);
  assert.equal(isPresencekitCommand('pnpm add presencekit'), false);
  assert.equal(isPresencekitCommand('presencekitten list'), false);
});

/* ------------------------------------------------------------------ substitutions */

test('substitute replaces npx with the installed bin and both URL spellings', () => {
  const line = 'npx presencekit import https://directory.example.com/partners/you --owner you@example.com';
  assert.equal(
    substitute(line, { bin: '/app/node_modules/.bin/presencekit', url: 'http://127.0.0.1:9999/partners/acme-sync' }),
    '/app/node_modules/.bin/presencekit import http://127.0.0.1:9999/partners/acme-sync --owner you@example.com',
  );
  assert.equal(
    substitute('presencekit import <url> --store fs:./.presencekit', { bin: 'bin', url: 'http://x/y' }),
    'presencekit import http://x/y --store fs:./.presencekit',
  );
});

test('substitute leaves flags, order and quoting alone (that is what "verbatim" means)', () => {
  const line = 'presencekit check <id|url>… --all --mode third-party';
  const out = substitute(line, { bin: 'bin', url: 'http://x/y' });
  assert.ok(out.endsWith(' --all --mode third-party'));
  assert.equal(out.split(/\s+/).length, line.split(/\s+/).length);
});

/* ------------------------------------------------------------------ output shape */

// Verbatim capture from the CLI (`presencekit import` then `presencekit list`) against the fixture.
const IMPORT_OUTPUT = `status    url                                          allowed               content               performance          note
--------  -------------------------------------------  --------------------  --------------------  -------------------  ----
imported  http://127.0.0.1:54334/partners/acme-sync  allowed:healthy(100)  content:healthy(100)  performance:unknown

1 ok, 0 error(s), store fs:.presencekit`;

test('parseTable reads the CLI table and ignores the footer', () => {
  const table = parseTable(IMPORT_OUTPUT);
  assert.deepEqual(table.headers, ['status', 'url', 'allowed', 'content', 'performance', 'note']);
  assert.equal(table.rows.length, 1);
  assert.equal(table.rows[0][0], 'imported');
  assert.equal(table.rows[0][2], 'allowed:healthy(100)');
});

test('parseTable refuses a text that is not a table', () => {
  assert.deepEqual(parseTable('1 ok, 0 error(s), store fs:.presencekit'), { headers: [], rows: [] });
});

test('axisCell parses scored, unscored and blocked cells', () => {
  assert.deepEqual(axisCell('allowed:healthy(100)'), { axis: 'allowed', status: 'healthy', score: 100 });
  assert.deepEqual(axisCell('performance:unknown'), { axis: 'performance', status: 'unknown', score: null });
  assert.deepEqual(axisCell('content:blocked'), { axis: 'content', status: 'blocked', score: null });
  assert.equal(axisCell('drift:none'), null);
});

/* ------------------------------------------------------------------ the README's own claim */

test('the README sample is the `import` table with the three axes', () => {
  const sample = documentedSample(README);
  assert.ok(sample, 'README must carry a sample import table');
  assert.deepEqual(sample.headers, ['status', 'url', 'allowed', 'content', 'performance', 'note']);
  assert.equal(sample.rows.length, 1);
  assert.equal(sample.rows[0][0], 'imported');
  assert.deepEqual(sample.rows[0].slice(2, 5), ['allowed:healthy(100)', 'content:healthy(100)', 'performance:unknown']);
});

test('the README quickstart commands are exactly the ones this proof runs', () => {
  const { intro: introLines, install: installLines, unknown, uncovered } = quickstartCommands(README);
  assert.equal(unknown.length, 0, `unclassified shell line(s): ${unknown.join(' | ')}`);
  assert.equal(uncovered.length, 0, `uncovered command(s): ${uncovered.join(' | ')}`);
  assert.equal(introLines.length, 4);
  assert.equal(installLines.length, 2);
  assert.deepEqual(
    introLines.map((line) => line.replace(/^npx\s+/, '').split(' ')[0] + ' ' + line.replace(/^npx\s+/, '').split(' ')[1]),
    ['presencekit import', 'presencekit check', 'presencekit diff', 'presencekit list'],
  );
});

test('a command added to the README fails the coverage check instead of being skipped', () => {
  const edited = README.replace(
    'npx presencekit list',
    'npx presencekit list\nnpx presencekit serve --port 8484',
  );
  const { uncovered } = quickstartCommands(edited);
  assert.deepEqual(uncovered, ['presencekit serve --port 8484']);
});

test('every covered prefix is a command the proof actually executes', () => {
  // The proof's execution loop is driven by the README's own lines; the prefixes exist so a README
  // edit cannot add a command nobody runs. Each prefix must be claimed by the README today.
  const claimed = new Set([
    ...quickstartCommands(README).intro,
    ...quickstartCommands(README).install,
  ]);
  for (const prefix of COVERED_PREFIXES) {
    assert.ok(
      [...claimed].some((line) => line.replace(/^npx\s+/, '') === prefix || line.replace(/^npx\s+/, '').startsWith(`${prefix} `)),
      `${prefix} is in COVERED_PREFIXES but no README line claims it`,
    );
  }
});
