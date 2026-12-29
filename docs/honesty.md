# No check is a fake pass

The fourth kernel deploy bar. A health check either measures something, or it names why it could not
and is **excluded** — from the numerator, the denominator, and the status machine. Nothing is ever
counted as a pass because it did not run.

This page is both the explanation and half of the proof: `pnpm proof:honest` parses the two tables
below as the **closed vocabulary** of reasons and fails if code produces a reason this page does not
document, or if this page documents a reason no state produces.

## The invariant

`scoreAxis()` is the single funnel every score passes through. It refuses to produce a score when:

| Condition | Why it is fatal |
|---|---|
| a check has `ok: null` but no `reason` | a check that was not judged and does not say why is indistinguishable from a bug |
| `reason` is not in the vocabulary below | free text cannot be audited or documented |
| `reason` and `inapplicable` disagree | the boolean a consumer reads would say something the reason does not |
| an applicable check (`ok: true`/`false`) carries a `reason` or `inapplicable` | it claims to measure and disclaims it at the same time |
| an axis has zero checks | an empty axis would report `unknown` as if it had looked |
| two checks share an id on one axis | the score would count one id twice |
| a check is filed under another axis | an `allowed` check inside `content` breaks the "three independent axes" promise |

Those are programming errors, so they throw with the check ids named — the suite, the CLI and a
host's request all fail loudly rather than serve a fabricated verdict.

## The two families

Every `ok: null` row carries one typed reason, and the reason decides the row's family
(`REASON_FAMILY` in `src/core/honesty.ts`). `HealthCheck.inapplicable` is **derived** from that map,
never set by hand, so the boolean a host has always read cannot drift from the reason.

- **`inapplicable`** — the rule itself does not apply. Nothing was asked, the page gave the check no
  input, or the capability that would answer it was never configured. The axis may still be graded
  over what it did measure, and can read `healthy`.
- **`unmeasured`** — the rule applies, and this check could not answer it: a budget left evidence
  unread, a link checker answered nothing, the document is not this listing, or the host's policy
  could not say. The axis is `unknown` (score `null`): a partial read is not a pass.

`nextStepFor` names the first row in the **unmeasured** family when an axis is `unknown` — the one
place a reader is told what evidence to go and get.

## The score arithmetic

```
score = round( Σ weight(checks with ok === true) / Σ weight(checks with ok !== null) × 100 )
```

`ok: null` contributes to neither sum. A `weight: 0` check (`content.page-stable` is the only one)
is informational: it is reported, it can never move a score, and changing the page is a drift event
— not a health event. A `blocked` axis reports `score: null` regardless of arithmetic, and so does an
axis with an `unmeasured` row that would otherwise read `healthy`.

## The vocabulary — inapplicable

| Reason | Fires when | What would make it apply |
|---|---|---|
| `access-refused` | HTTP 401 / 403 / 451 / 999: the surface exists, we were refused. Both `allowed.access` and `content.readable` are blocked. | a successful fetch — or an escalated render that is *judged*, not assumed (see `docs/browser-fetch.md`) |
| `no-program-rules` | the surface has no known submission rules, so there is no prohibited-claim list to test | a `ProgramRulesProvider` result for that program |
| `no-copy-rule` | the type profile declares no submission description (`review_site`, `other`, or an unknown type) | a profile with `descriptionLengths`, or a provider override |
| `unclaimable-surface` | `claimState: 'unclaimable'` — edits there are influence, never ownership | a claimable listing |
| `no-canonical` | the page has no `<link rel="canonical">` | a page that declares one |
| `links-not-enabled` | no `LinkChecker` and link budget were configured; resolving links is real requests to hosts you may not own | `linkChecker` + `linkBudget` (or `--check-links` on the CLI) |
| `no-approved-copy` | no approved fact master for this owner | an `ApprovedFactsProvider` result |
| `no-performance-provider` | no `PerformanceProvider`; the axis reports `unknown`, never `unhealthy` | a `PerformanceSample` |
| `no-document` | the response carries no representation (204 / 205), even when bytes arrive | a 2xx status that serves a body |
| `error-page` | the page did not answer (a non-2xx status other than a refusal), so its body is an error page | a page that answers 2xx |
| `unsupported-format` | the body is a non-HTML document this build cannot distil (PDF, CSV, image) | an HTML document, or a text extractor |
| `no-asset-rule` | the surface declares no logo minimum (`logoMinPx: null`), so there is no asset spec to fail | a profile with a `logoMinPx` |
| `no-image-probe` | the page has images and no `ImageProbe` was configured — the spec stays unverified, never a pass on a tag | `imageBudget` > 0 (or `--check-images` on the CLI) |
| `no-outbound-links` | the link checker ran and every link on the page is the page itself | a page with an outbound link |
| `identity-unconfirmed` | the document is not this listing (an unrelated profile or a generic shell), so its facts answer nothing about this listing | a page the policy confirms as this listing, or an approved alias |

## The vocabulary — unmeasured

| Reason | Fires when | What would make it measured |
|---|---|---|
| `link-sample` | a link budget left outbound links unread; a sample that read clean cannot answer "no dead links" | a budget covering every outbound link |
| `links-unreadable` | the link check was refused by robots.txt, hit an access wall, failed outright, or the checker returned nothing while links existed | a checker that reads the URL |
| `links-uncheckable` | every outbound link uses a scheme the HTTP checker cannot resolve (`ftp:`, `sftp:`, `file:`) | a page with an http(s) outbound link |
| `image-sample` | an image budget left assets unread; an unread image could be the one the program would take | a budget covering every image |
| `images-unreadable` | no image asset could be read (robots.txt, access wall, transport failure, unmeasurable format) | a probe that reads at least one image |
| `copy-rule-unreadable` | the surface declared description lengths this build cannot read as a floor/ceiling pair | a `[min]` or `[min, max]` rule |
| `policy-unanswered` | the host identity policy could not answer whether the page is this listing | a policy that returns `confirmed` or `unrelated` with evidence |
| `rules-unmeasured` | the submission rules were not graded at all (no document, a non-HTML body, a page that is not this listing); the axis carries no score | a document the rules can be read from |

Adding a reason means adding a page row **and** a state in `scripts/honesty-proof.mjs` that produces
it; the proof fails on either half alone. Adding one also means naming its family in
`REASON_FAMILY`, and the test set fails if a reason has no family.

## What the proof runs

`pnpm proof:honest` builds every state that can change what the model says — every `ListingType`, the
three refusal statuses, a 404, a 204, a non-HTML document, unclaimable/unclaimed, no canonical, no
description, no image, an image probe with and without a budget, links resolved (clean, broken,
refused, uncheckable, over budget, none outbound), a checker that answered nothing, an approved
master, a performance sample, a program-rules override, description lengths that are not a pair, three
identity verdicts (confirmed, alias, unrelated, unanswered), a previous observation, settled statuses,
and a rotted deeplink — computes health for each, and asserts the audit, the arithmetic, the coverage
of every reason in both families, and the parity with this page.

It proves the model is honest *for the states it models*. It cannot prove a future check will not
invent a reason — that is what the `scoreAxis` assertion is for: the new check fails the suite the
first time it reports `ok: null` without one.

## Not in this proof

- **Extraction honesty** (`ok: null` because the HTML had no `<title>` vs. because the parser broke)
  is tested per check in `test/health.test.mjs`, not here.
- **The capability's rendering** of `checks` (`host.mjs` maps `{id, ok, detail}`) is covered by its
  own conformance suite; this proof is about the kernel's model.
- **Discovery** has no checks; its null implementation is a port, not a score.
