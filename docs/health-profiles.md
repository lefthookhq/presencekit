# Check profiles: per-type `ProgramRules` defaults

The `allowed` axis grades a page against **a directory's submission rules**, and those rules are not
universal. Until this change there was one default profile, shaped like a partner directory
(`['name','description','canonical']`, 80–160 char copy), and every surface was graded with it.

Applying the directory defaults to other listings can flag short descriptions or missing canonical links even when those surfaces have no such requirement.

## The profiles

`src/core/profiles.ts`, exported as `TYPE_PROFILES` / `profileFor(type)` / `rulesFor(type, override)`.

| `ListingType` | required fields | description lengths | logo | shape |
|---|---|---|---|---|
| `partner_directory` | name, description | 80–160 | 512 px | tech |
| `industry_directory` | name, description | 80–160 | 512 px | tech |
| `marketplace` | name, description | 40–160 | 512 px | tech |
| `review_site` | name | — (none) | — | unknown |
| `app_store` | name, description | 80–4000 | 1024 px | tech |
| `other` | name | — (none) | — | unknown |

Three rules carry the meaning:

1. **No profile requires `canonical`.** No program can require a page's canonical tag. Its absence is
   graded honestly by `content.canonical-matches` (`ok: null` + `inapplicable` — "no canonical link on
   the page, so there is nothing to compare with the pinned URL"), and a
   canonical that points somewhere else is a *liveness* signal, not a missing submission field. "Somewhere
   else" means neither the pinned URL nor the URL that answered: a listing pinned at `http://…` whose
   request redirects to `https://…` and whose canonical names the https address is a match (it is the
   page naming the address it was served from), not a mismatch.
2. **A surface with no copy requirement reports `ok: null` + `inapplicable`, never `true` and never
   `false`.** `allowed.copy-length` on a `review_site` (the reviewer writes the profile) or an `other`
   surface (rules unknown) says `no copy-length rule for a <type> surface: this profile declares no
   submission description`; the same holds for `allowed.asset-spec` on a `logoMinPx: null` surface.
   Not applicable is not a pass — and it is not a failure either: unmarked, the row would hold the
   axis at `unknown` forever (an `ok: null` that is not `inapplicable` blocks `healthy`), and the next
   step would ask a person to re-check a rule their surface never declared.
3. **A provider still overrides the profile wholesale.** `ProgramRulesProvider.forListing()` returns
   the real rules for one specific program and replaces the type default; `rulesFor(type, override)`
   is the single place that decides.

The **content** axis is now independent of program rules: `content.description-length` enforces a
40-character *readability* floor (`READABILITY_FLOOR`) whatever the surface asks for, so one short
blurb is not counted twice — once as a program violation and once as unreadable content.

A page that did not answer has no document to grade, so the same `inapplicable` rule applies there:
on a non-2xx observation `content.readable` is `ok: false` naming the status, and title, description,
canonical, links, stale claims and approved copy are `inapplicable` (an error page's own `<title>` is
not the listing's). A 403 is still a refusal — `content.readable: ok null, blocked` — and a 404 that
serves a PDF still reports `content.format-supported` once.

A `204`/`205` answered with no representation is the same rule from the other side: the response is not
a document, so `content.readable` is `ok: null` + `blocked` naming the status and the axis carries no
score. Its `facts` are empty by construction, so no name is taken from it and `diffFacts` compares only
`httpStatus`/`finalUrl` against a page that had content.

## Compare profiles locally

Use a filesystem store you populated with test listings. The first command scores saved
observations with the recorded listing types. The second infers types again from each URL.
Compare the two outputs to distinguish changes in classification from changes in grading.
Neither command needs a live directory.

```sh
node scripts/rescore-store.mjs .data/listings
node scripts/rescore-store.mjs .data/listings --reclassify
```

Run `pnpm test` for the synthetic profile cases in `test/profiles.test.mjs`.
