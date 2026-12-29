<p align="center">
  <img src="brand/lockup@3x.png" alt="presencekit" height="56">
</p>

<p align="center">
  <strong>Know what the web says about you, and when it changes.</strong><br>
  <em>The rest of your marketing site, on domains you don't own.</em>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-18332C?labelColor=F6F2E8&style=flat-square" alt="MIT"></a>
  <img src="https://img.shields.io/badge/node-22.22.2%20%7C%7C%2024.15%20%7C%7C%2026%2B-18332C?labelColor=F6F2E8&style=flat-square" alt="node ^22.22.2 || ^24.15.0 || >=26">
  <img src="https://img.shields.io/badge/dependencies-0-18332C?labelColor=F6F2E8&style=flat-square" alt="zero runtime dependencies">
  <a href="docs/"><img src="https://img.shields.io/badge/docs-Beacon%20site-18332C?labelColor=F6F2E8&style=flat-square" alt="docs"></a>
</p>

PresenceKit helps teams manage how their company and products appear in partner directories, marketplaces and review sites.

1. **Discover existing listings.** Import known URLs or connect a discovery provider to suggest matches.
2. **Get listed.** Track progress from a target directory through application, review and publication. Your team submits the application today.
3. **Keep listings accurate.** Flag changes and compare public copy with approved facts. Proposed edits and managed updates are planned.

[Explore the three workflows and what ships today](docs/listing-workflows.md)

Start with a known listing. The kit captures a baseline, scores three independent axes and compares subsequent checks. The command examples use the planned npm package name. From a source checkout, run the [local quickstart](CONTRIBUTING.md#run-the-local-quickstart).

```sh
npx presencekit import https://directory.example.com/partners/you
npx presencekit check --all
npx presencekit diff https://directory.example.com/partners/you
npx presencekit list
```

```
status    url                                        allowed               content               performance          note
--------  -----------------------------------------  --------------------  --------------------  -------------------  ----
imported  http://127.0.0.1:54334/partners/acme-sync  allowed:healthy(100)  content:healthy(100)  performance:unknown
```

MIT. Zero runtime dependencies. Node `^22.22.2 || ^24.15.0 || >=26`.

## The three rules it will not break

1. **URL-first.** The pin is the system of record; discovery only suggests. A customer's most
   important listings never appear in a marketplace graph, so the product has to work without one.
2. **Never one number.** `allowed`, `content` and `performance` are three scores with separate
   checks, and every score names the checks that produced it (`presencekit show <id>`). A
   perfectly compliant listing that sends zero traffic is exactly the case a single number hides.
   Performance ranks the feed but can never mark a listing unhealthy — attribution is weak.
3. **No network inside core.** `src/core` imports no HTTP module and calls no `fetch`. Fetching
   lives behind the `Fetcher` port; the test suite fails the build if that ever changes.

## What is open and what is not

| Open (MIT, this package) | Hosted (the paid rung) |
|---|---|
| Pin, import, health (three axes), drift, feed, status machine | Scheduled verification runs, the maintained program dataset |
| `DiscoveryProvider` port + null impl, adapters (fs/sqlite/postgres), CLI | The marketplace-graph provider, competitor scan |
| REST/OpenAPI/MCP over the same core | Accounts, entitlements, billing, hosted MCP |

Self-hosters can supply their own discovery provider. The default returns no suggestions.
A managed directory dataset is one possible hosted service.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## Install and run

```sh
pnpm add presencekit
# or run it without installing
npx presencekit import <url> --store fs:./.presencekit --owner you@example.com
```

CLI:

| Command | What it does |
|---|---|
| `presencekit import <url…>` | Pin URLs, fetch once, extract facts, score three axes. `--from-file <json>` takes a JSON array of URLs or rows with `url` / `programUrl` / `program_url` / `website` / `href`; `--type <type>` overrides the guessed surface type, including on a listing you already pinned. |
| `presencekit check [<id\|url>…] --all` | Re-fetch, write a new observation, re-score, and diff against the last observation. |
| `presencekit diff <id\|url>` | The changes between the last two observations, each with a severity. One observation is a baseline, not a delta: exit 2 naming the count, never "no observations" about a listing that has one. |
| `presencekit list` | Every listing **you own** with its three axes, last-checked time and drift counts. `--status` / `--type` / `--tag` filter, and an unknown word is refused rather than silently matching nothing. An empty view says whose it is: `no listings for owner bob — 1 listing(s) in this store belong to another owner`, never "no listings yet" about a store that holds rows. |
| `presencekit show <id\|url>` | One listing with the checks behind each score. |
| `presencekit status <id\|url> --to <status>` | Move a listing through the status machine (`--actor <id>`); a refused move exits 1 with the moves allowed from where it is. |
| `presencekit serve` | REST + OpenAPI over the same core (`--port`, `--token <token>:<owner>`, repeatable). The banner is one write, so a reader that greps the URL already has the owners line. The separator is the **last** `:` or `=`, so a base64 token keeps its `=` padding; a spec with no owner, an empty half, whitespace in the token, or one token naming two owners is one line and exit 2 before a store or a socket — never a dropped credential. |
| `presencekit discovery` | This CLI configures no provider (`null`); import, check and list work without one. A host supplies its own through `startServer({ discovery })`. |

Global flags: `--store memory|fs:<dir>|sqlite:<file>|postgres:<conn>` (default
`$PRESENCEKIT_STORE` or `fs:.presencekit`), `--owner <opaque id>` (default
`$PRESENCEKIT_OWNER` or `local`), `--actor <id>` (who this invocation is, recorded on the
events it writes; default `cli:<owner>`), `--mode own-listing|third-party`, `--json`,
`--snapshot` (store raw HTML), `--min-interval <ms>` (default 1000), `--check-links <n>`,
`--check-images <n>`, `--link-scope same-host|all`, `--dry-run`.

A flag that carries a number or a word is **read**, not coerced: `--min-interval abc`,
`--check-links -2`, `--check-images 1.5`, `--port 70000`, `--mode own_listing` and
`--link-scope everywhere` are one line and exit 2, before anything is fetched, written or bound.
`--min-interval 0`, `--check-links 0` and `--check-images 0` stay the documented off switches;
`--port 0` asks the OS for a port and the CLI prints the one it got.

An invocation has one caller: `--owner` is the view **every** verb reads and writes through —
`list` included, never only when the flag was typed — and `--actor` (default `cli:<owner>`) is
the name on every event it writes, so `import`, `check` and `status` agree in `show --json`
(`[imported/cli:alice, checked/cli:alice, status_changed/cli:alice]`). A store can hold several
owners' rows; no CLI verb is a store-wide view.

A listing's id is derived from its URL and it has **exactly one owner**, so `--owner` is part of a
listing's identity, not a label: a URL already pinned by a different owner is **refused** — one line,
exit 1 on the CLI, `409 listing_owned` on REST, a tool result error over MCP — and nothing of the
second owner's is fetched or written. It is never shared, because the row's facts belong to the owner
who pinned it and every read answers another owner `404` — REST, MCP, and the CLI alike: `show`, `diff`,
`check`, `status` and `list` resolve inside `--owner`'s rows, so another owner's id (or URL) is "no listing",
exit 2, and is never fetched. The usual cause is a changed
`--owner` or `PRESENCEKIT_OWNER` against an existing store; the CLI names the owner that holds it.

"The URL" means every address the page answers under. A listing's id is derived from the URL that
was typed, and a page that redirects (`http://…` landing on `https://…`) answers under both — so the
import compares the addresses the request actually landed on, not only the one it asked for. Another
owner's row at any of those is the same refusal (naming the URL that is pinned); the same owner's row
there is the same listing, so the second spelling is a **check of that listing** (`updated` on the
CLI) instead of a second row for one page. The pin keeps the URL the caller typed — nothing is
rewritten to an address a caller never asked for.

Checks and re-imports also verify the redirect destination. When the final URL belongs to
another owner, the operation returns `listing_owned`. When it belongs to another listing
of the same owner, it returns `listing_duplicate`. Both return HTTP 409, a CLI exit code
of 1 and an MCP tool error. The listing keeps its name, observations and health. A refused
check adds a timeline note. A redirect to an unclaimed URL can proceed.

The exported `importMovedRefusal` / `importDuplicateRefusal` name both addresses and never an owner or listing id.
`POST /api/listings` declares both codes on its 409. A move to an address nobody holds is still an
ordinary re-import: the pin follows the page.

The `sqlite:` adapter loads Node's built-in `node:sqlite` when a sqlite store is opened, not when the
package is imported — so a memory or `fs:` store, and `presencekit --help`, never print Node's
`ExperimentalWarning`. A run that does open a sqlite store still carries it, because the module is
experimental.

The `fs:` layout is human-readable on purpose, so it can be read and edited by hand — which is why it
is also strict about what it reads back. `listings.json` must be an object keyed by listing id: if it
is not valid JSON, holds `null`/an array, or carries an entry that is not a listing (or whose `id`
disagrees with its key), the run stops with **one line naming the file and what is wrong, exit 2**,
and nothing is written. A JSONL file (`observations/`, `health/`, `events/`) whose **last line has no
newline** is the signature of a crash inside an append: that unfinished line was never a record, so it
is dropped, the file is repaired atomically and one notice goes to stderr (`FsStore(…, { onNotice })`
to route it elsewhere). Damage in the **middle** of a JSONL file is a refusal naming the 1-based line,
never a silent repair — the store only heals what a crash left, and refuses what it cannot explain.

To verify the artifact as a consumer would — pack the tarball, install it into a scratch project and
drive the CLI and a mount against the installed copy, with no registry and no checkout on the path:

```sh
pnpm build
pnpm proof:install        # node scripts/install-proof.mjs; see docs/install-proof.md
```

## Library

```ts
import { PresenceEngine, FsStore, HttpFetcher, createNullDiscoveryProvider } from 'presencekit';

const engine = new PresenceEngine({
  store: new FsStore('./.presencekit'),
  fetcher: new HttpFetcher({ minIntervalMs: 1000 }),   // the only network adapter
  // ownerId is opaque: your identity provider decides who the actor is
});

await engine.init();
const [result] = await engine.importUrls(['https://directory.example.com/partners/you'], {
  ownerId: 'tenant-1:user-9',      // from YOUR IdentityProvider(actor)
});
console.log(result.health.map((s) => [s.axis, s.status, s.score]));
```

Everything external is a port, so a host can swap any of them without touching the core:

| Port | Purpose | Ships with |
|---|---|---|
| `Fetcher` | the only network access | `HttpFetcher` (politeness + robots) |
| `Store` | listings, observations, health rows, events | `FsStore`, `SqliteStore`, `PostgresStore`, `MemoryStore` |
| `DiscoveryProvider` | "you may be listed here" suggestions | `null` (always works); a host wires its own through `startServer({ discovery })` |
| `IdentityProvider` | actor → opaque owner id | none: the host supplies it — `startServer({ identity })`; the CLI's `serve` uses `tokenIdentityProvider` over its `--token` map |
| `ApprovedFactsProvider` | the approved-copy master | none |
| `ProgramRulesProvider` | per-program submission rules; overrides the per-type default | `TYPE_PROFILES` defaults per `ListingType` |
| `PerformanceProvider` | referral sessions / conversions | none (axis reports `unknown`) |

## Plan distribution for one workspace

Use `planDistribution` from `presencekit/domain` or `presencekit` to compare a destination catalog with authorized listing records. One service can offer several surfaces. For example, a published server on a registry leaves the app marketplace opportunity open.

```js
import { planDistribution } from 'presencekit/domain';

const rows = planDistribution({
  destinations: [{ id: 'hub', name: 'Example Hub', types: ['registry', 'marketplace'] }],
  strategies: [
    { ecosystem: 'mcp', priority: 'active', targets: [{ destinationId: 'hub', type: 'registry' }] },
    { ecosystem: 'apps', priority: 'planned', targets: [{ destinationId: 'hub', type: 'marketplace' }] },
  ],
  listings: [{
    id: 'lst_1', url: 'https://hub.example/servers/sample', status: 'live',
    ecosystem: 'mcp', destinationId: 'hub', type: 'registry',
  }],
});
console.log(rows.map(row => row.opportunity)); // [false, true]
```

Resolve workspace access before calling the planner. Pass only the records explicitly mapped to a target within that workspace. A target can have several records, each with its own status. An unfilled active or planned target is an opportunity. Only active targets should drive discovery. Deferred and excluded strategies retain existing evidence without suggesting new work. The planner never performs network requests, writes data or changes an existing listing's scoring profile.

Use a unique lowercase slug for each ecosystem and destination. Target types include all existing listing types plus `directory`, `registry` and `repository`. Use `validateDistribution(input)` to check decoded data before saving. Both functions throw `TypeError` for duplicate associations, unsupported targets or invalid evidence. A supplied URL identifies the record and requires independent verification before marking it live.

## Reconcile a discovery candidate

After discovery, use `reconcileListing` to triage one candidate against a single workspace. The host supplies trusted identity fields, a scoped inventory, and evidence extracted by a provider adapter from one structured directory entry. Display names, mentions, provider confidence and free text cannot establish identity.

```js
import { reconcileListing } from 'presencekit/domain';

const result = reconcileListing({
  url: 'https://hub.example/servers/sample',
  expected: { server: 'io.example/sample', repository: 'https://git.example/tools/sample' },
  outcome: 'found',
  record: { server: 'io.example/sample' },
  trackedUrls: [],
});
console.log(result.status, result.matched); // confirmed ['server']
```

Use a namespaced MCP `server` identifier or an HTTPS `repository` or `endpoint` URL without credentials, query or fragment. Repository URLs may omit the trailing slash. Endpoint paths are exact. Supply all known anchors. A matching anchor with no conflicts confirms identity. Missing or conflicting evidence stays ambiguous. The output names matched and conflicting fields without returning raw values.

An exact inventory URL returns `tracked` first. Otherwise, report `blocked` for access restrictions, `unreachable` for failed requests, and `not_found` only for explicit negative results (yielding `no_match` for that candidate). The function never fetches, persists or submits anything. Confirmation leaves review and import to the caller.

## Health: three axes, each able to name its checks

Axis states are `healthy`, `degraded`, `unhealthy`, `unknown` and **`blocked`**. `blocked` is not a
failure and not an unknown: the surface exists and we were refused (bot challenge, sign-in wall),
policy forbade reading it (robots), or the document is a format this build cannot distil (a PDF). It
carries no score, and the check that asserts it says why. The format case is **per axis**: a
non-HTML document's `allowed` axis is `blocked` (its content-shaped rules could not be graded) while
its `content` axis is `unhealthy` — `content.format-supported: false` is a real finding about a
document this build cannot distil, not an absence of evidence.

`unknown` is the other direction: the check ran and could not answer in full — a link budget that left
links unread, a checker that answered nothing. A check with **nothing to measure** is `inapplicable`
instead, and is excluded from the score: the host configured no capability for it (no link checker, no
image probe, no approved copy), or the page gave it no input (no canonical link to compare, no outbound
link to resolve). A fully measured page therefore reads `healthy` even though it has no canonical and
nothing to link-check; a page that lost half its links to a budget reads `unknown`, not `healthy`.

| Axis | Checks in 0.1.0 |
|---|---|
| **allowed** | access (401/403/451 → `blocked`), reachability, required fields **per `ListingType`**, prohibited claims (from program rules), copy length **range** (floor and ceiling) **per `ListingType`**, asset spec (a measured image against the surface's `logoMinPx`), claim state, settled status. On a **non-HTML** document the four content-shaped rows are `ok: null` naming the format and `allowed.rules-unmeasured` marks the axis `blocked`; on a **non-2xx** page they are `inapplicable` and reachability carries the verdict; a profile that declares no copy rule or no logo floor reports that row `inapplicable`, never failed. Reachability and the record's own state are graded on every path |
| **content** | readable (skipped when blocked; on a **non-2xx** page `ok: false` naming the status, and every document row below is `inapplicable`), format support (PDF/non-HTML — the only content row such a document gets), title, description readability floor (40 chars), deep link intact (deeplink rotted → product state), canonical matches the pin **or the URL that answered** after a redirect, outbound links (opt-in), stale year references, approved-copy similarity, page stability (informational, weight 0), identity (only with a host `IdentityPolicy`: `confirmed`/`alias` is a weight-0 row; `unrelated`/`unknown` carries the verdict and every document row is `inapplicable`) |
| **performance** | referral sessions, conversions — `unknown` unless a provider is wired; can never mark a listing unhealthy |

Reachability names where the answer came from. A pinned URL that redirects is **not** a dead URL: a pin
answering `302 → /missing` where `/missing` is a 404 reads `HTTP 404 after 1 redirect(s): the pinned URL
answered, and <final URL> is what returned HTTP 404`, with `finalUrl` and every hop in
`evidence.redirects` — the pin is alive, its destination is not, and the repair is a different one. A
200 (with or without a chain) and a direct `404` keep their one-clause detail (`HTTP 200`, `HTTP 404`).
The `note` on a failed `presencekit import` (and the `error` field of `import --json`, REST and MCP) is
the same sentence, so the first line a reader sees does not name the live pin as the dead URL.

The `allowed` checks read a **profile per surface** (`TYPE_PROFILES` / `profileFor(type)`): a partner
directory asks for an 80–160 char blurb, a marketplace card for a shorter tagline, a review site for no
vendor copy at all — and a surface whose rules are unknown reports copy length as `ok: null` rather
than failing it. `descriptionLengths` is a **range**: `[min]` is a floor with no ceiling, `[min, max]`
is a floor and a ceiling, and both ends are graded — a 1,379-char description against a declared
`[80, 160]` is a failure naming the 160-char ceiling, not a pass on its 80-char minimum. A list that is
not a floor/ceiling pair (three counts, a negative) is `ok: null` saying so. `ProgramRulesProvider`
still wins when you know one program's real rules. See the [profile defaults and local comparison guide](docs/health-profiles.md).

The type words are one table — `LISTING_TYPES` is `TYPE_PROFILES`' own key list, and `isListingType`
is the predicate every door uses (`import --type`, `list --type`, the REST import body, the MCP tool
schema). A word outside it is refused with the six named — `exit 2` on the CLI, `400 invalid_type`
with `allowed` on REST — never stored and graded by the `other` profile in silence. An explicit
`--type` is an **override**: re-importing a URL you already pinned replaces the stored type and
regrades the page under the new profile.

A check that does not apply reports `ok: null` and is **excluded** from the score, never counted
as a pass. Every `ok: null` row also carries a typed `reason` from a closed vocabulary, and that
reason alone decides its family (`pnpm proof:honest` fails if a reason exists in code but not in
`docs/honesty.md`, or in the docs but not in a real state):

- **`inapplicable`** — nothing was asked: the host wired no capability (no `LinkChecker`, no
  `ImageProbe`, no performance provider), the surface declares nothing, the response carried no
  document, or the page served an error page or a format this build cannot distil. The axis may still
  be graded over what it measured.
- **`unmeasured`** — the rule applied and the check could not answer it (a link budget left links
  unread, a checker answered nothing, an image was never read, the document is not this listing).
  The axis is `unknown` with no score: a partial read is not a pass.

`HealthCheck.inapplicable` is **derived** from the reason, and `scoreAxis()` refuses a row whose
boolean contradicts it — so a host that has always read the boolean keeps reading it, and it can no
longer disagree with the reason. `pnpm proof:honest` audits every row of every state.

So a surface that declares no copy rule (`descriptionLengths: []`) or no
logo floor (`logoMinPx: null` — a review site, an unknown shape) reports those two rows
`inapplicable` rather than failing them: `no copy-length rule for a review_site surface …`, `no image
on the page, and this surface declares no logo minimum, so the asset spec is not applicable`. Without
that flag every listing on those surfaces read `allowed: unknown` forever, and the next step asked a
person to re-check a rule that does not exist.

The same rule one row over: **a page that did not answer is not the surface**. On a non-2xx
observation the four fact-shaped rows (required fields, prohibited claims, copy length, asset spec)
are `inapplicable` — an error page's own `<title>` is not the listing's name — and `allowed.reachable`
carries the verdict, so a 404 reads `HTTP 404` / `allowed: unhealthy (40)` on every listing type
instead of grading `required fields present: name` off a page titled "Not Found". The record's own
rows (claim state, settled status) are graded on every path, because they do not come from the page.

A pin that answered with a redirect is not a dead pin, and both halves of the report say so. When the
chain ended non-2xx, `allowed.reachable` reads `HTTP 404 after 1 redirect(s): the pinned URL answered,
and <final URL> is what returned HTTP 404` and every explanatory row reads `the pinned URL answered;
the address it redirected to returned HTTP 404`; the hop/no-hop decision comes from one function
(`redirectChainDetail`), so a verdict and the reason beneath it cannot disagree, and the repair they
name is the right one (the destination, not the pin). The import's own `error` is the same sentence.

The same rule reaches the content axis: **a page that did not answer is not a document**. On a
**non-2xx** observation the content axis grades one thing — `content.readable: ok false` naming the
status — and title, description, canonical, outbound links, stale claims and approved copy are
`ok: null` + `inapplicable`, because a 404's `<title>Not Found</title>` is the error page's title, not
the listing's. A dead page reads `content: unhealthy (0)` instead of `degraded (60)` over a robot
title, and `page-stable` is not claimed about an error page. A 403 is still a refusal
(`content.readable: ok null, blocked`). On a pin that redirected, `content.readable` prints the same
sentence as `allowed.reachable` — one finding, one wording — and carries `finalUrl` and the hops in
its evidence.

**A response that carries no content is not a document either.** `204 No Content` and
`205 Reset Content` answer, but with no representation — so even when bytes arrive, nothing on the
wire is the page. Such an observation is marked `noContent: true` with empty `facts`, the `content`
axis reads one `content.readable: ok null, blocked` row naming the status (`HTTP 204: the response
carried no content (No Content), so there is no document to grade`), and the `allowed` axis keeps
reachability and the record but leaves the four rule rows `inapplicable` behind a blocked
`allowed.rules-unmeasured`. Importing one verifies nothing (the listing stays `target`), no name is
taken from the markup, and the diff compares **only** the availability change — a `200 → 204` reports
`httpStatus` (liveness) and no content field.

**Cause precedence, stated because it is a decision:** the no-rule classification wins where it
applies, and the format cause covers what is left. A surface that declares no copy rule or no logo
floor reports those rows `inapplicable` — there is no rule to grade, so the document's format is not
the reason they could not be answered. Everything a format *does* block is reported as the format:
the four fact-shaped rows name `application/pdf` rather than a missing rule, and
`allowed.rules-unmeasured` marks the axis `blocked`. For example, a `review_site` PDF reads
`allowed: blocked` when the surface declares rules, and the two no-rule rows read `inapplicable`
either way. `test/non-html-allowed.test.mjs` covers both.

Outbound links are real requests to hosts you may not own, so resolution is a port with an explicit
budget, off by default. Wire `LinkChecker` (or `--check-links 5` on the CLI) and the check either
reports the broken links — with their URLs and statuses — or stays inapplicable. A link is called
broken only when the target **answered** badly (a 4xx/5xx, or a transport failure). A check that was
not allowed to read the link is `ok: null` and named beside the result: a `robots.txt` refusal (the
URL was never requested) and an access-refused status (`401`/`403`/`451`/`999` — a sign-in or bot
wall) mean "exists, not readable from here", so one dead link beside two walls reads
`1 of 3 link(s) broken, 1 link(s) refused by robots.txt …`, never `3 of 3 broken`. A checker that
throws reports `the link check itself failed`, never a page full of dead links:

```ts
new PresenceEngine({
  store, fetcher,
  linkChecker: new HttpLinkChecker(fetcher), // shares the fetcher's politeness and robots policy
  linkBudget: 5,                            // 0 (default) = check not applicable
  linkScope: 'same-host',                   // default; 'all' also resolves off-host links
});
```

`LinkResolution.ok` is therefore tri-state: `true` (2xx/3xx), `false` (answered badly or
unreachable), `null` (not allowed to see an answer, with a `reason`).

A budget is a sample, and a sample is not the page. `--check-links 2` on a page with four outbound
links reads two of them and names the other two beside the result — `2 of 4 outbound link(s)
checked, 2 not checked (link budget): no dead link among those read` — with the skipped URLs in
`evidence.unchecked`, and the row stays `ok: null`: "no dead links" is a claim about every outbound
link, and a sample that read clean cannot answer it. Measured before this: a page with four links,
one of them a 404, read `content: healthy (100)` and `2 outbound link(s) resolved` under
`--check-links 2`, because the row's denominator was the sample. A dead link *inside* the budget is
still `ok: false` (`1 of 4 link(s) broken, 2 not checked (link budget)`), and when the budget covers
every link the sentences are unchanged.

A link, like a pin, has one identity: `/a`, `/a/`, `/a?utm_source=…` and `https://www.<host>/a#x`
are one target (`urlIdentity`, the same rule as `normalizeUrl`). `facts.links` and `facts.images`
store one normalized entry per target, so the checker makes one request per destination and a
rotated tracking parameter is not drift. `extractFacts` applies it when facts are built, and drift
applies it again so an observation written by an older build still compares equal.

The page is not an outbound link. A nav "Home" that points at the page being checked, a
`#section` anchor on it, or a link to where a redirect landed are all the page's own addresses
(`selfIdentities`), so they are removed **before** the budget is spent: the page is not fetched
twice, and a small budget is spent on real targets instead of hiding a dead link behind them. A
page that links only to itself reports `no outbound links to resolve …` as `ok: null` — not a
pass, and not "link resolution is not enabled".

Relative references resolve the way a browser resolves them: against the document's first
`<base href>` when it has one, otherwise the page URL (`documentBase`). A page that declares
`<base href="https://cdn.example.com/">` and links `/partners` names `https://cdn.example.com/partners`,
so that is the URL `facts.links` stores, the canonical and `og:image` resolve from, and the link check
fetches — the pinned host's same-path page is never probed. A `<base target="_blank">` (no href) or a
base that is not http(s) leaves the page URL in place, and an explicit `baseUrl` option still wins.

A link the HTTP checker cannot resolve is not a broken link. `mailto:`, `tel:`, `javascript:`,
`data:` and `#fragment` references never become facts, but any other absolute scheme — `ftp://`,
`sftp://`, `file://` — is kept in `facts.links` as what the page wrote. The checker speaks HTTP, so
those links are removed **before** the budget is spent and reported beside the result, never inside
it: a page whose only outbound links are uncheckable reads `no outbound link is checkable over HTTP …`
as `ok: null` (nothing was fetched, nothing was broken), and a mixed page says
`1 of 1 link(s) broken, 1 link(s) not checkable over HTTP` with the skipped URLs in
`evidence.uncheckable`.

An image is an asset only once it has been **read**. `allowed.asset-spec` is the one check that
talks about a logo, and the profiles that have one declare a minimum (`logoMinPx`: 512 on a
directory card, 1024 for an app-store icon) — so the row passes on a measured image, not on an
`<img>` tag. Before that it counted tags: measured with `--type app_store`, a page whose logo
answered **404** and a page whose only image was a **1×1 tracking pixel** both read
`ok: true, "1 image asset(s) found"` and left the axis healthy.

Wire an `ImageProbe` with a budget (the CLI's `--check-images <n>`) and the kernel reads up to n of
the page's own images — deduped, HTTP-only — through the same fetcher, so robots.txt, redirects,
retries and politeness are the policy every other request already keeps:

```ts
new PresenceEngine({
  store, fetcher,
  imageProbe: new HttpImageProbe(fetcher), // reads the bytes, not a decoded "text" page
  imageBudget: 1,                          // 0 (default) = not measured
});
```

`imageSize` reads the dimensions from the PNG, JPEG, GIF, WebP and SVG headers. A 64×64 logo on a
surface that asks for 1024px reads `64×64 image asset is below this surface's 1024px logo minimum`
(`false`); an image that answered 404 reads `none answered (HTTP 404)` (`false`); a `403`, a robots
refusal, a transport failure or a format this build cannot measure is `ok: null` and named — it
exists or it was never requested, and neither is evidence of a missing logo. With no probe the row
is `… the images were never read, so the asset spec is unverified` as `ok: null`: a tag is not a
file, and a declared logo minimum is never a silent pass.

## Drift is classified, not vibes

`cosmetic | material | policy | liveness`. Whitespace and entity churn is cosmetic; a removed
link is material; a canonical or status change is liveness (the listing may be gone); a program
rule change is policy. The first observation is a baseline, not drift — the kernel never invents
a delta. Every door says which state you are in: `diff` exits 2 naming the count
(`1 observation so far — a baseline is not a delta`), and the REST and MCP answers carry
`observations` and that same `reason` beside `diff: null`, so a client can tell an unchecked listing
from a baseline instead of reading one `null` for both.

```
severity  field        kind     before                       after
material  description  changed  Acme Sync keeps your CRM…    Acme Sync unifies revenue…
material  links        removed  …/partners | …/pricing       …/partners | …
```

### A failed read is not a change

An observation only counts as a **content baseline** if it read a document: a `2xx` that is not
`204`/`205`. A refusal (`403`, `451`, an access wall), an error page (`404`, `500`) and a no-content
answer have no facts of their own — their body is an empty set or an error shell — so comparing the
next real page with them reports an outage as an edit. `200 → 403 → identical 200` used to report the
page's name, title, description and claims as changed; now it reports `httpStatus` and nothing else.

Every report carries the answer to "was content compared, and with what?":

| Field | Meaning |
|---|---|
| `contentFrom` | `{ observationId, fetchedAt, httpStatus }` of the observation content was compared with — usually the immediate predecessor, after a failed read the last check that actually read the page |
| `contentSkipped` | `null` when content was compared; otherwise why not: `this check read no document (HTTP 403)…` or `no earlier readable observation: this check is the content baseline` |

So three states are distinct, in `check`, `diff` and `list` alike: `drift: null` with
`driftSkipped` means the check could not read the page at all; a report with `contentSkipped` set
means it read a document, but had no readable predecessor to compare it with (the baseline); a
report with zero changes and `contentFrom` set means the page was read and said the same thing.
Liveness still comes from the immediate predecessor, so a recovery is still a `liveness` change on
`httpStatus` — and only a page that actually changed produces content drift, measured against the
last readable page, not against the refusal. Reliability is derived from the status on read, so a
`204` stored by an older build (before `Observation.noContent` existed) is never trusted as a
baseline, and stored observations are never rewritten.

```
severity  field       kind     before                            after
liveness  httpStatus  changed  403                               200
material  description changed  Field Studio builds useful…       Field Studio builds accounting…
```

### Is this page even ours?

A pinned URL keeps answering `200` after it stops being our page: the path is recycled for another
company, or the deep link falls back to a generic "find a partner" shell. Graded as-is, both read
`content: healthy (100)` and propose the listing's name, title, description and claims as *material
corrections* — a correction mined from somebody else's page.

Identity is a **port**, like discovery and identity-of-caller: the host says what the listing is
called and the kernel reads the document against that answer. There is no vendor rule, no name
inference and no network call — and a kit with **no policy configured records nothing and grades
exactly as before**.

```ts
import { PresenceEngine, expectationIdentityPolicy } from 'presencekit';

const engine = new PresenceEngine({
  store, fetcher,
  identity: expectationIdentityPolicy({
    name: 'approved-names',
    expectation: (listing) => ({
      name: 'Acme Widgets',                     // what the host approved
      aliases: ['Acme Widget Company'],         // what else it has been called
      shellNames: ['Partner Directory'],        // the surface's own names — a page carrying only one is a shell
    }),
  }),
});
```

`judgeIdentity({ expectation, facts, policy })` is pure and deterministic, and answers one of four
verdicts, each with a reason and evidence a reviewer can overrule:

| Verdict | Meaning | Grade |
|---|---|---|
| `confirmed` | the page’s primary subject matches the approved name | a weight-0 `content.identity` row; the page grades as it always did |
| `alias` | the page’s primary subject matches an approved alias | same, and the row names the alias |
| `unrelated` | the page names something else | `content: unhealthy (0)` — `content.identity: false` naming both names; `allowed: blocked`, because a surface's rules for *this* listing cannot be read off somebody else's page |
| `unknown` | the page carries the surface's own name, or names no listing at all, or the policy could not answer | `content: blocked` — `content.identity: ok null, blocked` |

An `unrelated` or `unknown` observation is **kept as evidence** and changes nothing else: it cannot
overwrite the listing's name, cannot serve as a content baseline (`servesContent` asks this question
too, so the next real page is compared with the last real page and reports no false edits), and
cannot start a correction — the drift report carries only liveness, with `contentSkipped` naming the
verdict. The next step sends a person to the address, not to the copy: `Moved — confirm where this
listing lives now, or re-pin its URL`, or `Unconfirmed — confirm the page still carries this listing`.
Names are compared as names (case, accents, brand marks and punctuation collapse), but as
**whole strings**: `Acme Widgets Global` is a different identity, not a match.

`content.page-stable` answers from the same comparison the drift report does — a difference in what
the page *says*, not in the bytes it arrived in. A page that carries a per-request nonce, a build
stamp or a cache-buster looks different on the wire on every check; it used to read `page content
changed since the previous check (informational; see drift)` beside a drift report with nothing in
it. It now reads `the response body changed but nothing the page says did — a nonce, timestamp or
cache-buster (informational; drift has no changes)`. `pageStability(previous, observation)` is
exported and answers `changed`, `bodyChanged` and the `fields` that moved, so the sentence, the
evidence and the report cannot disagree. The row stays informational (`ok: true`, weight 0):
change is not a health problem, and it never moves an axis score.

## Politeness is a feature

One request per host per second, `Retry-After` honoured on 429, bounded retries, and robots.txt
honoured in `third-party` mode. `own-listing` mode is an explicit, auditable flag for a page you
publish — it skips robots, not the rate limit. There is no mass-apply and no account creation:
act is a later phase and always human-gated.

robots.txt is read the way [RFC 9309](https://www.rfc-editor.org/rfc/rfc9309) defines it, not as a
prefix scan: the file comes from the page's **own origin** (`http://` included), the longest matching
pattern wins and an equal-length tie goes to the `Allow`, `*` matches any sequence and a trailing `$`
anchors the end, and groups are chosen by product token (`presencekit` beats `*`; other products'
groups are invisible). A file the site cannot serve — `5xx` or `429` — is **not** permission, so
`third-party` mode refuses the page and says which status; a `404` (or any other `4xx`) carries no
restrictions, and a network failure is not a policy. Every refusal names the sentence that decided
it: `blocked by robots.txt: <url> — "Disallow: /private/"`.
The parser and matcher (`parseRobotsTxt`, `robotsRulesFor`, `robotsPatternMatches`, `robotsAllows`)
are exported and pure, so a host can audit its own policy offline.

Redirects are part of the fetch, so they are part of the policy: the chain is walked one hop at a
time and robots.txt is read for **every URL that is requested**, not only the first. An allowed
`/go` that answers `302 → /private/secret` is refused before the disallowed page is fetched, and a
cross-origin hop asks the destination host for its file first. A chain that cannot be walked is one
sentence rather than a retry storm: a loop names the URL it returned to, an unreadable `Location`
names the hop, and more than `MAX_REDIRECTS` (5) hops says how far it got. `redirects` on a response
lists the hops in order, and `finalUrl` is the URL the facts were read from.

Retries belong to the hop that failed, not to the chain that led to it. A `503` at the end of a
two-hop chain re-requests the last hop only — the earlier hops are not fetched again for a fault that
was not theirs — and the same is true of a `429` (its `Retry-After` is honoured per hop) and of a
transport failure. The rate limiter is acquired per request, so a retry is as polite as a first
attempt, and when a hop gives up the sentence names it: `fetch failed after 3 attempt(s) for
<the URL you asked for> (at <the hop that failed>): …`. `attempts` on a response (and on each
`onRequest` record, which also carries `finalUrl`) is the number of requests the fetch actually
spent across the chain, and `maxAttempts` is a floor of one — a bound never means "do nothing".

A page is decoded in the charset it declares, in the order the HTML standard uses: a byte-order mark,
then the `Content-Type` header, then a `<meta charset>` (or `<meta http-equiv>` form) inside the first
1024 bytes, then UTF-8. `Response.text()` is UTF-8 unconditionally, so a page served as
`text/html; charset=windows-1252` — or a modern one that only says `<meta charset>` — used to arrive
as mojibake, and `Café Brünch “Paris”` was stored as `Caf� Br�nch �Paris�` with the listing named
after it. A label the runtime cannot decode is not a refusal: the page is decoded as UTF-8 and the
answer says so. `bytes` on a response and an observation is the byte count that arrived, not the UTF-8
length of the decoded text, and `charset` records which declaration won. `decodePage`,
`charsetFromContentType`, `charsetFromMeta` and `bomCharset` are exported and pure.

## Status machine

```
target → verified → applied → in_review → live
```

Rejection and decline can occur during application or review. See the [transition table](src/core/status.ts) for lapses and reopening. A status change only records progress. It never submits a form.

`presencekit status <id> --to applied` and `engine.transition(id, 'applied')` refuse an illegal move
and record a `status_changed` event; a refusal prints the moves the table allows from where the
listing is now. Every state change, check and drift report is an append-only `ListingEvent`.

## Development

```sh
pnpm install
pnpm build
pnpm test          # 80 tests: extraction, health, drift, status, politeness, 3 store adapters,
                   # HTTP fetch (429/robots/retries), engine end-to-end, CLI over real HTTP,
                   # and a guard that keeps network calls out of src/core
node scripts/demo-drift.mjs   # import → check → diff against a real HTTP server
```

Postgres: the package ships no driver, so a `postgres:…` store needs one of two things.
Install `pg` and the spec opens a pool from the connection string itself —
`presencekit list --store 'postgres://user@host/db'`, or `createStoreFromSpec('postgres://…')`. Or
pass any queryable client: `createStoreFromSpec('postgres://…', { pg: pool })` /
`createPostgresStore({ query })` — then the store never closes your client, and a pool the spec
opened is closed when the store closes. With neither, the spec is refused with one line naming the
remedy (exit 2) — never a silent fall back to a filesystem store, and never a printed connection
string (it carries the password).

A host that already owns its connection should never hand the kernel a second connection string —
that is two pools against one database. `postgres.js` (what a Supabase or Deno edge function uses)
is callable as a tagged template and runs parameterized SQL through `.unsafe(text, params)`, so it
needs a two-line narrowing rather than a driver:

```js
import postgres from 'postgres';
const sql = postgres(Deno.env.get('SUPABASE_DB_URL'), { prepare: false, max: 1 });
const store = createPostgresStore(pgClientFromSql(sql));   // close() will not end your pool
```

`presencekit` itself stays dependency-free: `pgClientFromSql` takes the object, not the package.
Set `PRESENCEKIT_TEST_PG_URL` to run the Postgres conformance suite against a real server; it is
skipped otherwise.

## Verifying the quickstart

The four commands above are a claim, and `pnpm proof:quickstart` is the proof: it packs the package,
installs the tarball into a scratch project, runs the README's own commands in README order against a
local fixture, and fails unless the output is the column set and row the README shows. The `## Library`
snippet is type-checked against the installed types, and adding a `presencekit` command to the README
fails the proof until the proof learns to run it. Only two substitutions are made, and both are
printed: the registry line becomes a tarball install (publishing is a gate) and the example URL
becomes the fixture. [`docs/quickstart-proof.md`](docs/quickstart-proof.md).

## Brand — Beacon

This repository and the hosted site share one identity: **Beacon**. Warm paper, ink, and a
single accent that only ever means *this moved*. The kit lives in [`brand/`](brand/) and the
tokens are `brand/tokens.css` — import it, don't re-pick hexes.

| | |
|---|---|
| Paper / ink / accent | `#F6F2E8` · `#18332C` · `#E76E35` |
| Type | DM Sans — 400 body, 500 labels, 600 emphasis, **700 wordmark at −0.02em** |
| Fonts | `brand/fonts/*.woff2` — **variable** DM Sans (fvar `wght 100–1000`, latin + latin-ext), shipped with the repo and docs site under the [SIL Open Font License](brand/fonts/OFL.txt) |
| Mark | `brand/mark.svg` (≥24px, `currentColor`), `brand/mark-ink.svg` (raster/img contexts), `brand/favicon.svg` (16–24px) |
| Lockup | `brand/lockup@3x.png`, `brand/wordmark@3x.png`, `brand/og-card.png` — regenerate with `scripts/render-brand-assets.sh` |

Two rules that carry meaning: **accent means change and nothing else** (a drift badge, a delta —
never a fill, background or logo colour), and **health is three dots, never one score**, because
the product refuses to collapse three axes into a number. The docs site at [`docs/`](docs/) is
built on the same tokens.

The headless API and optional views let adopters supply their own branding.

**If you mount this behind a strict Content-Security-Policy, allow the font explicitly.** A host
sending `default-src 'none'` with no `font-src` blocks every `@font-face`; the page then renders in
whatever DM Sans the *machine* has installed, so it looks perfect on a designer's laptop and falls
back to `system-ui` everywhere else. Verify with the face status and the rendered font, never by eye:

```js
await document.fonts.ready;
[...document.fonts].map((f) => `${f.family} ${f.weight} ${f.status}`); // expect "loaded"
```

## REST over the same core

```sh
PRESENCEKIT_TOKENS="tok_abc=tenant-1:user-9" \
  npx presencekit serve --store fs:.presencekit --port 8484
curl -s http://127.0.0.1:8484/api/listings -H 'authorization: Bearer tok_abc'
curl -s http://127.0.0.1:8484/openapi.json
```

`GET /api/listings`, `POST /api/listings` (`{"url": …}`), `GET /api/listings/{id}`,
`POST /api/listings/{id}/check`, `GET /api/listings/{id}/diff`, `POST /api/listings/{id}/status`,
`GET /api/discovery`, `GET /openapi.json`, `GET /health`. Tokens map to opaque owners through the
same `IdentityProvider` port the library uses. The REST adapter passes only the bearer token to
`ownerFrom`. A host that uses cookies or other session metadata must authenticate the request
in its own API layer before calling the library. Supply a bearer-token provider with
`startServer({ identity })` (a provider without `ownerFrom()` refuses the start, and passing both
`identity` and `tokens` is an error rather than one silently winning); the CLI's `serve` is the
static-token provider over its `--token` map. A token is an **own key** of that map (an unconfigured
`Bearer constructor` is 401, not a credential), and the CLI refuses a spec it cannot read instead of
dropping it. Another owner's listing answers **404, never 403**, and an illegal status
transition answers **409** with the `from`, the `to` it refused and the `allowed` set it would have
taken — the kernel's own table, so a host can re-offer exactly those moves; a `to` that is missing or
is not a status answers **400** with the eight words it accepts. `POST /api/listings` for a URL another
owner already pinned answers **409** `listing_owned` with the kernel's sentence — a listing has exactly
one owner, so the write is refused instead of landing in their row. The address a page *answers* under
counts: a URL whose request lands (after redirects) on a row another owner holds is the same **409**,
and so is a `POST /api/listings/{id}/check` whose page now answers at another owner's listing — answered
as the conflict it is (`listing_owned`), never as a fetch failure. A check whose page answers at **the
same owner's other row for one page** answers `409` `listing_duplicate` instead: no ownership line was
crossed, and grading it would still store that page's facts in this row. A **re-import** of a pin whose
page the site now answers from a row that already holds it is the same two answers — the door that
re-observes a pin is asked the question the check is asked, and writes nothing when it is refused.

`GET /api/discovery?company=<name>&domain=<host>` is the discovery port's door: the owner is the
bearer token's (never a query parameter), the candidates are whatever the configured provider
answered, and the reply is `{ candidates, provider }`. Unconfigured, that is the null provider —
`{ "candidates": [], "provider": "null" }` — and every other route works. A provider that throws
answers **502** `discovery_failed` with its message, never an empty list, and a provider without
`query()` refuses the start instead of failing the first request. Candidates only suggest; the pin is
still the system of record.

The served `/openapi.json` is the contract for every client you did not write, so it is checked
against the door that answers it, not against a list of names (`test/rest-document.test.mjs`): every
operation declares the **401** it always answers and every status a request matrix actually produces
(`200`/`400`/`401`/`404`/`409`/`502`; a method the document does not offer is asserted as `405`, since
OpenAPI has no per-operation slot for it), every declared operation is served, `GET /` names the same
operations the document does, and `servers` is `[{ "url": "/" }]` — relative, so it resolves to
whichever port, host or domain mounted the door instead of the old constant
`http://127.0.0.1:8484`. A host serving this document on a mapped port or behind TLS gets a base URL
that is correct by construction.

## MCP over the same core

```sh
npx presencekit mcp --store fs:.presencekit --owner your-owner-id
```

One JSON-RPC 2.0 object per line on stdin/stdout (the MCP **stdio** transport), protocol version
`2025-06-18`. `initialize`, `ping`, `tools/list` and `tools/call` are implemented; notifications take
no response. Five tools, each a thin call into the same `PresenceEngine` the CLI and REST use — same
observation, same three axes, same drift report, same status machine, no second implementation of the loop:

| Tool | Arguments | Returns |
|---|---|---|
| `list_listings` | `status?`, `type?`, `tag?` | listings with their three axes and drift counts |
| `import_listing` | `url`, `type?`, `name?`, `tags?` | the pinned listing, `created`, and axes (a 404 page comes back with `observedStatus: 404`) |
| `check_listing` | `listing` (id or URL) | re-scored axes plus `drift.counts` / `drift.changes` |
| `get_diff` | `listing` (id or URL) | drift between the last two checks with `observations`, or `diff: null` plus `observations` and a `reason` when there is only a baseline |
| `transition_listing` | `listing` (id or URL), `to`, `actor?` | the move (`from` → `to`) and the moved listing; a refused move is an error carrying `from`, `to` and the moves the table allows |

Identity is the process boundary: the owner is fixed at launch (`--owner`), so a tool call cannot ask
for another owner's rows — those resolve to "not found". A host needing per-caller identity mounts
the engine behind its own transport (REST with an `IdentityProvider`, or its own MCP server) rather
than this one. Machine-level failures are JSON-RPC errors (`-32601` unknown method, `-32602` unknown
tool, `-32700` malformed line); a page-level failure is a tool result with `isError: true`.

Programmatic use: `import { createMcpHandler, serveStdio } from 'presencekit/mcp'`.

## Diagnosing a batch import

The CLI can import a list of URLs. Run the classifier against the JSON output to summarize how the imports resolved:

```sh
mkdir -p .data
node dist/cli/main.js import --from-file .data/corpus.json --store fs:.data/corpus \
  --owner you --json > .data/run.json
node scripts/analyze-study.mjs .data/run.json --markdown .data/report.md
```

`--from-file` accepts a JSON array of URLs or of rows carrying `url` / `programUrl` /
`program_url` / `website` / `href`.

**A URL the kernel cannot pin is a usage error, not a crash, and it is refused before anything is
fetched.** `presencekit import not-a-url`, `acme.example/partners`, `ftp://…`, a `--from-file` that
is missing, is not JSON, is not an array, or holds one entry with no usable URL — each answers one
sentence on stderr and exits **2**, and nothing is pinned: a batch is all-or-nothing on URL validity,
so a typo can never leave the first half of a corpus imported. The one conflict that cannot be known
before a request is the address a page *answers* under (a redirect target already pinned); it is
checked per entry, right after that entry's request and before anything is written for it, so an
earlier entry in the same batch may already be stored when it refuses. The same sentence is the REST
`400 invalid_url` body and the MCP `import_listing` tool error, because one predicate
(`isPinnableUrl`) decides it for every surface. A credential in a URL is redacted (`https://***@…`)
before it is printed.
The classifier decides each URL from what the import actually recorded — HTTP status, the fetch
error text, the final URL after redirects, and the distilled facts — into `clean`,
`redirected-to-home`, `login-wall`, `soft-404`, `dead-404`, `auth-wall`, `server-error-5xx`,
`rate-limited-429`, `timeout`, `dns-failure`, `tls-failure`, `connection-refused`,
`robots-disallowed`, `parse-failure` and `fetch-failed-other`, with the URLs listed per class.

## Verifying a clean install

Deploy bar: the suite must pass from a checkout with no `node_modules`, no `dist` and no `.data` —
the state a fresh clone or CI is in. Prove it rather than assuming the developer checkout hides
nothing:

```sh
pnpm proof:clean                       # HEAD, using the local pnpm store when it can
pnpm proof:clean -- --ref main --offline
```

It unpacks the commit with `git archive` (tracked files only), runs `pnpm install --frozen-lockfile`,
asserts the lockfile is unchanged, runs the whole suite, requires zero failures and at least one
test, and fails on any skip that does not state its reason. What it catches and how it relates to
the tarball proof is in [`docs/clean-install.md`](docs/clean-install.md).

## Verifying the checks cannot fake a pass

Deploy bar: every check that reports `ok: null` names why it does not apply, and contributes nothing
to the score. Prove it rather than reading the code:

```sh
pnpm proof:honest
```

It computes health for 25 contexts — every `ListingType`, the three refusal statuses, a 404, a
non-HTML document, unclaimed/unclaimable surfaces, no canonical, no description, links resolved,
an approved master, a performance sample, a rules override, settled statuses, a rotted deeplink —
then audits every score row (arithmetic, status, reasons), requires all eight inapplicability
reasons to be produced by a real state, and requires them to match the table in
[`docs/honesty.md`](docs/honesty.md) exactly. The runtime half is `scoreAxis()`, which throws on a
dishonest check rather than scoring it.

## Verifying deploy readiness — all four bars, one gate

Those three proofs and the tarball proof are the four bars a deploy-ready kernel has to clear. Run
them as one gate, in the order the bars are defined:

```sh
pnpm proof:deploy              # bars 1-4; exits 0 only when all four pass
pnpm proof:deploy -- --list    # the bar table: claim, command, script, failure-modes doc
pnpm proof:deploy -- --only 3  # one bar, by number or id
```

The gate refuses to run a table it cannot trust: every bar names the `package.json` script and the
script file it must run, every `proof:*` script must be claimed by a bar or declared as a support
proof, and every bar names the document that explains its failure modes. It prints the commit it is
proving (`proof:clean` archives HEAD, so a dirty tracked tree is a usage error rather than a silent
partial pass), one row per bar, and the first failing bar's own output. Publishing and deploying are
not part of it — the first is the maintainer's gate, the second needs a host and a domain. Details and what
each bar would catch: [`docs/deploy-bars.md`](docs/deploy-bars.md).

The gate runs `npm run build` once before the bars (bar 3 imports `dist/`, and a fresh checkout has
none), and `.github/workflows/release.yml` publishes only from a job that `needs:` it — so a version
cannot reach npm from a tree that fails a bar.

## Releasing

Use the [release checklist](docs/release-checklist.md) to review the source, packed
distribution and intended version. Publishing requires an explicit maintainer action.

## Choose the integration surface

Use one package with independent entry points. The main entry includes Node adapters. Use the browser entry points below for client bundles.

| Entry | Responsibility |
| --- | --- |
| `presencekit/domain` | Listing types, lifecycle and next-step policies |
| `presencekit/ports` | Type-only storage, discovery, identity, performance, retrieval and client contracts |
| `presencekit/application` | Server-side PresenceEngine use cases |
| `presencekit/client` | Typed client with standalone and Seanstack HTTP adapters |
| `presencekit/headless` | Framework-independent listing state and actions |
| `presencekit/browser` | Framework-independent mount and individual health and comparison elements |
| `presencekit/react` | Optional React 18 or 19 bindings, including PresenceProvider, ListingTable, HealthIndicator, DriftComparison and usePresenceClient |
| `presencekit/listings.css` | Optional styles scoped to the supplied views |

### Compose your own UI

Start with the headless API. Keep the host's typography, layout, controls and design tokens. No entry point imports CSS automatically. Import `presencekit/listings.css` only for the optional theme.

For React, put a stable client on `PresenceProvider`. Each `useListings()` consumer under that provider shares a single store with the optional `ListingTable`. For example, show just the first listing's content reading in your own markup.

```tsx
import { useListings } from 'presencekit/react';

export function ContentScore() {
  const { listings, loaded, error, busy, refresh } = useListings();
  if (error) return <button onClick={() => void refresh()}>{error} Retry</button>;
  if (!loaded) return <span role="status">Loading…</span>;
  const reading = listings[0]?.axes.content;
  if (!reading) return null;
  return <span className="my-score" data-status={reading.status} aria-busy={busy}>
    {reading.score ?? reading.status}
  </span>;
}
```

Outside React, create one store per session. Subscribe before refreshing, then unsubscribe when the view goes away.

```ts
import { createListingsStore } from 'presencekit/headless';

const store = createListingsStore(client);
const stop = store.subscribe(() => renderMyView(store.getSnapshot()));
await store.refresh();
// Call stop() on teardown.
```

Both APIs expose `refresh` and optional `importUrl`, `recheck` and `toggleComparison` commands. Hide unavailable commands and disable controls while busy. Commands return false on failure or while another request is in progress. Read the error from state. The comparisons map omits closed entries and uses null for an open baseline. For custom clients, throw `PresenceError` with status 401 or 403 on access loss to clear previous results.

For ready-made pieces, use `HealthIndicator` and `DriftComparison` individually. React roots accept className and style. Target readings with `[data-axis]` and `[data-status]`, or differences with `[data-severity]`. Native form controls follow the browser or your host's reset. To inherit text styles on those controls explicitly, scope `button, input { font: inherit; color: inherit; }` to your container.

### Host an existing API

```ts
import { createPresenceClient } from 'presencekit/client';
import { mountListings } from 'presencekit/browser';
import 'presencekit/listings.css';

const client = createPresenceClient({ api: 'seanstack', baseUrl: '/api/presence' });
const view = mountListings(document.querySelector<HTMLElement>('#presence')!, client);
await view.ready;
// When leaving the page or changing accounts, call view.destroy().
```

The Seanstack adapter uses the host's session, POST /import and GET /listings under the chosen prefix. The standalone adapter defaults to /api and uses POST /listings. Both support rechecks and comparisons. Supply an authorized `transport` with the fetch signature for another authentication scheme. Keep service credentials on the server.

### Use React

```tsx
import { PresenceProvider, ListingTable } from 'presencekit/react';
import type { PresenceClient } from 'presencekit/client';

export function Listings({ client }: { client: PresenceClient }) {
  return <PresenceProvider client={client}><ListingTable /></PresenceProvider>;
}
```

Keep the client stable across renders and replace it on session changes. For a custom host, implement `PresenceClient` against your application API. Only `list()` is required. Omit `importUrl`, `recheck` or `diff` to hide unsupported actions. Server-side authorization still applies to every operation. The client uses null for a baseline and zero for a completed comparison with no changes.
