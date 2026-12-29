# The canonical profile

A listing is graded against something. Before this file, that something was a program rule
(`requiredFields`, `descriptionLengths`) plus whatever "approved copy" a caller happened to have.
Both are about the *surface*. Neither answers the question a person actually asks:

> Here is what we say about ourselves. Is every place saying it?

The canonical profile is that answer, in two levels.

```
identity            what we say, at the lengths surfaces actually render
  └── places        what THIS surface requires, in its own taxonomy, with its own rules
```

Identity is written once and reused. A place never restates the copy — it names a length, and the
writer picks the block.

## Level 1 — identity (top level)

| Field | What it is | Why it is not optional |
| --- | --- | --- |
| `name` | The product name as it should appear | The most common listing error is a stale rename |
| `tagline` | One line, no period | Feeds badges, cards, one-line surfaces |
| `positioning` | The positioning sentence | Long surfaces that want a claim, not a feature |
| `oneLiner` | The single-line claim | Cards and meta descriptions |
| `descriptions` | Copy keyed by target character count | Surfaces render *lengths*, not paragraphs |
| `categories` | Our own taxonomy | The default when a place has no taxonomy of its own |
| `claims` | Everything we are willing to say, each with evidence | A claim without evidence is a liability, not a fact |
| `canonicalUrls` | The URLs that are legitimately ours | Duplicate-listing detection |
| `assets` | Logos and cards with real dimensions | Logo-size floors are checked, not guessed |
| `links` | Docs, source, quickstart | The links a listing is expected to carry |

Every description block must fit its own target: a block declared at 160 chars and written at 220
is rejected at load. That is not pedantry — the whole point of naming a length is that the surface
truncates at it.

```json
"descriptions": {
  "60":  "Score every listing page you own, on domains you do not.",
  "160": "PresenceKit pins the URLs that describe your product on other people's sites, then scores access, content and performance separately, so nothing hides.",
  "300": "…",
  "500": "…"
}
```

## Level 2 — places (per listing surface)

| Field | Meaning |
| --- | --- |
| `name` | The surface, in words a human recognises |
| `type` | The `ListingType` this place maps to, when the URL classifier cannot tell |
| `descriptionLength` | Which block this surface renders |
| `requiredFields` | What the surface rejects the submission without |
| `categories` | The surface's own taxonomy, in its own words |
| `logoMinPx` | The logo floor this surface enforces |
| `prohibitedClaims` | Claim ids this place must not receive |
| `listingUrls` | URLs this place is known by |
| `notes` | What the next writer needs to know |

A place is matched by its mapped URLs first, then by `type`. **No match means the identity defaults
apply** — silence is never a rule. That is what keeps an unmapped place from being graded against
something nobody wrote down.

## How it reaches the checks

`effectiveCanonical(profile, listing)` returns one object per listing:

```
description    the exact block for the place's length, and its target
requiredFields place's list, else ['name','description']
categories     place taxonomy else ours
claims         identity claims minus the ones this place prohibits
listingFact    the identity as a ListingFact, for the approved-copy check
```

Then:

- `allowed.required-fields` and `allowed.copy-length` grade against the **place**, not against a
  type profile, because the place is the surface that will actually reject the submission.
- `content.approved-copy` grades against the **block the place renders** — so a page that carries
  the 500-char version where 160 was required fails, even though both sentences are ours.
- `allowed.claims-canonical` fails when the page makes a claim the profile does not authorise. It
  reports up to three, with the place's name, so the fix is a sentence, not an investigation.
- A place that prohibits a claim removes it from the effective set, which also removes it from the
  banned-pattern rules — the model stays one source of truth instead of two lists drifting apart.

Explicit program `rules` still win over the canonical where both exist: a program rule is the
surface's own statement about itself, and it is fresher than anything we wrote down.

## Validation is the feature

A typo in a length silently changes what every listing is graded on, so profiles are validated
before they are used, and a profile that fails is refused at boot rather than applied quietly:

- a block longer than its target, or shorter than 80% of it
- a place asking for a length longer than the longest block
- a claim with no evidence, or a duplicate claim id
- a place prohibiting a claim id that does not exist

## Where the data lives

The kernel defines the model and the resolution; it never ships a profile. The capability loads
JSON from `PRESENCE_CANONICAL` (a file) or `PRESENCE_CANONICAL_DIR` (default `canonical/`), keyed by
`ownerId`, with a single-profile fallback for single-workspace installs. No file means no canonical:
copy checks then report `ok: null` with a reason, which is the honest outcome — not a pass.
