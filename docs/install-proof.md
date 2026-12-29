# Registry-shaped install proof

Follow the [release checklist](release-checklist.md) for publication.
This proof packs a local tarball and installs it into a scratch project. It
exercises the installed package without publishing or pushing anything.

```sh
pnpm build
node scripts/install-proof.mjs            # exits 0 only when every check passes
node scripts/install-proof.mjs --strict   # ... and every check was measurable here
node scripts/install-proof.mjs --keep     # keep the scratch project to poke at
node scripts/install-proof.mjs --report .data/install-proof.json
```

To exercise a compatible host adapter, pass `--capability <dir>` or set `PRESENCE_CAPABILITY_DIR` to its source directory. The adapter must declare a `presencekit` dependency and expose the host and kernel loader used by the integration probe. The standalone proof reports a skip for the optional adapter checks. A supplied path must be valid, and `--strict` requires the adapter checks to run.

The proof stages a copy using the pending Changesets version. Without a pending version it falls back
to the repository version and reports the source. A development version can fail the capability pin
check. Use `--version 0.1.0` to rehearse that specific version locally. This does not change the
package manifest, satisfy the default version check or publish a release.

## What it checks, and what each check would catch

| Check | Proves |
|---|---|
| `release-version` | Reports the staged version and how it was selected. |
| `pack` / `tarball.file-list` | `npm pack` ships `dist/`, `README.md`, `LICENSE` and nothing from `src/`, `test/` or `scripts/`. A missing `dist/` is a tarball with no code in it. |
| `manifest.runtime` | Zero runtime dependencies, React declared only as an optional peer, and the `presencekit` bin points at `dist/cli/main.js`. |
| `install.headless` | The installed client and store fetch a listing collection in an offline fixture where React cannot resolve. |
| `manifest.exports` | The manifest declares the kernel, client, headless, browser, React, MCP and five adapter entry points. A dropped export is a `ERR_PACKAGE_PATH_NOT_EXPORTED` for a consumer who upgrades. |
| `install` / `install.shape` | `npm install <tarball>` works offline and produces **exactly one** package in `node_modules` — nothing transitive. |
| `install.bin` / `install.version` | The `node_modules/.bin/presencekit` link exists, and `KERNEL_VERSION` reports the version the package was packed as. |
| `cli.*` | The *installed* CLI imports a URL, lists it, re-checks it (material drift ≥ 1 after the page changes), diffs it, and `serve --help` runs. |
| `capability.pin` | The capability's declared `presencekit` range is satisfied by the packed version. |
| `capability.host` | The supplied adapter resolves the kernel from `node_modules/presencekit`, imports through its API (`201`, three axes) and re-checks it with drift, all with `PRESENCEKIT_LOCAL` unset. |
| `capability.missing-kernel` | Negative control: the same capability with no kernel installed fails closed with `presencekit is not installed …`, rather than reaching into a checkout. |

## What breaks if the pin is wrong

- **Kernel not installed at all** (capability deployed before the kernel is published, or with a
  typo'd dependency): `loadKernel` throws `presencekit is not installed (Cannot find package
  'presencekit' …)`. The host wraps it as `Presence is unavailable: … Set PRESENCEKIT_LOCAL to a
  kernel checkout, or install presencekit 0.1.0 from npm.` — a stated failure, never a silent empty
  list. The negative control above runs exactly this case.
- **Pin range unsatisfiable** (`0.1.0` declared while `0.1.0` was never published, or a bare
  `presencekit` that resolves to someone else's package): `npm install` on the adopter's side fails
  with `ETARGET` / `No matching version found`. Locally the registry-shaped tarball at the wrong
  version surfaces it as `capability.pin` failing before any code runs.
- **Tarball missing `dist/`** (publishing from a tree where `prepublishOnly` was skipped): the bin
  link points at a file that does not exist, and every CLI call dies with `MODULE_NOT_FOUND` — the
  `tarball.file-list` check makes that impossible to miss.
- **Installed bin invoked through the `.bin` symlink**: `argv[1]` is the symlink, `import.meta.url`
  is the real file, and comparing them verbatim made the installed CLI **exit 0 with no output**.
  That was a real defect, caught by this proof on its first run; it is fixed in `src/cli/main.ts`
  and pinned by the symlink case in `test/cli.test.mjs`.
- **Version typed out by hand** (`KERNEL_VERSION = '0.0.0'`): after `changeset version` the package
  reports a version that is not the one it was installed as, which breaks any "which kernel am I
  talking to" report and the MCP/host diagnostics. `KERNEL_VERSION` now reads `package.json`, and
  `test/manifest.test.mjs` pins the two together.

## What this deliberately does not prove

- Registry behaviour: propagation, dist-tags, provenance attestation, or `npm audit` on the
  published artifact. Those need the publish gate.
- Node versions other than the one running the proof (`engines` says `^22.22.2 || ^24.15.0 || >=26`).
- A hosted product’s deployment. The proof runs the standalone package and an optional host integration check.
