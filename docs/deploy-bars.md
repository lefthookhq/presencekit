# `pnpm proof:deploy` — the four deploy bars, as one gate

The kernel's definition of "deploy ready" is four bars. Each has its own proof
and its own document. What was missing is the gate: four commands in a list is exactly the kind of
instruction that gets truncated by the third release. `pnpm proof:deploy` runs all four, in that order,
and exits 0 only when every one passes.

```
pnpm proof:deploy                # bars 1-4
pnpm proof:deploy -- --list      # the table, no proofs run (exit 2 if the table is unsound)
pnpm proof:deploy -- --only 3    # one bar, by number or id
pnpm proof:deploy -- --offline   # forwarded to the clean-install proof only
pnpm proof:deploy -- --no-build  # skip the build the gate runs before the bars
pnpm proof:deploy -- --verbose   # stream each proof's output instead of a failure tail
```

## The table

| Bar | Claim | Proof | What it does | Documented in |
|---|---|---|---|---|
| 1 | the suite is green from a clean install | `pnpm proof:clean` → `scripts/clean-install-proof.mjs` | `git archive` a commit into an empty tree, frozen install, whole suite, zero failures, every skip with a reason | `docs/clean-install.md` |
| 2 | the packed tarball installs into a scratch project and works through the CLI | `pnpm proof:install` → `scripts/install-proof.mjs` | pack, assert manifest/exports, install the tarball with no `PRESENCEKIT_LOCAL`, drive the installed CLI, negative control | `docs/install-proof.md` |
| 3 | no check is a fake pass — every `ok: null` names a typed reason and is excluded from the score | `pnpm proof:honest` → `scripts/honesty-proof.mjs` | 38 contexts, every score row audited for arithmetic/status/reasons, all 23 reasons in both families (`inapplicable`, `unmeasured`) exercised and documented | `docs/honesty.md` |
| 4 | the README quickstart runs verbatim against the installed tarball | `pnpm proof:quickstart` → `scripts/quickstart-proof.mjs` | parse the README, run its commands in order against a local fixture, assert the sample table cell for cell, type-check the library snippet | `docs/quickstart-proof.md` |

## What makes the gate more than a for-loop

A gate that runs whatever the table says is a gate that stops proving anything the first time a bar
is renamed. Three invariants run **before** any proof starts, and each failure exits 2:

1. **A bar names its command and its file.** `package.json`'s `proof:*` entry must exist and must run
   exactly `node <script>` where `<script>` is the file in the table. Rename the script, or repoint
   the npm script at another file, and the gate refuses. `test/deploy-bars.test.mjs` asserts this
   against the real `package.json`, not a fixture.
2. **Every proof is classified.** Any `proof:*` script in `package.json` that is neither a bar nor a
   declared support proof (`SUPPORT_PROOFS` in the script) fails the gate. Adding a fifth proof now
   requires a decision: is it a deploy bar, or does an existing bar depend on it? The same coverage
   invariant `proof:quickstart` applies to the README.
3. **A bar names its failure-modes document, and the file exists.** A bar whose doc has been deleted
   is a bar whose failure modes nobody can read.

It also prints the commit it is proving. `proof:clean` archives HEAD, so the gate refuses a dirty
**tracked** tree (`--allow-dirty` proves HEAD and says so in the header); untracked files are ignored
because `git archive` ignores them too. In a tree with no `.git` — the archive `proof:clean` unpacks,
a tarball, CI's checkout without history — there is no commit to name, and the gate says exactly that
(`proving the working tree (no git metadata)`) instead of throwing.

## The build the gate runs first

Bar 3 imports `dist/`, and a bar 1 check is *"the tree has no leftovers"*, so the gate cannot assume a
build is already there. Before the first bar it runs `npm run build` once and prints a row for it:

```
build — compiling once before the bars (bar 3 imports dist/)
      ok (0.7s)
```

Measured on a `git archive` with `pnpm install --frozen-lockfile --offline` and no
`dist/` — the tree CI starts from — `--only 3 --no-build` reports

```
bar 3  honest-checks — …
      FAILED (exit 2) — failure modes: docs/honesty.md
      | honesty proof: dist/index.js is not built (Cannot find module '…/dist/index.js') — run `pnpm build` first
```

A gate that reports a red bar on a correct tree is worse than no gate: the first CI run would have been
red for a reason that had nothing to do with the commit. So the build is part of the gate; a failing
build exits 1 (`not deploy ready: \`pnpm build\` failed, so no bar was run`) instead of pretending a bar
was evaluated. `--no-build` exists to reproduce that failure on purpose.

## Where it runs

`.github/workflows/release.yml` has a `deploy-bars` job that installs, builds inside the gate, and runs
`pnpm proof:deploy`; the `release` job (changesets) declares `needs: deploy-bars`, so a version cannot
reach npm from a tree that fails any bar. That tree is kernel-only, so bar 2's capability mount (which
needs the capability repo checked out beside the kernel) is a *declared skip*: printed with its reason,
counted, not a failure — `docs/install-proof.md` has the rule, and `--strict` on a two-repo checkout
still requires it. Without that rule the job would be permanently red on a correct tree, which is the
one thing a gate must never be.

Four properties make that wiring safe to retry:

- **publishing is a hand-pulled trigger, twice over.** The workflow runs on `push` to `main` and on
  `workflow_dispatch`, but the `release` job — which owns both the `version` step and the `publish`
  step — requires **all** of `github.event_name == 'workflow_dispatch'`, `inputs.publish == true`,
  `github.ref == 'refs/heads/main'` and `github.repository == 'lefthookhq/presencekit'`. A push to
  `main` runs the bars and stops; a dispatch from any branch or fork runs the bars and stops; and the
  `publish` input is `type: boolean` with `default: false`, so the dispatch a maintainer opens without
  touching the form publishes nothing. `pnpm changeset` on `main` therefore only *queues* a version.
- **read-only by default.** The workflow-level `permissions:` block is `contents: read`; `contents:
  write`, `pull-requests: write` and `id-token: write` exist only on the guarded `release` job, and
  the gate job cannot hold them.
- **one exact toolchain, plus one pinned npm.** Both jobs use `node-version: 22.22.2` — the engine
  floor package.json declares, not "latest 22" — and `pnpm 10.12.1`, the version `package.json`'s
  `packageManager` names and the one the frozen lockfile was written by and installs unchanged under.
  The **release job only** also pins `npm@11.21.3`: pnpm 10.12.1 has no OIDC of its own, its publish
  path shells out to the npm binary on PATH (or pnpm's `npm-path` setting), and Node 22.22.2 ships npm
  10.9.7 — below npm's trusted-publishing floor of npm ≥ 11.5.1 on Node ≥ 22.14.0. The read-only gate
  never gets a second npm.
- **the pin is measured, not assumed.** After pinning, the release job runs `pnpm release:preflight`
  (`scripts/release-preflight.mjs`), which reads the binary that path would actually run — pnpm's
  `npm-path` setting if one is set, else the first `npm` on PATH — executes `<binary> --version`, and
  exits 1 unless it meets the npm and node floors. It mints no token, contacts no registry, and prints
  the one thing it cannot prove: whether the live OIDC exchange completes.

`test/release-workflow.test.mjs` holds that wiring: the gate job exists, runs `pnpm proof:deploy`, is
not conditional, may not `continue-on-error`, installs no npm and checks out with full history
(`proof:clean` archives HEAD with git); the `push` trigger still fires the read-only bars on `main`; the
`publish` input is boolean and defaults to false; the publish job `needs` the gate, is restricted to a
dispatch with the opt-in, to main, and to this repository, holds the only write grants, pins npm 11
above the floor and runs the preflight after the pin; the workflow default stays read-only; and both
jobs name the exact node and pnpm versions package.json declares. Those assertions run against the real
file and each one is mutation-checked. `test/release-preflight.test.mjs` mutation-tests the floors, the
`npm-path` override and the fail-closed exit code.

Read-only checks cannot verify a live registry exchange.

## What it deliberately does not cover

| Not covered | Why | Where it lives instead |
|---|---|---|
| `npm publish` | The maintainer's gate: publishing waits until the kernel is hardened by real usage. Bar 2 proves install from the artifact a publish would carry. | `docs/release-checklist.md` |
| Deploy target, domain, DNS | The maintainer's gate: spend and DNS. | The hosting company’s deployment configuration |
| A real browser render | Needs Chrome and the network, and it is not in this tree: a render sits behind the `Fetcher` port, which a host implements (`presencekit/ports`). | the host's own `Fetcher` implementation |
| The capability's conformance suite | Separate repo and separate review; the kernel gate proves the kernel. | The receiving application’s capability tests |

## Cost

Bars 1 and 2 pack and install (bar 2 also installs into a scratch project), so a full run is tens of
seconds and a couple of scratch directories under `TMPDIR`, all removed on success. `--only` exists
because during development you usually know which bar you broke.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | every bar (or the `--only` bar) passed |
| 1 | a bar failed — its own output tail, or its streamed output with `--verbose`, is printed |
| 2 | usage/shape error: unknown argument, missing or repointed script, missing doc, uncovered proof, dirty tracked tree |
