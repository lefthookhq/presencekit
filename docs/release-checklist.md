# Releasing `presencekit` — the manual checklist

Treat every dispatch with `publish` checked as authorization to publish the
current package. **An empty changeset queue can trigger publication.** A push
to `main` runs the four read-only checks. It does not start the release job.

## Before making source public

- Review the proposed source tree, all reachable history, branches, tags, release attachments and repository discussions for credentials, personal information, private data and local review artifacts. Resolve any findings before changing visibility.
- Run `pnpm check:repository` on the candidate. It checks tracked paths and flags external URLs, email addresses and home paths in common text formats. Manually review names, screenshots, binary assets, generated files, the lockfile and distribution rights. A passing check cannot establish that the Git history is safe to publish.
- If the development repository has private history, start the public repository from a reviewed source snapshot with no shared Git ancestry. Preserve the license and attribution. Keep development branches, review threads, workflow logs and attachments private.
- Review the exact tarball and confirm that an adopter can install and use it without a hosted account or private source tree.

## Before dispatch

1. Review the exact commit on `main` in `lefthookhq/presencekit`. Run
   `pnpm install --frozen-lockfile` and `pnpm proof:deploy` on that commit.
2. Compare `pnpm exec changeset status`, the version in `package.json`, and
   the versions already available from npm. Check the intended version,
   package contents and release notes with the maintainer.
3. Verify the npm trusted publisher configuration for this repository and
   workflow. The release runner must pass `pnpm release:preflight` after the
   npm pin. The preflight does not prove that a registry will accept a token.
4. Confirm the host capability can use the intended package. To rehearse a
   specific version locally, use `node scripts/install-proof.mjs --version 0.1.0`
   with the intended version in place of the example. Check the reported
   skips in a kernel-only checkout.

## The dispatch

Use GitHub Actions → **release** → **Run workflow** on `main`. Leave `publish`
unchecked for a read-only run. With explicit release approval, checking it
allows the release job to run after the four checks pass.

The [workflow](../.github/workflows/release.yml) supplies a publish command to
[Changesets](https://github.com/changesets/action/blob/v1/src/index.ts).

- With pending version bumps, review the generated `chore: release` pull request
  against current changesets. Verify the proposed version and actual CI results
  before merging. Refresh stale version PRs first. Merging writes the version to
  `main` and runs the read-only checks.
- With no pending changesets, the action runs `pnpm changeset publish`. This can
  publish a version absent from npm, including after a version PR merges. Check
  the package version and registry again before a second opt-in dispatch.

## Trusted publishing: what the pin and the preflight are for

pnpm 10.12.1 — the declared `packageManager`, the toolchain the lockfile was frozen under — has **no
OIDC implementation of its own**. Its publish path packs the tarball, then runs
`runNpm(npmPath ?? 'npm', ['publish', …])`: the npm binary from pnpm's `npm-path` setting, or `npm`
from PATH when that is unset. npm's trusted publishing (`Trusted publishing for npm packages`,
docs.npmjs.com) requires **npm CLI ≥ 11.5.1 on Node ≥ 22.14.0**, and Node 22.22.2 ships npm 10.9.7. So:

- the **release job only** pins `npm@11.21.3` (`npm install --global`), so the binary the publish path
  shells out to can mint the token;
- `pnpm release:preflight` (`scripts/release-preflight.mjs`) then resolves the binary that path would
  actually run — pnpm's `npm-path` setting first, the first `npm` on PATH second — executes
  `<binary> --version`, and exits 1 unless both floors hold. It prints the floor, the resolved path and
  the caveat it cannot settle.
- the read-only `deploy-bars` job pins no npm and holds `contents: read`; a second npm in the gate
  would be a second publishing path.

## Caveats (read before the first publish)

- **The live OIDC exchange is unverified.** The pin and the preflight prove the *preconditions* — an
  npm new enough to run the exchange, on a node new enough, under a repo identity that can ask for an
  `id-token`. Whether npm's exchange actually completes when the publisher is a pnpm-packed tarball has
  never been observed here: that needs a real token and a real registry. Treat the first publish as the
  first time the exchange runs.
- **`npm-path` overrides PATH.** Any `.npmrc` or `pnpm` config entry naming `npm-path` changes which
  binary the publish path runs; the preflight reads that setting rather than assuming PATH, so an old
  override fails the job instead of publishing unproved.
- **npm runs under the node on PATH**, not under a node of its own choosing — the preflight therefore
  checks the *running* node against 22.14.0 as well as the npm floor.
- **`NPM_CONFIG_PROVENANCE=true` is set on the release step**, which asks npm for a provenance
  attestation. If the registry or the token refuses provenance, the publish fails rather than falling
  back to an unattested publish — that is intended.
- **Publication and tagging can fail separately.** Before retrying, check the
  npm registry, Git tags and GitHub releases against the intended version.

## After a publish

1. `npm view presencekit@<version> dist.tarball` exists and `npm view presencekit dist-tags` names it
   `latest` (or the tag you chose).
2. Install the exact published version from the registry in a fresh project.
   Verify the CLI and library imports there. `pnpm proof:install` exercises a
   locally packed tarball and cannot verify a registry install.
3. In the host repository, review the capability pin and rerun conformance
   against the published package.
