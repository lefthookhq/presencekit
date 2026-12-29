#!/usr/bin/env node
/**
 * Quickstart proof — deploy bar #4, executable.
 *
 *   pnpm proof:quickstart           # prove README's quickstart runs verbatim
 *   pnpm proof:quickstart -- --keep # keep the scratch tree for inspection
 *
 * The kernel's README is the first thing a self-hoster runs. It claims a quickstart: four commands
 * at the top, an install line, and (below) a library snippet. Nothing in the repo made those claims
 * executable — a rename of a CLI flag or an export could leave the README lying and the suite green.
 *
 * What this proves, and the two substitutions it prints rather than hides:
 *
 *   1. The README is parsed, not copied: every `presencekit` invocation in the intro shell block and
 *      the `## Install and run` block is enumerated. Add a command to the README and it fails here
 *      until the proof learns how to run it. Remove one and the coverage check notices too.
 *   2. `pnpm add presencekit` is registry-shaped and the proof uses a local package, so the
 *      line runs as `pnpm add <packed tarball>` — the same install from the artifact a publish would
 *      carry. `npx presencekit` becomes the installed bin in the scratch project.
 *   3. The commands run in README order against a local HTTP fixture standing in for
 *      `https://directory.example.com/partners/you`, because the proof must not depend on the
 *      network or on a domain we do not own.
 *   4. Output is judged against the README's own sample table: the column set must be identical and
 *      the row cells must be `imported | allowed:healthy(100) | content:healthy(100) |
 *      performance:unknown`. The sample is part of the claim, so it is part of the check.
 *   5. The install block's `--store` and `--owner` are checked as **data**: the documented owner's
 *      `list --json` carries exactly one row and it is theirs, the other owner's carries none, and
 *      the sentence the other owner reads names whose view is empty without claiming the store is.
 *      This step used to grep that sentence for the words `no listings yet`, which is what an empty
 *      *store* says; when `list` learned to distinguish an empty *view* the grep went stale and
 *      the bar read `13 ok · 1 failed` on a green tree while `pnpm test` stayed green. Rows are the
 *      fact; the sentence is a rendering of it.
 *   6. The `## Library` TypeScript snippet is type-checked against the installed package's own
 *      `types`, so every name it imports is a name the tarball exports.
 *
 * The script never writes into the repo. Scratch lives under TMPDIR and is removed unless `--keep`.
 * Exit codes: 0 all checks pass, 1 a check failed, 2 usage/README-shape error.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const README = readFileSync(join(ROOT, 'README.md'), 'utf8');

/* ------------------------------------------------------------------ pure helpers (unit-tested) */

/** Every fenced block, with its info string. ```sh / ```ts / bare ``` all land here. */
export function fencedBlocks(markdown) {
  const blocks = [];
  const lines = markdown.split('\n');
  let current = null;
  for (const line of lines) {
    const fence = line.match(/^```(\w*)\s*$/);
    if (fence && current === null) {
      current = { lang: fence[1] ?? '', code: [] };
      continue;
    }
    if (current !== null && /^```\s*$/.test(line)) {
      blocks.push({ lang: current.lang, code: current.code.join('\n') });
      current = null;
      continue;
    }
    if (current !== null) current.code.push(line);
  }
  return blocks;
}

/** The text of one `## Heading` section, up to the next `## ` heading. */
export function section(markdown, heading) {
  const lines = markdown.split('\n');
  const start = lines.findIndex((line) => line.trim() === `## ${heading}`);
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^## /.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join('\n');
}

/** The intro (everything before the first `## ` heading) — the four-command quickstart lives here. */
export function intro(markdown) {
  const index = markdown.search(/^## /m);
  return index === -1 ? markdown : markdown.slice(0, index);
}

/**
 * The shell commands the quickstart claims, in README order. Comments and blank lines are not
 * commands; a line that is neither a `presencekit` invocation nor the install line is reported so
 * the proof can refuse it rather than silently skip it.
 */
export function shellCommands(codeBlock) {
  return codeBlock
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

export const INSTALL_LINE = 'pnpm add presencekit';

/** True when a command line invokes the CLI (with or without `npx`). */
export function isPresencekitCommand(line) {
  return /^(npx\s+)?presencekit(\s|$)/.test(line);
}

/**
 * Apply the two documented substitutions. Everything else — flags, order, the `--store` and
 * `--owner` values — is passed through untouched, which is the only reason this counts as verbatim.
 */
export function substitute(line, { bin, url }) {
  return line
    .replace(/^npx\s+presencekit/, bin)
    .replace(/https?:\/\/directory\.example\.com\/partners\/you/g, url)
    .replace(/<url>/g, url);
}

/** Parse the fixed-width table the CLI prints (header line, `---` line, one row per record).
 *  The table ends at the first blank line; anything after it (the CLI's footer) is not a row. */
export function parseTable(text) {
  const lines = text.split('\n').map((line) => line.trimEnd());
  const end = lines.indexOf('');
  const body = (end === -1 ? lines : lines.slice(0, end)).filter((line) => line.length > 0);
  if (body.length < 2 || !/^-+(\s+-+)+$/.test(body[1].replace(/\s{2,}/g, ' '))) {
    return { headers: [], rows: [] };
  }
  const split = (line) => line.split(/\s{2,}/).map((cell) => cell.trim());
  return { headers: split(body[0]), rows: body.slice(2).map(split) };
}

/** `allowed:healthy(100)` -> { axis: 'allowed', status: 'healthy', score: 100 }. */
export function axisCell(cell) {
  const match = /^(allowed|content|performance):([a-z]+)(?:\((\d+)\))?$/.exec(cell ?? '');
  if (!match) return null;
  return { axis: match[1], status: match[2], score: match[3] === undefined ? null : Number(match[3]) };
}

/**
 * Owner isolation, judged on the rows rather than on the sentence.
 *
 * This step used to grep the empty-list output for the words `no listings yet`. That sentence was
 * true of an empty *store* and became false of an empty *view*, when `list`
 * started naming whose view is empty — `no listings for owner someone-else — 1 listing(s) in this
 * store belong to another owner` — because another owner's rows are in the store and a reader told
 * "no listings yet" would go looking for a bug in `import`. The prose got more honest, the grep did
 * not, and deploy bar #4 went red on a green tree: `13 ok · 1 failed`, on `main`, with `pnpm test`
 * green the whole time (nothing in the suite ran this step).
 *
 * So the verdict reads the data: the documented owner's `list --json` carries exactly one row and
 * it is theirs; the other owner's carries none; and the human sentence makes the two claims that
 * matter — it names the owner it is empty for, and it does not claim the store is empty. A
 * re-worded sentence that keeps those claims passes; a sentence that drops them fails here.
 */
export function ownerIsolationVerdict({ owner, otherOwner, ownedJson, otherJson, otherText }) {
  const problems = [];
  const parse = (text, who) => {
    try {
      const value = JSON.parse(text);
      if (!Array.isArray(value)) problems.push(`${who} list --json is not an array`);
      return Array.isArray(value) ? value : null;
    } catch {
      problems.push(`${who} list --json did not parse`);
      return null;
    }
  };
  const owned = parse(ownedJson, 'the documented owner’s');
  const other = parse(otherJson, 'the other owner’s');
  if (owned) {
    if (owned.length !== 1) problems.push(`the documented owner has ${owned.length} row(s), expected 1`);
    const foreign = owned.filter((row) => (row?.listing?.ownerId ?? row?.ownerId) !== owner);
    if (foreign.length > 0) problems.push(`the documented owner’s list carries ${foreign.length} row(s) that are not theirs`);
  }
  if (other && other.length !== 0) problems.push(`the other owner sees ${other.length} row(s), expected 0`);
  if (/no listings yet/.test(otherText)) {
    problems.push('the empty list claims the store is empty ("no listings yet") while another owner’s rows are in it');
  }
  if (!otherText.includes(otherOwner)) {
    problems.push(`the empty list does not name whose view is empty (${otherOwner})`);
  }
  return {
    ok: problems.length === 0,
    detail:
      problems[0] ??
      `1 row for ${owner}; ${otherOwner} has none and is told whose view is empty`,
  };
}

/**
 * The README's own sample output: the first fenced block whose first line starts with `status` and
 * carries the three axis columns. It is the assertion, not an illustration, which is why it is read
 * from the file rather than hard-coded here.
 */
export function documentedSample(markdown) {
  for (const block of fencedBlocks(markdown)) {
    if (block.lang === 'sh' || block.lang === 'ts') continue;
    const table = parseTable(block.code);
    if (table.headers[0] === 'status' && table.rows.length > 0) return table;
  }
  return null;
}

/**
 * The commands this proof knows how to run. The README may only claim these, and every one of them
 * is executed below — that is what makes the coverage check a real invariant rather than a comment.
 */
export const COVERED_PREFIXES = [
  'presencekit import',
  'presencekit check',
  'presencekit diff',
  'presencekit list',
  INSTALL_LINE,
];

/**
 * All quickstart shell lines, split into the intro block and the install section, plus what could
 * not be classified. `uncovered` is the failure list: a `presencekit` command the proof does not run.
 */
export function quickstartCommands(markdown) {
  const introSection = intro(markdown);
  const installText = section(markdown, 'Install and run');
  const introLines = fencedBlocks(introSection)
    .filter((block) => block.lang === 'sh')
    .flatMap((block) => shellCommands(block.code));
  const installBlocks =
    installText === null
      ? []
      : fencedBlocks(installText)
          .filter((block) => block.lang === 'sh' && block.code.split('\n').some((line) => line.trim() === INSTALL_LINE));
  const installLines = installBlocks.flatMap((block) => shellCommands(block.code));
  const all = [...introLines, ...installLines];
  const unknown = all.filter((line) => !(line === INSTALL_LINE || isPresencekitCommand(line)));
  const uncovered = all
    .filter(isPresencekitCommand)
    .map((line) => line.replace(/^npx\s+/, ''))
    .filter((line) => !COVERED_PREFIXES.some((prefix) => line === prefix || line.startsWith(`${prefix} `)));
  return { intro: introLines, install: installLines, unknown, uncovered };
}

/* --------------------------------------------------------------------------------- proof body */

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  const argv = process.argv.slice(2).filter((arg) => arg !== '--');
  const keep = argv.includes('--keep');

  /* 1. README shape --------------------------------------------------------- */
  const commands = quickstartCommands(README);
  if (commands.intro.length === 0 || section(README, 'Install and run') === null) {
    console.error('quickstart: README lost its intro ```sh block or its ## Install and run section');
    process.exit(2);
  }
  const { intro: introLines, install: installLines, unknown, uncovered } = commands;
  record(
    'README quickstart blocks found',
    introLines.length === 4 && installLines.length === 2,
    `intro ${introLines.length} line(s), install ${installLines.length} line(s)`,
  );

  /* 2. Coverage: every claimed command has a step that runs it ----------------- */
  record(
    'every README command is covered by the proof',
    unknown.length === 0 && uncovered.length === 0,
    uncovered.length ? `uncovered: ${uncovered.join(' | ')}` : `${introLines.length + installLines.length} line(s) classified`,
  );
  if (unknown.length || uncovered.length) {
    console.error(
      'quickstart: the README claims a command this proof does not run — extend scripts/quickstart-proof.mjs',
    );
    process.exit(1);
  }

  /* 3. Build, pack, install into a scratch project ---------------------------- */
  const scratch = mkdtempSync(join(tmpdir(), 'presencekit-quickstart-'));
  const cleanup = () => {
    if (!keep) rmSync(scratch, { recursive: true, force: true });
    else console.log(`\nscratch kept at ${scratch}`);
  };
  try {
    await exec('pnpm', ['build'], { cwd: ROOT });
    record('package builds (tsc) before packing', true);

    const packDir = join(scratch, 'pack');
    mkdirSync(packDir, { recursive: true });
    const { stdout: packOut } = await exec('npm', ['pack', '--silent', '--pack-destination', packDir], { cwd: ROOT });
    const tarballName = packOut.trim().split('\n').pop();
    const tarball = join(packDir, tarballName);
    record('`npm pack` produced a tarball', existsSync(tarball), tarballName);

    const app = join(scratch, 'app');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'quickstart-app', private: true, type: 'module' }, null, 2));
    await exec('pnpm', ['add', tarball, '--silent'], { cwd: app });
    const bin = join(app, 'node_modules', '.bin', 'presencekit');
    record(
      `\`${INSTALL_LINE}\` as \`pnpm add <packed tarball>\` (local package rehearsal)`,
      existsSync(bin),
      'installed bin present',
    );

    /* 4. Fixture server ------------------------------------------------------- */
    const fixtureHtml = `<!doctype html>
<html lang="en">
<head>
  <title>Acme Sync — Partner Directory</title>
  <meta name="description" content="Acme Sync keeps your CRM, billing and support tools in step with one API. Certified integrations, SOC 2 compliant, trusted by thousands of revenue teams." />
  <meta property="og:site_name" content="Acme Sync" />
  <meta property="og:image" content="/assets/logo-512.png" />
</head>
<body>
  <h1>Acme Sync</h1>
  <p>Acme Sync is a certified integration platform that works with 40+ CRM and billing systems.</p>
  <a href="/partners/acme-sync/pricing">Pricing</a>
  <a href="https://acme.example/docs">Docs</a>
  <img src="/assets/logo-512.png" alt="Acme Sync logo" />
</body>
</html>`;
    const server = createServer((req, res) => {
      if (req.url === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('User-agent: *\nAllow: /\n');
        return;
      }
      if (req.url === '/partners/acme-sync') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(fixtureHtml);
        return;
      }
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>Not found</title><h1>Not found</h1>');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/partners/acme-sync`;
    record('local fixture serving the documented example listing', true, url);

    const run = async (line) => {
      const command = substitute(line, { bin, url });
      process.stdout.write(`\n$ ${command.replace(app, '<app>')}\n`);
      const { stdout, stderr } = await exec(command, { cwd: app, shell: true, env: { ...process.env, NO_COLOR: '1' } });
      if (stdout.trim()) process.stdout.write(`${stdout.trimEnd()}\n`);
      if (stderr.trim()) process.stderr.write(`${stderr.trimEnd()}\n`);
      return stdout;
    };

    /* 5. The intro block, in README order ------------------------------------ */
    let listOutput = '';
    let importOutput = '';
    for (const line of introLines) {
      const stdout = await run(line);
      if (/\bimport\b/.test(line)) importOutput = stdout;
      if (/\blist\b/.test(line)) listOutput = stdout;
    }
    record('every intro command exited 0, in README order', true, introLines.length ? `${introLines.length} command(s)` : '');

    /* 6. Output matches the README's own sample ------------------------------ */
    const sample = documentedSample(README);
    if (sample === null) {
      record('README carries a sample `import` table', false, 'no fenced block starting with `status`');
    } else {
      const live = parseTable(importOutput);
      const sameHeaders = JSON.stringify(live.headers) === JSON.stringify(sample.headers);
      const expected = sample.rows[0];
      const actual = live.rows[0] ?? [];
      // Compare every cell except the URL: the README pins the axis states, not a port number.
      const expectedCells = [expected[0], expected[2], expected[3], expected[4]];
      const actualCells = [actual[0], actual[2], actual[3], actual[4]];
      record(
        '`import` output matches the documented sample',
        sameHeaders && JSON.stringify(actualCells) === JSON.stringify(expectedCells),
        sameHeaders
          ? `${actualCells.join(' | ')}`
          : `headers differ: README ${sample.headers.join(',')} vs CLI ${live.headers.join(',')}`,
      );
      const cells = actual.slice(2, 5).map(axisCell);
      record(
        'sample row is `imported`, three axes, two healthy and performance unknown',
        actual[0] === 'imported' &&
          cells.every(Boolean) &&
          cells[0].status === 'healthy' && cells[0].score === 100 &&
          cells[1].status === 'healthy' && cells[1].score === 100 &&
          cells[2].axis === 'performance' && cells[2].status === 'unknown',
        actual.slice(0, 5).join(' | '),
      );
    }

    /* 7. list still describes the same row ----------------------------------- */
    const listed = parseTable(listOutput);
    record(
      '`list` names the three axes for the imported listing',
      listed.headers.includes('allowed') && listed.headers.includes('content') &&
        listed.headers.includes('performance') && listed.rows.length === 1 &&
        listed.rows[0].includes('allowed:healthy(100)'),
      listed.rows[0] ? listed.rows[0].join(' | ') : 'no rows',
    );

    /* 8. The install block: explicit store + owner are honoured -------------- */
    const installImport = installLines.find((line) => isPresencekitCommand(line) && /^import/.test(line.replace(/^(npx\s+)?presencekit\s+/, '')));
    if (!installImport) {
      record('install block carries an `import` line', false, installLines.join(' | '));
    } else {
      const second = join(scratch, 'second');
      mkdirSync(second, { recursive: true });
      const command = substitute(installImport, { bin, url });
      const { stdout } = await exec(command, { cwd: second, shell: true });
      record('`import --store fs:./.presencekit --owner you@example.com` exits 0', stdout.includes('1 ok'), 'store created under the working directory');
      record('the documented store path exists', existsSync(join(second, '.presencekit')), 'fs:./.presencekit');
      const { stdout: owned } = await exec(`${bin} list --store fs:./.presencekit --owner you@example.com --json`, { cwd: second, shell: true });
      const { stdout: otherRows } = await exec(`${bin} list --store fs:./.presencekit --owner someone-else --json`, { cwd: second, shell: true });
      const { stdout: other } = await exec(`${bin} list --store fs:./.presencekit --owner someone-else`, { cwd: second, shell: true });
      // Judged on the rows, not on the wording: the sentence this used to grep changed when
      // `list` started naming whose view is empty, and the bar went red on a green tree while
      // nothing in the suite ran this step.
      const isolation = ownerIsolationVerdict({
        owner: 'you@example.com',
        otherOwner: 'someone-else',
        ownedJson: owned,
        otherJson: otherRows,
        otherText: other,
      });
      record(
        'the documented owner sees the listing and another owner does not',
        isolation.ok,
        isolation.detail,
      );
    }

    /* 9. Library snippet type-checks against the installed types ------------- */
    const library = section(README, 'Library');
    const ts = library === null ? [] : fencedBlocks(library).filter((block) => block.lang === 'ts');
    if (ts.length === 0) {
      record('README carries a `## Library` TypeScript snippet', false, 'none found');
    } else {
      writeFileSync(join(app, 'snippet.ts'), `${ts[0].code}\n`);
      writeFileSync(
        join(app, 'tsconfig.json'),
        JSON.stringify(
          {
            compilerOptions: {
              strict: true,
              target: 'ES2022',
              module: 'NodeNext',
              moduleResolution: 'NodeNext',
              skipLibCheck: true,
              noEmit: true,
              allowImportingTsExtensions: false,
            },
            include: ['snippet.ts'],
          },
          null,
          2,
        ),
      );
      try {
        const { stderr } = await exec(join(ROOT, 'node_modules', '.bin', 'tsc'), ['-p', 'tsconfig.json'], { cwd: app });
        record('`## Library` snippet type-checks against the installed package', stderr.trim() === '', 'imports resolve from the tarball types');
      } catch (error) {
        record('`## Library` snippet type-checks against the installed package', false, String(error.stdout || error.message).slice(0, 400));
      }
    }

    await new Promise((resolve) => server.close(resolve));
  } finally {
    cleanup();
  }

  const failed = results.filter((result) => !result.ok).length;
  console.log(`\n${results.length - failed} ok · ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

if (process.argv[1] && process.argv[1].endsWith('quickstart-proof.mjs')) {
  await main();
}
