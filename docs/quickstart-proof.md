# Verifying the quickstart

Deploy bar #4: **the README quickstart runs verbatim.** A self-hoster's first five minutes are the
four commands at the top of the README. That claim was prose until `pnpm proof:quickstart` existed;
a renamed flag or a dropped export could have left it lying with a green suite.

```sh
pnpm proof:quickstart            # pack, install into a scratch project, run README's commands
pnpm proof:quickstart -- --keep  # keep the scratch tree to inspect the installed app
```

It never writes into the repo. Scratch lives under `TMPDIR` and is removed unless `--keep`.
Exit `0` all checks pass, `1` a check failed, `2` the README lost the shape the proof reads.

## What it does, in order

| Check | What it proves |
|---|---|
| README shape | the intro ` ```sh ` block and the `## Install and run` section both exist and carry the expected number of commands |
| coverage | every `presencekit` command the README claims is in `COVERED_PREFIXES` — add a command to the README and the proof fails until it learns how to run it |
| build | `tsc` succeeds before packing, so the tarball carries a fresh `dist/` |
| pack | `npm pack` produces a tarball |
| install | the tarball installs into a scratch project and the installed bin exists |
| fixture | a local HTTP server serves the example listing (no network, no domain we do not own) |
| intro commands | `import`, `check --all`, `diff`, `list` run in README order and each exits 0 |
| sample table | the live `import` output has **exactly** the README sample's column set, and the row is `imported \| allowed:healthy(100) \| content:healthy(100) \| performance:unknown` |
| list | `list` names the three axes for the imported listing |
| store + owner | the install-block `import --store fs:./.presencekit --owner you@example.com` exits 0, creates that path, and the named owner sees the row while another owner does not |
| library snippet | the `## Library` TypeScript snippet type-checks against the installed package's own `types`, so every documented import name is really exported |

## The two substitutions, and why they are the only ones

1. **`pnpm add presencekit` → `pnpm add <packed tarball>`.** The package is not published — publishing
   is the maintainer's gate (`docs/release-checklist.md`). Installing the packed artifact is the same
   install a publish would deliver, and the proof prints the substitution.
2. **`npx presencekit` → the installed bin**, and the example URL
   `https://directory.example.com/partners/you` → the local fixture. The proof must not depend on a
   domain we do not own.

Everything else — flags, order, `--store`, `--owner` values — is passed through byte for byte. That
is the difference between "runs verbatim" and "runs something like it".

## What it found

Running it the first time caught a real defect: installing from a tarball puts a **symlink** at
`node_modules/.bin/presencekit`, and the CLI's entry check compared `argv[1]` verbatim, so the
installed CLI exited **0 in silence** — `npx presencekit import …` printed nothing. The fix
(`src/cli/main.ts`, `realpathSync` before comparing `import.meta.url`) landed with the
registry-shaped install proof, which found the same defect independently. Without this proof the
README's four commands were a silent no-op for every installed user.

## What it does not cover

- **The published registry path.** Only publishing (a gate) can prove `npx presencekit` resolves the
  real package; `docs/release-checklist.md` carries that step.
- **`serve` / `mcp`.** They are documented in their own sections with their own end-to-end tests
  (`test/rest.test.mjs`, `test/mcp.test.mjs`); the quickstart does not claim them.
- **Node versions other than the one running the proof.** `engines` is `^22.22.2 || ^24.15.0 || >=26` and CI tests those floors; wider-matrix work is
  the release checklist's job.
