# The clean-install proof

Deploy bar #1 is "the suite is green from a clean install (`pnpm install && pnpm test`)". A
developer checkout cannot show that: it already has `node_modules`, a built `dist/`, and whatever
`.data/` from earlier runs. A test that quietly reads any of those passes here and fails on
a fresh clone — which is exactly where a release gets cut.

`pnpm proof:clean` makes the bar executable.

```sh
pnpm proof:clean                                  # HEAD, offline disabled
pnpm proof:clean -- --ref main --offline          # a specific commit/tag/branch, store must satisfy it
pnpm proof:clean -- --keep --verbose              # leave the scratch dir, echo install + suite output
```

## What it does, and why each step exists

| Step | Check | What a failure means |
|---|---|---|
| 1 | `git archive <ref>` unpacks into an empty scratch dir under `TMPDIR` | the ref does not resolve, or the tree cannot be extracted |
| 2 | the tree contains `package.json`, `pnpm-lock.yaml`, `tsconfig.json`, `src/`, `test/` | the commit is not a buildable package |
| 3 | the tree contains **no** `node_modules/`, `dist/`, `.data/`, `.presencekit/` | a gitignored file was committed — or the extraction leaked from the working copy |
| 4 | `pnpm install --frozen-lockfile` exits 0 | the lockfile disagrees with `package.json`; CI's frozen install would fail |
| 5 | the lockfile hash is identical afterwards | the install rewrote it, so "frozen" was not enforced |
| 6 | `pnpm test` exits 0 (it runs `pretest` → `tsc`, so a fresh build is inside the proof) | the suite fails without the developer's leftovers |
| 7 | the reporter totals (spec or TAP) show `tests > 0` | a green run of nothing — the shape of a fake pass |
| 8 | `fail === 0`, and pass + fail + skipped + todo + cancelled accounts for every test | a test failed, or the summary is inconsistent |
| 9 | every skip line carries a reason, in the reporter's own spelling (` # reason` in spec, `# SKIP reason` in TAP) | an unexplained skip — deploy bar #3 says a check must name why it did not run |

On success it prints `16 ok · 0 failed` and exits 0; on any failure it prints the failing checks,
the tail of the child output, and exits 1. A bad argument or an unresolvable `--ref` exits 2.

## The reporter, and why bar #1 was red on a green suite

Node picks the summary's shape from whether stdout is a TTY, not from anything this proof controls:
`ℹ tests 650` on a terminal, `# tests 650` as soon as it is a pipe — which is every CI run and every
`pnpm proof:deploy`, since the proof spawns the suite with piped stdout. Node 22.22.2 is in the
TAP branch there, and a parser that only knew `ℹ` read **zero** counts and reported *the suite reported
no tests* for a green run: bar #1 could never pass in CI, and the local run (a TTY) never showed it.

The proof now does both halves of the fix:

- it asks for one stable shape — `NODE_OPTIONS=--test-reporter=spec` on the suite child (settable on
  22.22.2 and 24.24.0, inert for a child that is not a test run);
- it parses **both** shapes anyway, including skip reasons (` # reason` and `# SKIP reason`), so a
  runtime that ignores the request still cannot make a green suite look empty.

The scratch line prints `node <version>, pnpm <version>`, and the `tests ran` row names the summary
shape it actually read (`spec`, `tap`, or `none`).

## What it does not cover (and which proof does)

- **The packed tarball installs and the installed CLI works** — `scripts/install-proof.mjs`
  (`pnpm proof:install`): `npm pack`, then assert the file list, the zero-dependency manifest, the
  bin and every export key, then install the tarball into a scratch project and drive its CLI.
- **The release shape** — `scripts/release-preflight.mjs` (`pnpm release:preflight`): changeset
  target, registry name, workflow OIDC requirements, repo visibility vs provenance.
- **Postgres conformance** — needs a live server (`PRESENCEKIT_TEST_PG_URL`); the suite reports the
  skip with that reason, and this proof accepts it *because* the reason is stated.

## Network and the pnpm store

The install resolves from the local pnpm store when it can. `--offline` turns that from a preference
into a requirement: useful as a hermetic check on a machine that has built the repo before. Without a
warm store, drop `--offline` and let pnpm fetch the three devDependencies.

## Limits worth knowing

The proof runs `git archive`, so it proves **committed** content only — uncommitted work is invisible
to it by design. That is the point: a release is cut from a commit, not a working tree.
