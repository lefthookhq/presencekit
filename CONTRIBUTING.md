# Contributing to PresenceKit

Use Node `^22.22.2 || ^24.15.0 || >=26` and pnpm `10.12.1`.

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm check:repository
pnpm test
```

Run `pnpm proof:deploy` after committing when a change affects installation, the public API, or the quickstart. It checks a fresh source archive and a packed install. A standalone checkout can run both without provider credentials. Pass `--capability <dir>` to `scripts/install-proof.mjs` to exercise a compatible host adapter. The standalone proof reports a skip for that optional check.

Keep listing policy in `src/core`, external services behind the ports in `src/ports.ts`, and provider-specific code in adapters. Share a focused test and a Changeset (`pnpm changeset`) for changes that affect package consumers.

Use fictional listings and identities with reserved domains such as `directory.example` in examples and tests. Describe the reusable behavior, its constraints and a synthetic reproduction. Keep organization names, implementation incidents and customer-specific workarounds in private project records. Keep real listings, credentials, snapshots, integration reports, local review notes and work logs out of commits and attachments. Store local data under the ignored `.data/` directory. Report vulnerabilities through the [security policy](SECURITY.md).

## Run the local quickstart

After installing dependencies, run `pnpm build` followed by `pnpm proof:quickstart`. The proof installs a locally packed tarball into a fresh project, runs the CLI against fictional listings on loopback and checks the library example. It prints the commands and results.

The [release checklist](docs/release-checklist.md) covers the separate decisions to share source and to publish a package.
