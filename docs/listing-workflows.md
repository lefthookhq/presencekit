# Three listing workflows

A team may want an inventory, help getting listed, or someone to keep its listings accurate. Each is a useful outcome on its own. This guide distinguishes what the kit does today from the workflows we want hosts to support.

## 1. Discover existing listings

**Question** — Where do we already appear, including under older names?

Start with a company or product name, its domains, aliases and any known URLs. A discovery provider suggests matches. Show the source URL, matching evidence and confidence. A reviewer can confirm the match, merge a duplicate, dismiss an unrelated result or leave it unresolved.

- **Confirmed match** — Pin the public URL, record who controls the profile and capture a baseline. An unclaimed listing goes to the person who can claim it.
- **Possible opportunity** — Route a relevant directory to the new listing workflow after checking for an existing entry.
- **Uncertain** — A blocked page, empty search or generic directory page leaves coverage unknown. Preserve the last confirmed observation.

**Example** — A search for Acme turns up Acme Digital. Check the linked website and company history before treating the old name as a correction.

**Today** — Import known URLs directly or supply a `DiscoveryProvider`. The default provider returns no suggestions. The kit stores observations. Candidate review, identity confirmation and merging across URLs are planned.

## 2. Manage a new listing

**Question** — Where should we apply, who is responsible and what is holding up publication?

1. Qualify the destination. Record eligibility, expected value, fees, deadlines and the application URL. Assign an owner and next follow-up date. The public profile may have no URL yet.
2. Check for duplicates. If a profile exists, claim it or propose an update instead of submitting another application.
3. Assemble the required copy, links, assets and supporting evidence. Show missing inputs and get approval for the exact submission and any fees.
4. Submit through an authorized integration or hand the packet to a person. Record the receipt, respond to requests for revisions and follow up while the application is under review.
5. When published, verify the public profile and pin it for ongoing checks. If rejected, declined or lapsed, retain the reason and a decision about reopening.

**Today** — The kit records a URL-based listing and enforces [status transitions](../src/core/status.ts). A typical path is `target → verified → applied → in_review → live`. On import, a 2xx response can mark a target verified. That alone proves neither identity nor approval. Changing a status records progress without sending an application. A pre-publication application record, submission packet, approvals, reminders and external submission are planned.

## 3. Keep existing listings accurate

**Question** — What needs changing, what would the correction look like and who should carry it out?

Let the customer stop after any of these three levels.

| Level | Deliverable | Example |
| --- | --- | --- |
| Flag | A finding with the affected field, observed value, evidence, date and reason for review | A directory still lists a discontinued service even though the public page itself has not changed. |
| Propose | A preview of the current and proposed values, the source of truth and any destination constraints | Show exactly which sentence to remove and how the shorter description will read. The customer can edit, reject or copy the draft. |
| Manage on the customer's behalf | An approved change, responsible operator, submission record, follow-up and verification | Submit the approved copy or route it to the directory owner. Recheck the public listing and show what actually went live. |

Compare each observation with **both** the last reliable observation and the customer's approved facts. A changed page can be correct. A page that never changed can become stale. If approved facts disagree or identity is uncertain, ask for review before drafting a correction.

Keep each proposed change separate from the listing's publication status. A live profile can have several pending changes. Record the exact approved version, destination, actor and time. If the page or approved facts change before submission, refresh the preview and seek approval for revised content. Track submission separately from publication. If the publisher alters the copy, show the remaining difference. An unreadable recheck leaves verification pending.

**Today** — The kit can recheck pages, compare observations, report drift and check supplied approved facts. A diff shows what changed in the past. Drafting, approvals, delegated execution and tracking a correction through publication are planned.

## How an adopter can compose these workflows

Keep discovery, retrieval, drafting and submission independently replaceable. A host can offer manual imports and read-only checks without an inference provider or write access. A discovery adapter can suggest candidates without permission to edit listings. The adopter chooses which operations to expose through its application API.

The current optional UI covers tracked listings, health readings and comparisons. Future headless controls should let hosts pick a candidate review list, an application tracker, a change preview or a verification queue independently. A host that only offers proposals should never need a publishing credential.
