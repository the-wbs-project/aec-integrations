# Legal documents

Markdown source of truth for the `/legal/*` pages: the four launch-required ones (AECI-237, Phase 7.2)
and the two vendor agreements from `docs/VENDOR_SIGNUP_PROCESS.md` §4 (AECI-1359, AECI-1360).
These files are the **canonical, versioned source** for the `/legal/*` pages — the site renders
the current version of each on SSR. See `STAGE_1_SPEC.md` §13 (required documents) and §27
(lifecycle) for the governing spec.

**Glossary (AECI-1609).** "Subscription" in copy is "license" in code and the database. Copy about Stripe's one object says "your billing" or "your Stripe plan". Engineering docs say "Stripe subscription".

> **These files are NOT loaded as runtime assets.** They are inlined into the bundle at build
> time via the esbuild `text` loader (`"loader": { ".md": "text" }` in `apps/web/angular.json`)
> and parsed by the content registry at `apps/web/src/app/legal/legal-content.ts`. Editing a file
> here changes the rendered page on the next build/deploy.

**Not in this registry: the accessibility statement.** `/accessibility` renders
`../accessibility.md` on the `/methodology` pattern. It is hidden until AECI-1687. It has no version, archive or change
history, because nobody accepts it. Its wording rules are `STAGE_1_SPEC.md` §27.6, and its legal
triggers are in `docs/LEGAL_IMPACT_REVIEW.md` §3.

## Files ↔ routes

The route slug (short, public, set by the footer links) maps to a long filename per spec §27.1.
The mapping lives in `LEGAL_SOURCE_FILES` (`app/legal/legal-slugs.ts`, re-exported by
`app/legal/legal-manifest.ts`). Eager code imports `legal-slugs.ts` only, so the version lists in
`legal-manifest.ts` stay out of the initial bundle:

| Route (public)                  | Source file                   | Frontmatter `title`     |
| ------------------------------- | ----------------------------- | ----------------------- |
| `/legal` (index, AECI-2237)     | none: one row per slug below  | Legal                   |
| `/legal/terms`                  | `terms-of-service.md`         | Terms of Service        |
| `/legal/privacy`                | `privacy-policy.md`           | Privacy Policy          |
| `/legal/review-guidelines`      | `review-guidelines.md`        | Review Guidelines       |
| `/legal/listing-accuracy`       | `listing-accuracy-policy.md`  | Listing Accuracy Policy |
| `/legal/vendor-terms`           | `vendor-terms.md`             | Vendor Terms            |
| `/legal/managed-plan-agreement` | `managed-plan-agreement.md`   | Managed Plan Agreement  |
| `/legal/terms/v1.0` (archive)   | `versions/terms/v1.0.md`      | Terms of Service        |
| `/legal/privacy/v1.0` (archive) | `versions/privacy/v1.0.md`    | Privacy Policy          |
| `/legal/vendor-terms/v1.0` (archive) | `versions/vendor-terms/v1.0.md` | Vendor Terms |
| `/legal/managed-plan-agreement/v1.0` (archive) | `versions/managed-plan-agreement/v1.0.md` | Managed Plan Agreement |
| `/legal/vendor-terms/v1.1` (archive) | `versions/vendor-terms/v1.1.md` | Vendor Terms |
| `/legal/vendor-terms/v1.2` (archive) | `versions/vendor-terms/v1.2.md` | Vendor Terms |
| `/legal/listing-accuracy/v1.0` (archive) | `versions/listing-accuracy/v1.0.md` | Listing Accuracy Policy |
| `/legal/vendor-terms/v1.3` (archive) | `versions/vendor-terms/v1.3.md` | Vendor Terms |
| `/legal/review-guidelines/v1.0` (archive) | `versions/review-guidelines/v1.0.md` | Review Guidelines |
| `/legal/terms/v1.1` (archive) | `versions/terms/v1.1.md` | Terms of Service |
| `/legal/privacy/v1.1` (archive) | `versions/privacy/v1.1.md` | Privacy Policy |
| `/legal/review-guidelines/v1.1` (archive) | `versions/review-guidelines/v1.1.md` | Review Guidelines |
| `/legal/listing-accuracy/v1.1` (archive) | `versions/listing-accuracy/v1.1.md` | Listing Accuracy Policy |
| `/legal/vendor-terms/v1.4` (archive) | `versions/vendor-terms/v1.4.md` | Vendor Terms |
| `/legal/managed-plan-agreement/v1.1` (archive) | `versions/managed-plan-agreement/v1.1.md` | Managed Plan Agreement |

## Frontmatter

Each file opens with a YAML frontmatter block (scalar keys only — parsed by the hand-rolled
`parseFrontmatter` in `legal-frontmatter.ts`, not a YAML library):

```yaml
---
title: Privacy Policy
version: 1.0
effective_date: 2026-08-01      # blank while a doc is an unapproved draft
last_updated: June 23, 2026
counsel_approved_by:            # who waived the read, since ruling 95 (see below)
counsel_approved_on:            # the day it was waived
linear_issue: AECI-237
---
```

`title`, `version`, and `last_updated` render in the page header. `effective_date` renders only
when present. Dates are authored **pre-formatted as display strings** — never parsed/reformatted
at render time (that would be an SSR/CSR hydration and edge-cache trap). Write them in US format,
"Month D, YYYY" (for example `October 10, 2026`), the same as `methodology.md` (AECI-1262). Copy is
US English throughout.

## Status: in force, sign-off waived

**All six documents are in force since December 16, 2026 (AECI-2479, ruling 74).** The earlier versions were drafts and are archived, superseded that day. The paragraph below records the state before then. **No attorney sign-off is needed before launch (ruling 95, AECI-2461).** On December 9, 2026 Chris and Bill waived it for all six documents. The documents go live as they are, and the owners accept the risk. Sign-off is revisited once the product has revenue. Rulings 73 and 78 did the same for the Listing Accuracy Policy and the Review Guidelines first. They are now the general rule. The `counsel_approved_by` and `counsel_approved_on` fields say the read was waived and claim no approval. On the Terms of Service, the Privacy Policy, the Vendor Terms and the Managed Plan Agreement they read "not approved; final attorney read waived by Chris Walton and Bill (ruling 95)" and "not approved; waived December 9, 2026". The two policies keep their ruling 73 and 78 values. No code or page renders the fields. Until December 16, 2026 five pages opened with "Draft. This document is a draft and is not yet in force. It takes effect on its published effective date." The in-force versions carry no draft notice. **The Privacy Policy has no notice (Chris, December 9, 2026, AECI-2461).** Google's OAuth brand review read "not yet in force" as no policy at all (September 17, 2026). The version Google then reviewed carried no "not in force" wording: it opened with only "Pending Legal Review", which ruling 95 removes. LinkedIn's sign-in app also links this page as its privacy policy (`docs/environments.md` "LinkedIn app"). A notice saying the policy is not in force could fail either check. The archived 1.1 draft's Change history line still says "draft, not yet in force", unchanged. Do not add a notice back without Chris's ruling. The page also carries the "Signing in with Google" disclosure that review requires. All six took their `effective_date`, December 16, 2026, on one day (ruling 74).

The governing law and venue in `terms-of-service.md` are filled with the **AECI-306** values
(State of Florida; state courts of Martin County, Florida, plus the U.S. District Court for the
Southern District of Florida), applied under **AECI-312** on October 14, 2026 (ToS v1.1). The
operator legal entity (The WBS Project, Inc.) and registered address in `privacy-policy.md`, and
the entity name in every operator definition, were committed on October 28, 2026 (the AECI-306
values, applied in the legal week-0 pass). The Privacy Policy's opening states that the service is operated from the United States and that we honor the data rights of the place a person lives, including a US state, the European Union or the United Kingdom (counsel Q26, November 6, 2026); the full GDPR-section removal is still **AECI-309**. The same pass bumped the
vendor terms and the Managed Plan Agreement to v1.1 (**AECI-1428**: when Managed ends, the fields
stay the vendor's), disclosed the Cloudflare Web Analytics page-load count (**AECI-1472**),
softened the Terms' taxonomy IP claim to a compilation claim (**AECI-1135**), and added the
vendor-maintained-listings sentences to the Terms (from AECI-1023, via AECI-308). On October 29,
2026 **AECI-1431** added a sentence to the Managed Plan Agreement's "Refunds" section, still in the
v1.1 draft: a charge we made in error is always reversed, outside the 14-day window. Counsel should
check it with the rest of the draft. The pricing rules behind it are `docs/PRICING_RULES.md` §5. The same day
**AECI-1228** added a line to the Privacy Policy's "Retention" list: our own visit record is copied to
a long-term archive before its 400-day deletion and kept indefinitely (ADR 0050). It went into the v1.1
draft in place, without a bump, because that draft has never taken effect.

On November 2, 2026 **AECI-1581** added a sentence to the Privacy Policy's bot-check bullet and to "Cookies and similar technologies": the check does not run in the European Economic Area, the United Kingdom or Switzerland until our review is complete. It went into the v1.1 draft in place, without a bump, because that draft has never taken effect. Counsel should check it with AECI-1458.

**AECI-1540** covered private row threads between two companies in all three v1.1 drafts: the
vendor terms' confidentiality and personal-data sections, the Privacy Policy's collection, sharing,
retention and deletion sections, and the Terms' acceptable use. The governing spec is
`docs/STAGE_2_ATTESTATIONS_SPEC.md` §15.15. Counsel is asked whether a message body may be kept
after its author deletes their account. The thread wording is conditional ("if the portal lets
you…") since AECI-1553, because threads ship behind the `THREADS_ENABLED` switch.

On November 3, 2026 **AECI-1363** and **AECI-308** applied a plain-language pass to all six drafts in place, without a bump. Some of its text was ahead of the code. **AECI-1589** (a ban ends licenses at once, since replaced in the text by the suspend-then-end rule below), **AECI-1590** (replies on any plan), **AECI-1591** (postal address in the house email footer) and **AECI-1592** (the 30-day site-wide notice band) were on this list and are built. The band alone does not let us publish a notice: see "Site-wide notice of a material change" below. The pass also lets licenses pass to a buyer of the business and bans insider reviews, disclosed or not. Counsel reads this text once it is on `main`.

On November 5, 2026 **AECI-1363** and **AECI-308** applied counsel's answers (Josh Begg, Rocket Lawyer) and Chris's rulings 1 to 8 to all six drafts in place, without a bump, and finished the AECI-1609 rename of the product noun from license to subscription. No effective date may be set until these ship: **AECI-1238**, **AECI-1590**, **AECI-1591**, **AECI-1592**, **AECI-1596**, **AECI-1613** to **AECI-1622**, **AECI-1636**, **AECI-1637** and **AECI-1665**. **AECI-1677** (the portal acceptance screen) is built as of November 12, 2026, with no text change (see below). **AECI-1621** (a ranking snapshot when a plan starts or ends and again 30 days later, and the How ranking works page the Terms link served as dated versions with archives) is built as of November 16, 2026, with no text change. The Terms link and the "these terms control" sentence shipped earlier, in #1163. **AECI-1628** (contest accepts and logo overwrites marked as our correction, with source and date) is built as of November 9, 2026, with no text change. **AECI-1238** (a hidden listing kept off the public site and out of search with its data kept, and one contested value hidden as "under review" within two business days of a public source, with the received date, the hide, any status reply and the decision on record) is built as of November 9, 2026, with no text change. **AECI-1619** (a claim records the versions of the two policies the Vendor Terms incorporate, a checkout or grant records the dated Plans page version and its snapshot hash, and every acceptance stores the label text beside its box) is built as of November 11, 2026. Its one text change is the Managed Plan Agreement edit described below. **AECI-1613** (a reviewer's dated update to a published review) is built as of November 6, 2026, and the Review Guidelines describe it in place under "Updating your review", without a bump. **AECI-1623** (suspend, then end, replacing the ban AECI-1589 shipped) is built as of November 5, 2026, with one known gap: the pages on `main` say "7 days", and counsel's follow-up the same day set 7 **business** days (Monday to Friday, US federal holidays excluded), each from the first confirmed send of that stage's notice, in two sequential stages. The code is more generous than the current text. Text item 10.2 landed in the Managed Plan Agreement on November 6, 2026, and item 10.3 in Vendor Terms 1.2 on November 7, 2026. The bold clauses and the capitals in the disclaimers are deliberate, because counsel asked for them to be conspicuous. The conspicuous clauses are the liability limits, the disclaimer capitals and the jury waiver. They must survive archiving, so an archive copies the Markdown as it is. "License" now means only the copyright license in these pages.

On November 6, 2026 **AECI-1363** applied counsel's batch-1 follow-up and batch-2 answers (legal change list sections 10 and 11) to the Managed Plan Agreement, the Privacy Policy, the Terms and the Listing Accuracy Policy, in place and without a bump. Those four have no acceptance at their current version in production. The Vendor Terms items were held that day and landed in 1.2 the next (see November 7, 2026 below). The bracketed read-receipt sentence in 11.16 was dropped: **AECI-1616** found the read record is internal only. New promises with no code yet: the 90-day deletion of a claim's IP address and browser (**AECI-1636**), and the email to account holders and click-to-accept of a rights-reducing change (**AECI-1637**). Both are on the gate list above.

On November 7, 2026 **AECI-1363** bumped the Vendor Terms to **1.2** and archived 1.1 unchanged at `/legal/vendor-terms/v1.1`. The reason is the rule in `docs/LEGAL_IMPACT_REVIEW.md` §2: production holds one Vendor Terms 1.1 acceptance, a claim from November 5, 2026, so no further edit could change 1.1 in place. 1.2 carries the held items 10.3 (business-day windows), 10.5 (asset removal within 14 days, caches included, a sourced logo removed on objection), 10.6 (the lost-profits exclusion in the bold cap block), the Vendor Terms half of 11.2 (IP address and browser deleted 90 days after acceptance), 11.12, 11.13 (exclusive courts, venue objection waived), 11.17 (bold jury waiver) and the Vendor Terms part of 11.19. The claim box's short form now credits the Vendor Terms for the exclusion, and the server stamps 1.2 (`LEGAL_AGREEMENT_CURRENT_VERSIONS`). The same day, in place and without a bump, the Terms took item 11.18 (a bold $100 cap on our liability to readers) and their part of 11.19, the Managed Plan Agreement took its part of 11.19 (a per-product cap base with a site-wide fallback), and the Privacy Policy now says a thread read record is deleted with the account (branch-2 review ruling 1). Item 11.19 replaces "This limit covers our liability only" in all three with counsel's one-directional wording (Q1 follow-up, November 7, 2026). The read-receipt sharing sentence is not added: AECI-1616 found the other company cannot see read state.

On November 9, 2026, still inside the unaccepted 1.2 draft, **AECI-1639** added the company's legal name to the owner-seat powers under "Seats and revocation", and **AECI-1649** dropped "your role" from the claim form's fields in the Vendor Terms' "Personal data" and the Privacy Policy's "Vendor claims and seats". The 1.1 change-history line records the one claim accepted under 1.1. The checkout's cap short form now names the per-product base (`MANAGED_PLAN_CAP_SHORT_FORM` and the Pay by card panel). The AECI-1649 code must not merge before this text.

On November 9, 2026 **AECI-1654** added one sentence to the Privacy Policy's "How we share data", after the processors paragraph (text item 11.20): vendor logos load from Brandfetch, which receives the visitor's IP address and browser details. Brandfetch is an independent controller for those logs, not our processor (ruling on AECI-310), so it is not in the processors list. It went into the v1.1 draft in place, without a bump, because the Privacy Policy is never accepted by a click. Counsel should check it with AECI-308.

On November 9, 2026 **AECI-1594** named the "Debugging record" in the Privacy Policy's "What we collect" and "Retention": Cloudflare Workers traces and our own log lines, kept 7 days, for every request including DNT and GPC, with link parameters removed (`redact_query_string`) and no IP address or cookies (`invocation_logs: false` in every `wrangler.jsonc` observability block). It also allows a fuller record for up to 72 hours at about 1 request in 10, which holds the IP address and full URL, with each on and off recorded (Chris's ruling of the same day, built by AECI-1656). The same change limits the "no identifiers" bullets under "Do Not Track, Global Privacy Control, and operational telemetry" to the error and performance reports sent from the browser, and adds a paragraph there pointing at the debugging record. It went into the v1.1 draft in place, without a bump. Counsel should check it with AECI-308.

On November 9, 2026 **AECI-1363** applied legal branch 4 (change list section 12, the second Rocket Copilot pass) to all six drafts in place, without a bump. Production holds no acceptance of Vendor Terms 1.2 and none of the Managed Plan Agreement, so 1.2 and 1.1 change in place. The items are drafting fixes: the agreement's own liability and disputes sections govern claims under it, a false-claim finding is defined, both agreements give a postal notice address, the confidentiality carve-out names a written duty in all three contracts, the Terms name bulk automated extraction and urgent court relief, the Privacy Policy no longer promises more than the law requires and says what the privacy signals do not switch off, the Review Guidelines stop adjudicating private contracts, and the Listing Accuracy Policy splits trademark from copyright logo complaints and fixes when we give our view on a protest: after the owner's reply or its 14 days, sooner only if the owner says it will not reply or the value causes harm that cannot wait, and an early view says which (Chris's wording of item 12.5, November 9, 2026, which keeps the §11b.12 early-decision ruling). Item 12.17 (ruling 14) opens claim, edit and contest of a connector-delivered integration to every owner, not only one holding a Managed subscription. That text was ahead of the code. **AECI-1663** built it on November 10, 2026, with no text change, so it is off the gate list.

On November 10, 2026 **AECI-1615** built the grant acceptance the Managed Plan Agreement 1.1 already describes (counsel Q5). A subscription AECi grants now waits until an owner seat ticks the box on the Billing tab, or until AECi records a signed deal that names the agreement by version and date. The portal acceptance records the IP address and browser, as a claim does. So two Privacy Policy sentences changed in the v1.1 draft, in place and without a bump: the "Agreement acceptance records" bullet under "What we collect" and the same bullet under "Retention". The Managed Plan Agreement needed no change. Once this merges, AECI-1615 no longer holds the effective date. Counsel should check the two sentences with AECI-308.

On November 11, 2026 counsel's Q42 answer added **AECI-1677** to the list of issues that must ship before any effective date. Every Vendor Terms acceptance so far was made against a draft marked "not yet in force", so the 30-day change email cannot move those vendors to the final version. An owner seat accepts the in-force version on a portal screen at next sign-in. No text changed.

On November 11, 2026 **AECI-1619** rewrote one sentence of the Managed Plan Agreement's "What a subscription is and does", in place in the v1.1 draft, without a bump. "At a minimum, Managed gives…" now names each core inclusion: the Managed fields, "How teams use it", the trades, audiences and phases, the integrations-page and API docs links, confirmed data flows and the search-engine notice, with the limit that a notice does not decide crawling, indexing or ranking. Review replies and seats for colleagues follow "As on every plan", because Free has them too (legal agent review, November 12, 2026). The change-history line for 1.1 says so. The edit changes the file's hash in `LEGAL_AGREEMENT_TEXT_SHA256.managed_plan['1.1']`, which a grant acceptance stores. It is safe only while production holds no `managed_plan` 1.1 acceptance of any source. A read of the production database on November 12, 2026 found none: it holds Vendor Terms acceptances only (five at 1.0, one at 1.1, two at 1.2). Check again before merge. If any exist by then, the edit becomes version 1.2 and 1.1 is archived unchanged. Counsel review of the sentence is pending on **AECI-1363**.

On November 12, 2026 **AECI-1363** applied legal branch 5 (change list section 13: counsel's Q38, Q39 and Q42 answers and Chris's rulings 17, 18, 20 and 25). Production held two Vendor Terms 1.2 acceptances, both claims from November 11, 2026, so the rule in `docs/LEGAL_IMPACT_REVIEW.md` §2 bumped the Vendor Terms to **1.3** and archived 1.2 unchanged at `/legal/vendor-terms/v1.2`. The server now stamps 1.3 (`LEGAL_AGREEMENT_CURRENT_VERSIONS`). The Terms, the Privacy Policy, the Managed Plan Agreement and the Listing Accuracy Policy changed in place, without a bump, because none has an acceptance at its current version. The Managed Plan Agreement's text hash in `LEGAL_AGREEMENT_TEXT_SHA256` is regenerated for the same reason. The items: the Terms' copyright section promises to notify the poster, takes the counter-notice consent to the sender's own district, restores content between 10 and 14 business days after a counter-notice, and keeps a log of every notice. A copyright notice about a logo is accepted. An acceptance record holds the signer's name and title and the company's legal name, and keeps them after account deletion. Every liability clause says it limits only what we can owe. The jury waiver is labelled. A refund deduction is credited against what the vendor owes for the same breach. The Managed Plan Agreement's own refund and suspension sections govern claims under it. A rights-reducing Vendor Terms change applies to a company only after an owner seat accepts it in the portal. Two items were ahead of the code. Item 13.3 promises the notice log, which **AECI-1665** built on November 17, 2026 (see below). Item 13.12 promises the portal acceptance of a rights-reducing change, which **AECI-1677** built on November 12, 2026. Both are off the gate list.

On November 13, 2026 **AECI-1712** added two sentences to the Privacy Policy's "Our own visit count" paragraph, after the tally sentences: "If your browser sends neither signal, our record of your visit also notes whether our page script ran and whether the page was scrolled, clicked or typed in, as a yes or no only, never which key or what was clicked. We do not collect this for visitors in the European Economic Area, the United Kingdom or Switzerland." It went into the v1.1 draft in place, without a bump, because that draft has never taken effect. Chris approved the wording the same day on AECI-1659. Counsel answered the design as Q37 and Q43 (`docs/LEGAL_COUNSEL_RECORD.md`). The final wording differs from the Q43 wording in two places. It attaches to "our record of your visit", not to "the tally", and it adds the regional hold of ruling 21. Counsel should check it with AECI-308. The capture code, AECI-1713 and AECI-1714, stays off in production until 1.1 is in force. Version 1.2, the first version in force, took effect at 12:00 UTC on December 16, 2026. On December 17, 2026 at 05:56 UTC, **AECI-1715** turned production capture on (`fcaab679`). No text changed.

**The copyright notice log is built (AECI-1665, November 17, 2026), with a Privacy Policy text change, so it is off the gate list.** It makes text item 13.3 true: the Terms' "Copyright complaints" says "we keep a log of every notice and counter-notice we receive". The log is the `dmca_notices` table (`docs/DATABASE_SCHEMA.md` §8.14), worked on `/admin/dmca`. It computes the restore window from the counter-notice's received date, business day 10 to business day 14. It counts each account's takedowns for the repeat-infringer review on `/admin/users/:id`. The operator steps are in `docs/runbooks/legal.md` "Copyright notice or counter-notice". The log is new personal data, kept after account deletion, so the Privacy Policy changed in the v1.1 draft, in place and without a bump, because that draft has never taken effect. "What we collect" gains a "Copyright notices" bullet. "Retention" keeps notices and counter-notices for three years after the matter closes, even after account deletion. "Deletion" lists them as kept. The account deletion screen names them too. Counsel confirmed the three years on 2026-11-19 and the wording was revised to the answer (`docs/LEGAL_COUNSEL_RECORD.md` Q64 and Q65). The deletion that ends the three years is built (**AECI-1905**): the legal retention prune deletes a notice and its counter-notices together three years after the last of them closed, unless a litigation hold covers them. No record can fall due before late 2029.

**The legal retention prune is built (AECI-1638, November 17, 2026), with a Privacy Policy text change, so it is off the gate list.** Ruling 23 made AECI-1638 a gate before any effective date, but it was never added to the November 5 list above. It is recorded here instead. The prune makes the two retention periods in the Privacy Policy's "Retention" true. Audit records go four years after the action. Agreement acceptance records go six years after the vendor account ends, or five years after a granted subscription ends, if later. It runs nightly from the 03:00 tick (`apps/api/src/lib/legal-retention-prune.ts`, ADR 0058). A litigation hold placed on `/admin/legal` stops deletion of the records it covers: since AECI-1970 (November 19, 2026, ruling 55), a vendor hold keeps that vendor's audit and acceptance records while other records go on schedule, and a global hold keeps everything. Two bullets changed in the v1.1 draft, in place and without a bump, because that draft has never taken effect. The "Agreement acceptance records" bullet gains "or longer while a legal hold requires it". The "Audit record for abuse prevention" bullet gains two sentences, after the legal agent's review: "We pause this deletion while we are under a legal duty to preserve records, for example after receiving legal process." and "Three kinds of audit record are kept longer, for as long as the acceptance record they belong to: the record that an agreement was accepted, the record that the Terms of Service were accepted, and the record that an account was deleted, which dates the start of the six-year period." The change history line says so. Counsel has not been asked about the hold wording or the kept-longer sentence. The question is open in `docs/LEGAL_COUNSEL_RECORD.md`. The Terms of Service acceptance record was not pruned at first. AECI-1718 (November 19, 2026) added its prune: six years after the account's `account.deleted` audit row, with no text change, because the Privacy Policy already promises that period.

On November 18, 2026 **AECI-1914** gave every agreement acceptance record an end, under Chris's rulings 48 and 50. Before it, the prune kept forever a record with no company linked, such as the acceptance of a claim that was never approved, and a record whose company was deleted from the site. That broke the Privacy Policy's retention promise. Three clauses changed in the v1.1 draft, in place and without a bump, because that draft has never taken effect. The "Agreement acceptance records" bullet under "Retention" gains, after "even if you delete your account.": "If a claim is never approved, we keep its acceptance record for six years after the claim is closed. Where a record has no such date, we keep it for six years after the latest date we hold for it." The "Audit record for abuse prevention" bullet now reads "Four kinds of audit record are kept longer, for as long as the acceptance record they belong to: the record that an agreement was accepted, the record that the Terms of Service were accepted, the record that an account was deleted, which dates the start of the six-year period, and the record that a company was deleted from the site, which dates the six-year period when the company's record is gone." The change history line for 1.1 gains a clause that says so. The "Deletion" section and the `/account` deletion screen still hold: they say the agreement record is kept, and they name no period. Counsel has not been asked about these sentences yet. The question is open in `docs/LEGAL_COUNSEL_RECORD.md`.

On November 26, 2026 **AECI-1971** applied the fallback of Chris's ruling 60 (counsel's Q66), in a wider form Chris approved after the legal agent's review. Before it, an audit record of an acceptance that no longer existed, or that named none, was kept forever. The prune now deletes it four years after the action. The "Audit record for abuse prevention" bullet under "Retention" changed in the v1.1 draft, in place and without a bump, because that draft has never taken effect. It read: "Four kinds of audit record are kept longer, for as long as the acceptance record they belong to: the record that an agreement was accepted, the record that the Terms of Service were accepted, the record that an account was deleted, which dates the start of the six-year period, and the record that a company was deleted from the site, which dates the six-year period when the company's record is gone." It now reads: "Four kinds of audit record are kept longer, for as long as the record they belong to: an agreement acceptance, a Terms of Service acceptance or a granted subscription. If there is no such record, they are kept for four years. The four kinds are the record that an agreement was accepted, the record that the Terms of Service were accepted, the record that an account was deleted, which dates the start of the six-year period, and the record that a company was deleted from the site, which dates the six-year period when the company's record is gone." It replaces ruling 60's clause "or for four years if there is no acceptance record". The grant is named because a deleted company's record is kept while a granted subscription never accepted still names the company. The change history line for 1.1 gains: "After a review of audit records with no acceptance record: keeps them for four years, and names the granted subscription and the Terms of Service acceptance among the records they belong to." Counsel has not seen the widened sentence. It is a confirm item in `docs/LEGAL_COUNSEL_RECORD.md`'s open items.

On November 24, 2026 **AECI-2038** took confirmed data flows out of the Managed Plan Agreement's "At a minimum, Managed gives…" sentence, in place in the v1.1 draft, without a bump. Chris ruled that confirming data flows is accuracy, not promotion, so every plan has it (ruling 5 on epic AECI-2035, no counsel question). The sentence now names the Managed fields, "How teams use it", the trades, audiences and phases, the integrations-page and API docs links and the search-engine notice. Confirming which data each integration moves joins review replies and seats under "As on every plan". The change-history line for 1.1 says so. The edit changes `LEGAL_AGREEMENT_TEXT_SHA256.managed_plan['1.1']`, which is regenerated in the same change. It is safe only while production holds no `managed_plan` 1.1 acceptance. The epic recorded none on November 24, 2026. Check again before merge. If one exists by then, the edit becomes version 1.2 and 1.1 is archived unchanged. The same change bumped the Plans page to 1.2, because its comparison table and cards moved the item to Free. It also edited the provisional ranking page 1.2 in place: "A vendor on a paid plan can add data to its own integrations" now reads "on any plan". Counsel has not seen these sentences.

On November 24, 2026 **AECI-2044** added one paragraph to the Managed Plan Agreement's "What a subscription is and does", in place in the v1.1 draft, without a bump. It says which products can hold a subscription: an application, a product that is both an application and a connector, or a Sync Service, and never an integration platform or an unclassified connector. A subscription already on a product stays. It also says what Managed gives a Sync Service, which is not one of the two products in the integrations it delivers: its own product's Managed fields and the search-engine notice. Claiming and editing those integrations is the same on every plan. Chris ruled it (ruling 6 on epic AECI-2035, a `decision`, final). The change-history line for 1.1 says so. The edit changes `LEGAL_AGREEMENT_TEXT_SHA256.managed_plan['1.1']`, regenerated in the same change. It is safe only while production holds no `managed_plan` 1.1 acceptance. The epic recorded none on November 24, 2026. Check again before merge. If one exists by then, the edit becomes version 1.2 and 1.1 is archived unchanged. The same change bumped the Plans page to 1.3, with a new "Which products can hold a subscription" section. The help page "For connector vendors" still says a vendor whose products are all connectors is not invoiced for a seat, which stays true: the seat is free, and a Sync Service pays only if it chooses Managed. Counsel has not seen these sentences.

On November 24, 2026 **AECI-2043** edited the provisional ranking page 1.2 in place again, with its archive copy, without a bump and without a date change, as Chris ruled for this epic. A new section, "A pair page", states the card order: integrations A to Z by name in two runs, those recorded under the connector that delivers them second, then Sync Service cards A to Z by the company that offers each one (ruling 14 on epic AECI-2035). The 1.2 line under `## Versions` names it. The same change added a factual line to every Sync Service card on a pair page, "Offered by {vendor}. Not offered or endorsed by {A} or {B}." (ruling 12). It changes no `/legal` page: the Terms of Service already say we are "not affiliated with, endorsed by, or acting on behalf of the vendors we list", and the line applies that to the endpoint vendors. Counsel has not seen these sentences.

On November 24, 2026 **AECI-1662** edited the provisional ranking page 1.2 in place again, with its archive copy, without a bump and without a date change, as for AECI-2037, AECI-2038 and AECI-2043. "What does not count" gains one bullet: "Whether a connector is an integration platform or a Sync Service, which you can filter by in search and in the lists." The change added a "Connector type" filter to `/search`, `/products` and the browse pages. It filters and orders nothing, and the kind is set by AECi, never bought. The 1.2 line under `## Versions` is unchanged. No `/legal` page changes. Counsel has not seen the sentence.

On November 24, 2026 **AECI-2042** edited the Listing Accuracy Policy 1.0 draft in place, without a bump, because it has never taken effect. Chris ruled the change a `decision` the same day (rulings 8 to 10 on epic AECI-2035, and the ruling on AECI-2042 that a removal takes effect when it is sent), with no counsel question. A new subsection under "Contesting an integration detail", "Integrations a Sync Service delivers", states three rights for a vendor at one end of such an integration: remove it from its product, at once and without our review, with only that vendor able to withdraw it and us able to end it only for an account that should not have had access; report that it is not offered, which we decide, the integration staying listed while we check; and report one wrong data flow, which the Sync Service decides, with our review of a decline being advice. It keeps the section's three sentences true: each report is accepted, declined or withdrawn, the decider is fixed when it is sent, and an open report is not shown. "We will not remove an accurate listing simply because a vendor asks us to" gains one sentence naming this exception. "Who maintains an integration" gains one sentence after "the owner may restore it": the owner cannot restore it while a vendor's removal of it from its product stands. `last_updated` is November 24, 2026, and the change-history line says so. Claims record `listing_accuracy_version` 1.0 (`LEGAL_POLICY_CURRENT_VERSIONS`), so check before merge that no Vendor Terms acceptance in force carries it. If one does, the edit becomes version 1.1 and 1.0 is archived unchanged. Counsel has not seen these sentences.

On November 24, 2026 **AECI-2046** edited the provisional ranking page 1.2 in place again, with its archive copy, without a bump and without a date change, as for the changes above. "A product page" gains one bullet: "What it syncs", on a Sync Service's own page, lists the types of data its integrations move, A to Z by name, and the count beside each one does not change the order (ruling 15 on epic AECI-2035). The same change shows three facts AECi records on a Sync Service's page, marked "Recorded by AEC Integrations on {date}" with a Source link, so the Terms of Service sentence "Where we write or correct text on a listing a vendor maintains, that text is marked as ours, with its source and date" stays true. No `/legal` page changes. Counsel has not seen these sentences.

On November 24, 2026 the **public QA pass on epic AECI-2035** edited the provisional ranking page 1.2 in place again, with its archive copy, without a bump and without a date change, as for the changes above. Two wheel sentences in "A product page" were false once a connector's hero wheel shows the products its pairs reach: "A product with no integration of its own has no wheel" and "On a connector's own page, the wheel leaves out the pairs it powers between other products". They now say that a connector's wheel shows every product at either end of an integration it powers or delivers, the same set as its "Connects N products" line, on one slide, A to Z by product name, one dot per product; that a hybrid shows its own integrations first; and that the wheel counts products. The order rule is the one the wheel already used. No plan input is read. The 1.2 line under `## Versions` is unchanged. No `/legal` page changes. Counsel has not seen these sentences.

On November 25, 2026 the legal agent read the eight **AECI-2035** edits to the provisional ranking page 1.2 and found none needs counsel. Production still served 1.1 that day, so 1.2 stays edited in place. Its wording fixes were applied to the page and its archive copy: a dot on a connector's page stands for a product, the hybrid sentence is split in two, the pair page order is stated as three groups, the connector-kind bullet under "What does not count" says the kind does set the pair page order, and the Versions line names what a Sync Service's page lists. Two things stay open. Chris has not ruled on Sync Service integrations being the last group on a pair page. Ruling 65's replacement for "It changes what a page says, never where it appears" is not yet in 1.2 and must be before 1.2 is published. It was folded into 1.2 on November 26, 2026 (AECI-2230, item 14.8). Re-check on merge day that production still serves 1.1, and set the date to the day 1.2 reaches production.

On November 25, 2026 the legal agent read the four documents **AECI-2035** changed: the Listing Accuracy Policy, `/methodology`, the Managed Plan Agreement and the Plans page. Its wording fixes were applied the same day. No change was sent to counsel.

- **Listing Accuracy Policy 1.0, in place, without a bump**, because it has never taken effect. "We may end a removal only where it was sent from an account that should not have had access to that product" now also names the vendor's claim to that product ending or being suspended, and the law requiring it. A confirmed "not offered" report takes the integration off the public site "within five business days", the period and business-day definition "Requesting a correction" already uses. On a pair AECi holds, that is the operator's retraction in the review app, so the five days are a manual deadline (`docs/runbooks/catalog.md`). The "One data flow" bullet now says a correction request still applies to a data flow (counsel Q21), and that on an integration the Sync Service has claimed we act by taking the integration off the public site. That is the only step the code allows: no admin path corrects or hides a single flow on a claimed Sync Service pair (`admin-field-overrides.ts` and `admin-field-hides.ts` cover no flows). "We will not remove an accurate listing simply because a vendor asks us to" already names the Sync Service removal as its one exception, so it is unchanged. `last_updated` is November 25, 2026, and the change-history line says so.
- **`/methodology` and the help pages, in place.** The agreement-label row now says the Sync Service "built and runs the integration". It no longer says it "runs both sides", because it does not run the two products at the ends. The same fix reached the agreement states help page, "For connector vendors", the pair page provenance line (`@@pair.claim.provenance.closing.ownerConfirmed.runs`) and the owner's flows panel (`@@vendor.ownedFlows.intro.claimed.runs`). The three policy changes above are mirrored in `/methodology`, "Requesting changes and appeals", "For connector vendors" and "Owning an integration".
- **Managed Plan Agreement 1.1, in place, without a bump.** "A subscription already assigned to a product stays on it until it ends" now reads "A subscription already assigned to a product stays on it, and renews there as before, until you release it at renewal or it ends." The legal agent proposed "It does not renew on that product". That would be false: the Stripe webhook and the daily reconcile renew it on the product, and only the release-at-renewal flag moves it (`STAGE_2_PAID_TIERS_SPEC.md` §13.14). The text does not promise that we never reclassify a subscribed product, because a promote that changes `product_role` is not refused. `LEGAL_AGREEMENT_TEXT_SHA256.managed_plan['1.1']` is regenerated. It is safe only while production holds no `managed_plan` 1.1 acceptance. Check again before merge.
- **Plans page bumped to 1.4**, with the same sentence. "Every content change bumps. There is no draft window." (above) has no exception for a version that never reached production, so 1.2 and 1.3 stay as recorded and 1.4 is new. The snapshot `v1.4.md` and `PLANS_PAGE_SHA256['1.4']` are added.
- **One question is recommended for counsel before any effective date, not yet asked.** A vendor at one end of a Sync Service integration can take a third company's truthful listing off the site with no review by us. Is that removal right safe for us to grant, and does it need limits or a statement of reasons? It is proposed as Q73. It is not yet in `docs/LEGAL_COUNSEL_RECORD.md`, and Chris decides whether to send it.

On November 26, 2026 **AECI-2192** edited the Listing Accuracy Policy 1.0 draft in place again, without a bump, because it has never taken effect. Counsel answered Q73 and Q74 the same day, and Chris ruled the change a `decision` as ruling 66 (`docs/LEGAL_COUNSEL_RECORD.md` on the legal agent's branch). `last_updated` is November 26, 2026, and the change-history line says so. The legal agent read the final text on November 26, 2026, and found it matches ruling 66. Its changes, listed in the last bullet below, were applied in place the same day. Nothing went back to counsel.

- **Counsel's three disclosures.** "Where listing data comes from" gains two sentences after "A listing is a factual catalog entry": whether we list something is at our discretion, we may withdraw a listing, and a listing gives no one a right to stay visible. It sits there, not under Sync Services, because it is true of every listing and that is where the policy says what a listing is. It agrees with the Terms of Service, "We are under no obligation to list, or to continue listing, any product, vendor, or integration", so the Terms are unchanged. The other two open "Integrations a Sync Service delivers", before the rights: the vendor of a product at one end may remove the integration from its product even when the listing is accurate, and we do not guarantee that an integration a third company delivers stays listed. Counsel's "no guarantee of neutrality" is not adopted, because the site's promise is that it is independent. No user-facing text says "neutral".
- **The removal bullet.** "We do not review a removal." is gone. It now says the vendor must choose its reason from a fixed list, that we record the reason and the time, that a removal takes effect when the vendor sends it and we do not check it first, that the public site shows nothing about it, and that the Sync Service is told at once with the reason and how to object. "We may end a removal only where…" moves out of the bullet.
- **A new paragraph on objections**, after "Each report is accepted, declined or withdrawn". We look at an objection after the removal has taken effect, on the three grounds of ruling 66, with its example. We do not decide whether the vendor should support the integration. We may also end a removal where the vendor's claim ends or is suspended, or the law requires it. We tell both vendors why. Since the legal agent's read, we also answer an objection within five business days of receiving it, as the last bullet below says.
- **"We will not remove an accurate listing simply because a vendor asks us to"** keeps its one-exception sentence, now saying the vendor can remove it "even when the listing is accurate".
- **Mirrored in place, with `last_updated`:** `/methodology` "When a product's vendor objects to a Sync Service integration" (and its "We will not remove an accurate listing" sentence now names the exception), "Requesting changes and appeals", "For connector vendors" (a "Before you add one" note above the data rows, and "How to object"), and "Owning an integration".
- **The legal agent's read, applied on November 26, 2026.** "has three more rights" reads "has three rights". "the Sync Service decides the listing" ends "of that data flow". "On an integration the Sync Service has claimed, we do that by taking the integration off the public site" now says why: the Sync Service maintains its data flows and we cannot change one, so we take the integration off the public site. The code still allows only that step. No admin path corrects or hides one flow on a claimed Sync Service pair, and the only tool is retiring the whole integration (AECI-2139 is the follow-up). The objection paragraph gains "We answer an objection within five business days of receiving it." The business-day definition under "Requesting a correction" covers it. The operator owns the deadline (`docs/runbooks/listing-submissions.md` §6c), and `/admin/contests` shows each open objection's answer-by date and marks it overdue. The removal's reason list drops "It is not offered for our product", because it states that the integration does not exist and the "Not offered" report covers that. "We ended our relationship with this company" reads "We no longer work with this company". The Sync Service now reads the reason as the vendor's statement: "{vendor} gave this reason". The same edits are mirrored in the four pages above and the portal.

On November 26, 2026 **AECI-2139** edited the Listing Accuracy Policy 1.0 draft in place again, without a bump, because it has never taken effect. Chris ruled it the same day: edit in place, with a public caption and an admin lift. Before it, "One data flow" said that on a claimed Sync Service integration we cannot change one flow, so we take the whole integration off the site. That stopped being true when AECi gained a way to correct one flow (`POST /api/admin/flows/:claimId/correction`). The sentence now reads: "On an integration the Sync Service has claimed, if a public source we can verify shows the data flow is wrong, we correct it or remove it from the public site within five business days. The rest of the integration stays listed. We tell the Sync Service why, and it cannot undo the correction." The five business days are the ones "Requesting a correction" already promises, with its definition of business days. The operator owns that deadline. The pair page says so in "About this listing": "A data flow: Removed by AEC Integrations on {date}" or "Corrected by…", with the source, so "A correction we make ourselves is marked as ours, with its source and date" stays true. `last_updated` is unchanged at November 26, 2026, and the change-history line says so.

- **Mirrored in place:** `/methodology` "When a product's vendor objects to a Sync Service integration", "Requesting changes and appeals" and "For connector vendors" (which also names Messages and the support address). Each already carried `last_updated` November 26, 2026.
- **Counsel has not seen the sentence.** It narrows what we do, from taking a whole integration down to correcting one flow, and keeps the five-day promise. It should be read by counsel with the rest of the 1.0 draft before an effective date is set.

On December 1, 2026 **AECI-2312** bumped the Listing Accuracy Policy to **1.1** and archived 1.0 unchanged at `/legal/listing-accuracy/v1.0`. Production held three Vendor Terms 1.3 claims from November 30, 2026 that record `listing_accuracy_version` 1.0, so by `docs/LEGAL_IMPACT_REVIEW.md` §2 and the AECI-2042 note above, 1.0 could not change in place. `LEGAL_POLICY_CURRENT_VERSIONS.listing_accuracy` is 1.1, `LEGAL_POLICY_KNOWN_VERSIONS` keeps 1.0 for those claims, and `LEGAL_CURRENT_VERSIONS` and `LEGAL_ARCHIVES` (superseded December 1, 2026) match. The policy has no text hash. No change email is owed: it goes out when a dated version is published (ruling 54), and 1.1 is an undated draft. Chris ruled the wording the same day as ruling 70 (`docs/LEGAL_COUNSEL_RECORD.md`), verdict `text`, with no counsel question:

- **"Where listing data comes from."** "We do not sell listings or ranking position" is now "We do not sell listings." followed by ruling 65's two sentences (item 14.8), copied from the Vendor Terms. "Inclusion does not imply any relationship with, or endorsement by, the vendor" is now "A listing is not an endorsement of the product by us, or of us by the vendor. Some vendors have claimed their listing or pay for a plan. The [Plans](/docs/vendors/plans) page says what a plan includes." `/methodology` "What we list, and why" dropped the same denial for the same three sentences, `last_updated` December 1, 2026.
- **The opening** adds "For a company that has claimed a listing, this policy, as numbered and dated on this page, is part of its [Vendor Terms](/legal/vendor-terms).", matching the Vendor Terms' incorporation clause.
- **"Requesting a correction" is unchanged (option C).** Chris ruled the timetable should cover every listing, but the value hide refused a record no vendor holds (`FIELD_HIDE_NOT_VENDOR_HELD`), so the two-day hide and five-day decision did not reach values AECi maintains. The widening waited for **AECI-2315**, which builds that hide, and code and text merge together there. *Done December 1, 2026 (AECI-2315), below.*
- **Counsel has not seen** the relationship sentences or the incorporation sentence. They are on the sign-off brief (AECI-1363), with the policy's copy of ruling 65. `last_updated` is December 1, 2026, and the 1.1 change-history line says so in one clause.

On November 26, 2026 **AECI-2208** edited the Privacy Policy 1.1 draft in place, without a bump, because it has never taken effect. `/welcome` now asks "How did you find AEC Integrations?" (Chris's ruling of November 26, 2026, reversing the October 29 scope). The "About you (optional)" bullet in "What we collect" lists the question, its optional follow-up box and the purpose. The "Contact details you give us" bullet says the About you questions ask it too, that the answer is kept with the other About you answers, and that the audit record keeps the choice but never the typed text. Chris then ruled twice the same day (rulings on AECI-2208). Ruling 1 keeps the channel in the `profile.updated` audit row, which survives account deletion. That changed the promise in "Retention" that About you answers "are deleted when you delete your account", so it is a `decision`, and his ruling is the decision. The "About you answers" bullet now names the one exception: the audit record keeps the choice, not the typed text, for the audit record's own period. Ruling 2 shows the question on `/account`, so "You can change or clear any answer on your account page" stays true with no exception. `last_updated` is November 26, 2026, and the change-history line says so. Counsel review is pending with the rest of the 1.1 draft. It is recorded on AECI-2208.

On December 1, 2026 **AECI-2236** title-cased the agreement's name, "Managed plan agreement" to "Managed Plan Agreement", in place and without a bump, in two drafts that have never taken effect: the Terms of Service 1.1 (1 place) and the Privacy Policy 1.1 (2). No promise changed, and `last_updated` is December 1, 2026 on both. **Vendor Terms 1.3 keeps the lower case for now.** Production held three acceptances of 1.3 (claims of November 30, 2026), so the §2 rule forbids an in-place edit, and Chris ruled that a casing change does not justify a bump. The 8 mentions in `vendor-terms.md` are recased in the next Vendor Terms version made for a substantive change (AECI-2311). **Finished in Vendor Terms 1.4 (AECI-2319, December 1, 2026).** Chris ruled the same day that the recase rides the 1.4 bump made for the Change history trim. 1.4 says "Managed Plan Agreement" in all 10 places in its body that name the document (AECI-2311 counted 8 places by section, "General terms" once though it names the document four times, plus the 1.3 Change history line, which the trim removes). The archived 1.3 keeps the lower case. Also left as they are: the archived versions, which are frozen; the box sentence "I have read and accept the Managed plan agreement.", in `managed-plan-agreement.md`, on Stripe's page and on the pending-grant card, because the contract quotes it word for word; and the Plans page's one mention, because every Plans content change bumps its version.

On December 1, 2026 **AECI-2315** edited the Listing Accuracy Policy 1.1 draft in place, without a bump. A production read the same day found no `agreement_acceptances` or `request_confirmations` row that records `listing_accuracy_version` 1.1. Three acceptances and two confirmations record 1.0, which stays archived unchanged. The policy has no text hash, so no acceptance stamp changes and nobody re-accepts. `last_updated` stays December 1, 2026, and no effective date is set. All six documents take their first effective date on one day (ruling 74). Four changes:

- **"Requesting a correction" covers every listing (ruling 70, applied).** The value hide now works on a record AECi holds, with the same received date, "Hide by" and "Decide by" clocks and overdue check (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.7). The timetable sentences moved, unchanged, into a paragraph that opens "This timetable applies to every listing, whether a vendor maintains it or we do." Two adjustments were needed to move them. ", or the vendor does," left the general sentence, and the vendor paragraph says "Within those five business days, we correct it, or the vendor does." The record-keeping clause became its own sentence, "We keep a record of…". The vendor paragraph keeps only what is specific to it: we ask the vendor, our correction is marked as ours, we tell the vendor, and the vendor can dispute it. "We aim to respond promptly." stays, because it contradicts nothing.
- **"Separately," (ruling 75).** It opens the "we may correct" sentence in "Asking us to review an owner's decision" and the matching sentence in "One data flow". No other word changed.
- **The draft notice (ruling 73).** It reads "Draft. This document is a draft and is not yet in force. It takes effect on its published effective date." The other five pages keep their own notices.
- **The sign-off fields (ruling 73).** `counsel_approved_by` reads "not approved; final attorney read waived by Chris Walton (ruling 73)" and `counsel_approved_on` "not approved; waived December 1, 2026". No code or page renders them.

Counsel approved the two-day and five-day periods on November 5, 2026 (Q21 follow-up). The widening needs no counsel question. Chris declined the co-pilot's suggestion to state on each listing whether its vendor pays (ruling 76).

On December 1, 2026 **AECI-2313** cut the drafting narrative from the Change history of four pages, in place and without a bump, under Chris's ruling 71 (`docs/LEGAL_COUNSEL_RECORD.md`). The pages are the Terms of Service 1.1, the Privacy Policy 1.1, the Managed Plan Agreement 1.1 and the Listing Accuracy Policy 1.1. Each line now gives only the version, its status and, for a superseded version, its archive link and superseded date. The reason: the lines told the public what counsel advised, and a reader of a draft needs one line. No body text changed, and no promise changed. The Terms, the Privacy Policy and the Listing Accuracy Policy still keep "every version is listed under Change history at the end of this page, with a link to the full text of each earlier version". A production read the same day found no acceptance of any of the four at its current version, and no acceptance row of any source holding a `text_sha256`. `LEGAL_AGREEMENT_TEXT_SHA256.managed_plan['1.1']` is regenerated, and `last_updated` on the Managed Plan Agreement is December 1, 2026. The archived files under `versions/` are unchanged, so their own change histories keep the old lines.

- **Vendor Terms 1.3 and Review Guidelines 1.0 keep their narrative for now.** Production holds three Vendor Terms 1.3 claims of November 30, 2026, and the same three record Review Guidelines 1.0. So the §2 rule forbids an in-place edit, and Chris ruled that this change does not justify a bump, as for AECI-2236. Each is trimmed in its next version made for a substantive change (AECI-2311 for the Vendor Terms). `legal-versions.spec.ts` exempts each at that version only, so the exemption ends when the version changes. **Reversed the same day: AECI-2319 bumped both for the trim alone (see below), and the exemption is gone.**
- **The same read found three Vendor Terms 1.2 claims, not two.** The third is dated November 18, 2026, after 1.3 replaced 1.2 on November 12. The 1.2 line in `vendor-terms.md` still says "Two claims", and it stays until the Vendor Terms' next version. **1.4 drops the claim counts from every line, so the miscount is gone from the current page.** The archived 1.3 keeps it.
- **Facts the old lines held that no other record named.** The Terms 1.1 added 30 days' notice before a court action. The Privacy Policy 1.1 discloses the one-time vendor-program email and its opt-out, says when we read private messages, and says the visit count's vendor flag names no vendor. The Managed Plan Agreement 1.1 says what happens to subscriptions when a claim is given up, how sales tax is worked out, and that the vendor may have its own text removed for 30 days after Managed ends, and its liability section leaves fees and the vendor indemnity outside the cap. The full lines are kept below.
- **The removed lines, word for word:**
  - Terms of Service: **Version 1.1** (this version): draft, not yet in force. Covers messages to other companies. A plain-language pass named the vendor documents that also apply. After counsel's read: states who these terms bind, links the ranking page, marks vendor-maintained and operator-written text, makes the content license irrevocable and narrower, sets the disclaimer in capitals, and says identity is disclosed only under legal process. After counsel's second read: emails account holders before a material change and asks for acceptance of one that reduces rights, adds 30 days' notice before a court action, and makes the named courts exclusive. After a second drafting pass: bulk automated extraction needs our written permission, urgent court relief is not held up by the notice period, and the confidentiality carve-out names a written duty we owe you. After counsel's later answers: we promptly notify the person whose content we remove on a copyright notice, a counter-notice consents to the federal court for your own district, we restore content 10 to 14 business days after a counter-notice unless a court action is filed, we terminate repeat infringers and log every notice, and the liability section says it limits only what we can owe you. After counsel's batch 4 answers: our service providers may act for us under the content license, and the opening says search ranking is algorithmic. After counsel's answer on the ranking promise: the opening says payment never changes the order in which products are listed or returned in search, and that a paid plan lets a vendor edit more of its own listing, which can put a product on more category pages.
  - Privacy Policy: **Version 1.1** (this version): draft, not yet in force. Covers private messages to other companies. Discloses the one-time vendor-program email and its opt-out. A plain-language pass said how we announce a material change. After counsel's read: says identity is disclosed only under legal process with notice where permitted, and that a message body kept after deletion is retained under an exception. After counsel's second read: sets retention periods for acceptance and audit records, says when we read private messages, and announces a material change by email as well. Names the 7-day debugging record our network provider keeps and the fuller record we may turn on for up to 72 hours to investigate a fault, and limits the "no identifiers" statement to the error and performance reports sent from your browser. After a second drafting pass: says your local privacy rights apply and nothing here takes them away, that the visit count's vendor flag names no vendor, and that the browser privacy signals do not switch off the security and fault records. After counsel's later answers: an agreement acceptance record also holds your name, your title and the company's legal name, and is kept for five years after a granted subscription ends if that is later. After the sign-in acceptance of the Terms of Service was built: records, when you sign in, that you accepted the version of the Terms of Service then in force, keeps that record for six years after your account ends, and deletes its IP address and browser after 90 days. After the copyright notice log was built: says what a copyright notice or counter-notice holds, keeps it for three years after we close the matter, even after account deletion, and says a counter-notice is forwarded to the person who sent the notice, the one exception to disclosing identifying information only under legal process. Says that our record of a visit with no privacy signal also notes, as a yes or no, whether our page script ran and whether the page was used, outside the European Economic Area, the United Kingdom and Switzerland. After the retention prune was built: says an acceptance record is kept longer while a legal hold requires it, that deleting the audit record pauses while we are under a legal duty to preserve records, and that the audit record of an agreement acceptance, a Terms of Service acceptance or an account deletion is kept for as long as the acceptance record it belongs to. Later: says how long each single-use link in the request logs keeps working, including a seat invite, names the page that sent you, your approximate location and, for the waitlist, the campaign tags and network provider kept with a waitlist signup or feedback message, and says we keep a copy of information the law requires us to preserve, such as after legal process, for as long as that requirement lasts. After a review of acceptance records with no end date: keeps the acceptance record of a claim that is never approved for six years after the claim is closed, keeps a record with no such date for six years after the latest date we hold for it, and keeps the record that a company was deleted from the site for as long as the acceptance records it dates. After counsel's November 19, 2026 answers: says a counter-notice is forwarded whole and without further notice to you, and that the poster is told of a removal, names the three days, the decline, the acceptance or the company's deletion, that start the six years for an acceptance record with no vendor account, says a legal hold pauses audit deletion for every record while it is open, keeps a copyright notice longer while a claim, dispute or legal hold is pending, whether or not you have an account, and keeps a copy of information needed for an actual or reasonably anticipated legal claim. Says what is shown inside a vendor company: a claimant's details to the company's owners, seats to each other, acceptances to owners, and the sender's name on an invitation. Says the About you questions also ask how you found AEC Integrations, that you can change or clear that answer on your account page, and that the audit record keeps the choice you picked, but not what you typed, for its own retention period after your account is deleted. After a review of audit records with no acceptance record: keeps them for four years, and names the granted subscription and the Terms of Service acceptance among the records they belong to. Says you can also dismiss the notice that our legal documents are now in force, and that we remove its flag after that notice's period ends. After sign-in with Microsoft and LinkedIn was added: says what each provider shares, that we request nothing else, where the data is held, that it is deleted with the account except the record of your Terms of Service acceptance, how to remove our access, that a profile picture loads from the provider, and that the sign-in page remembers which sign-in option was last chosen.
  - Managed Plan Agreement: **Version 1.1** (this version): draft, not yet in force. When Managed ends, the fields stay the vendor's and we no longer update them. Annual renewal can be opted out of from the Stripe customer portal. Says what happens to subscriptions when a claim is given up, and how sales tax is worked out. Names the operator's legal entity. A charge we made in error is always reversed. After counsel's read: the liability cap has a floor and named carve-outs, a suspension precedes termination and the unused term is refunded less documented cost, the renewal notice goes out 45 days ahead, the 14-day refund covers renewals, a grant starts only on acceptance, and the vendor may have its own text removed for 30 days after Managed ends. After counsel's follow-up: a signed deal can accept it, the cure periods are business days in two stages, and disputes go only to the named courts with no jury. After a second drafting pass: this agreement's own liability and disputes sections govern claims under it, a false-claim finding is defined, written notices go to our postal address or support email, and the confidentiality carve-out names a written duty we owe you. After counsel's later answers: the liability section limits only what we can owe you, with fees and the vendor indemnity outside it, the jury trial waiver is labelled, a deduction from a refund is credited against what you owe for the same breach, and this agreement's own refund and suspension sections also govern claims under it. It lists what Managed includes at a minimum, and since November 24, 2026 confirming data flows is listed with what every plan includes, not with Managed. Since November 24, 2026 it also says which products can hold a subscription: a Sync Service can, an integration platform cannot. Since November 25, 2026 it says that a subscription already on a product keeps renewing there until it is released or ends. After the renewal build: a subscription added to an existing plan takes the version that plan's subscriptions carry, and monthly subscriptions keep renewing on their version until an owner seat accepts a new one. After counsel's answer on the ranking promise: the section on plans is now "Plans, listing order and reviews", and says payment never changes the order in which products are listed or returned in search, and that a paid plan lets a vendor edit more of its own listing, which can put a product on more category pages.
  - Listing Accuracy Policy: **Version 1.1** (this version): draft, not yet in force. On December 1, 2026: payment never changes the order of listings, some vendors claim their listing or pay for a plan, and for a company that has claimed a listing this policy is part of its Vendor Terms.
  - Listing Accuracy Policy: [Version 1.0](/legal/listing-accuracy/v1.0): draft, never in force. Three claims were accepted under it on November 30, 2026. Superseded December 1, 2026. A plain-language pass said that a correction request needs a public source. After counsel's read: says who the contest procedure binds, commits to hiding a contested value within two business days and correcting a verified error within five, and says what hiding a listing means. After counsel's follow-up: names how to send a correction, says hiding is not a finding, and defines business days. After a second drafting pass: an integration delivered through a connector can be claimed, edited and contested by its owner on any plan, we give our view on a protest after the owner's reply or its 14 days, sooner only in two named cases that our view states, and a trademark objection to a logo is handled here while a copyright complaint goes through the Terms. After counsel's later answers: we accept a copyright notice about a logo as well. On November 24, 2026: on an integration a Sync Service delivers, a vendor at one end can remove it from its product, report that it is not offered, or report one wrong data flow. On November 25, 2026: we may also end a removal when the vendor's claim ends or is suspended or the law requires it, a confirmed not-offered report takes the integration off the site within five business days, and a correction request still applies to a data flow. On November 26, 2026, after counsel's answers: a listing is at our discretion and gives no right to stay visible, a product's vendor may remove an integration tied to its product even when it is accurate, and we do not guarantee that an integration a third company delivers stays listed. A removal still takes effect at once. The vendor must choose a fixed reason, which we record with the time, and the Sync Service is told at once with how to object. The public site shows nothing about a removal. We look at an objection on three grounds and answer it within five business days, and may also end a removal where the vendor's claim ends or is suspended or the law requires it. Later the same day: on an integration a Sync Service has claimed, a data flow a public source shows is wrong is corrected or removed within five business days, the rest of the integration stays listed, and the Sync Service is told why and cannot undo the correction.

On December 1, 2026 **AECI-2319** finished the AECI-2313 trim and closed AECI-2311. Chris reversed ruling 71's wait the same day: bump both remaining pages for the trim alone. Production held three Vendor Terms 1.3 claims of November 30, 2026, each recording Review Guidelines 1.0, so the §2 rule forbade an in-place edit of either.

- **Vendor Terms bumped to 1.4**, 1.3 archived unchanged at `/legal/vendor-terms/v1.3`. The Change history has one status line per version. The only body change is the AECI-2311 recase: "Managed plan agreement" is "Managed Plan Agreement" in the 10 places that name the document. `LEGAL_AGREEMENT_CURRENT_VERSIONS.vendor_terms` is 1.4. `LEGAL_AGREEMENT_KNOWN_VERSIONS` and `LEGAL_AGREEMENT_EFFECTIVE_ON` gain 1.4, dated `null` because it is an undated draft. `LEGAL_AGREEMENT_TEXT_SHA256.vendor_terms['1.4']` is new. The 1.3 hash is unchanged, because the archive is the same bytes. No acceptance row in production holds a `text_sha256`.
- **Review Guidelines bumped to 1.1**, 1.0 archived unchanged at `/legal/review-guidelines/v1.0`. Only the version, `last_updated` and the Change history changed. `LEGAL_POLICY_CURRENT_VERSIONS.review_guidelines` is 1.1, and `LEGAL_POLICY_KNOWN_VERSIONS` keeps 1.0 for the three claims. The claim box now names Review Guidelines 1.1. The archive's hash is in `legal-archive-freeze.spec.ts`.
- **The three 1.3 claims stay where they are.** They keep Vendor Terms 1.3 and policy 1.0. No acceptance screen shows: every Vendor Terms version, 1.4 included, is an undated draft, and the screen asks only for a version in force (`pendingAcceptances`). No change email is owed: it goes out when a dated version is published (ruling 54), and both new versions are undated drafts.
- **The Terms of Service, in place.** "What the service is" no longer says "and we do not sell ranking position" (ruling 72). Production held no Terms of Service acceptance of any version, so 1.1 changed in place. `last_updated` was already December 1, 2026.
- **The removed lines, word for word:**
  - Vendor Terms: **Version 1.3** (this version): draft, not yet in force. After counsel's later answers: the acceptance record keeps your name, your title and the company's legal name after account deletion, the liability section says it limits only what we can owe you, the jury trial waiver is labelled, the Managed plan agreement's own refund, suspension, liability and disputes sections govern claims under it, and a change that reduces your rights in named sections applies to your company only after an owner seat accepts it in the portal. After counsel's batch 4 answers: you confirm you have every consent needed for third-party material you submit and remove what you may not share, the indemnity and its uncapped list name privacy, name and likeness, data-protection and confidentiality claims, your confidentiality duty covers a duty owed to anyone, and our service providers may act for us under the content license. After counsel's answer on the ranking promise: the section on plans is now "Plans, listing order and reviews", and says payment never changes the order in which products are listed or returned in search, and that a paid plan lets a vendor edit more of its own listing, which can put a product on more category pages.
  - Vendor Terms: [Version 1.2](/legal/vendor-terms/v1.2): draft, never in force. Two claims were accepted under it on November 11, 2026. Superseded November 12, 2026. After counsel's follow-up answers: cure and identity windows are 7 business days, uploaded logos and screenshots are removed as soon as we can and within 14 days, including from caches and copies, a logo we sourced comes down at once on objection, the liability section excludes lost profits and indirect or consequential loss and states that neither the cap nor that exclusion applies to the listed claims, the IP address and browser recorded with a claim are deleted 90 days after acceptance, the named Florida courts are exclusive, and each of us waives a jury trial. An owner seat may change the company's legal name, and the claim form no longer asks for your role. After a second drafting pass: written notices go to our postal address or support email, and the confidentiality carve-out names a written duty we owe you.
  - Vendor Terms: [Version 1.1](/legal/vendor-terms/v1.1): draft, never in force. One claim was accepted under it on November 5, 2026. Superseded November 7, 2026. When Managed ends, the fields stay the vendor's and we no longer update them. Names our legal entity. Covers private threads with another company. After counsel's read: the claim box states authority, an unauthorized claimant answers for the loss and not the whole contract, the content license is irrevocable and names what we do with content, the logo permission ends with the claim, the indemnity is capped with named exceptions, the liability limit and disclaimer are set in bold, a suspension precedes termination, and the two policies are incorporated by version.
  - Review Guidelines: **Version 1.0** (this version): draft, not yet in force. A plain-language pass opened replies to every claimed vendor and banned insider reviews. After counsel's read: a review is removed rather than edited where redaction would change its meaning, a vendor may invite an updated review, and the rules are applied evenly with records kept. On November 6, 2026 we added "Updating your review": a reviewer may add a dated update, the original stays visible, the latest approved ratings count toward the product's averages, and updates are moderated like reviews. After a second drafting pass: we remove confidential information when a report shows it is confidential, without interpreting private contracts, and a disclosed relationship does not bar a review. Later: a response appears after the review text, in its own labeled panel, and is never mixed with the reviewer's words.

On December 2, 2026 **AECI-2330** edited the Review Guidelines 1.1 draft in place, without a bump. Chris ruled the changes the same day (rulings 77 and 78, `docs/LEGAL_COUNSEL_RECORD.md`), verdict `text`, with no new counsel question. No production deploy has carried 1.1. The deployment events show one promote to production since November 29, on November 30, 2026, of commit `312c6aced`, which predates AECI-2319. So no claim can record Review Guidelines 1.1. This was read from deployment events, not from D1. The three claims of November 30 record 1.0, which stays archived unchanged. The guidelines have no text hash, so no acceptance stamp changes and nobody re-accepts. `last_updated` is December 2, 2026, and no effective date is set. Six changes:

- **A review is of a product.** The opening says "A review is of one product." in place of "A review is of an integration, and it rates each product's part in it." The first good-review bullet says "a product you have actually used", and "Vendor responses" opens "The vendor of the reviewed product". The build has always reviewed one product (`reviews.product_id`, `POST /api/reviews`).
- **One review per product.** The opening adds "You may write one review of each product, and you add to it later with an update, as described under Updating your review." The unique index on product and reviewer and the `409 REVIEW_DUPLICATE` enforce it (`STAGE_1_SPEC.md` §22.4).
- **Where to disclose.** The relationship bullet adds "Say so in the text of your review." The form has no field for it, and none is added.
- **What a published review shows.** "Moderation process" adds "A published review shows its title, its date, its two ratings and its text, and your role, your years using the product and whether you would recommend it, if you gave them. Apart from what you write, it never shows your name, your email address or your firm." It matches `PublicReviewSchema`, the review card and the Privacy Policy's "is not shown on your published review".
- **The draft notice and the sign-off fields (ruling 78).** The notice reads "Draft. This document is a draft and is not yet in force. It takes effect on its published effective date." `counsel_approved_by` reads "not approved; final attorney read waived by Chris Walton (ruling 78)" and `counsel_approved_on` "not approved; waived December 2, 2026". The other four pages keep their notices.
- **The form line.** The review form says "By submitting a review, you agree to our Review Guidelines and Terms of Service." beside the submit button, with both linked in a new tab. There is no tick box, so the line records nothing. The opening's "By submitting a review you agree" sentence is unchanged.

On December 2, 2026 **AECI-2331** edited the Review Guidelines 1.1 draft in place again, without a bump. Chris ruled the changes the same day (rulings 79 to 82, `docs/LEGAL_COUNSEL_RECORD.md`), verdict `text`, from the Rocket Lawyer co-pilot review, with no new counsel question. A read-only query of production D1 that day found no `agreement_acceptances` row and no `request_confirmations` row recording Review Guidelines 1.1. Those tables held 1.0 (three acceptances and two confirmations) or no version. So 1.1 changed in place, and 1.0 stays archived unchanged. Nobody re-accepts, because the guidelines have no text hash and 1.1 is an undated draft. `last_updated` stays December 2, 2026, and no effective date is set. The Change history is unchanged. Three changes:

- **The reason for a removal (ruling 79).** "Moderation process" adds "When we remove a published review, we tell you why." The code shipped in the same change: removing a published review emails the reviewer the moderator's reason (`review-removed`), and removing a published update does the same (`review-update-removed`). "Updating your review" already said "remove a published one, and we tell you why", and until this change no email kept that promise. The sentence promises the reason only: no appeal, no "opportunity to rectify".
- **"Disclose first" (ruling 80).** "We do not remove an honest review on an unproven claim that it was paid for or written by an insider; we ask the reviewer to confirm use and disclose first." now reads "We do not remove an honest review on an unproven claim that it was paid for or written by an insider. We first ask the reviewer to confirm they used the product and to tell us of any relationship with the vendor. If they work for the vendor or a competitor, we remove the review."
- **"Does not show" (ruling 81).** "Apart from what you write, it never shows your name, your email address or your firm." now reads "Apart from what you write, it does not show your name, your email address or your firm. Our [Privacy Policy](/legal/privacy) says when we may disclose who wrote a review." The Privacy Policy sentence it points to is in "How we share data": "We do not give information that identifies you to a person or company outside the service who asks for it, except in response to legal process, and we tell you first where the law permits, in time for you to object where practicable."

The AECI-2330 entry above quotes the "never shows" sentence as it read on that day.

On December 3, 2026 **AECI-2339** edited the Review Guidelines 1.1 and Privacy Policy 1.1 drafts in place, without a bump. Chris ruled the withdrawal on December 3, 2026 (ruling 83, AECI-2332, `docs/LEGAL_COUNSEL_RECORD.md`), and the wording came from the legal agent's review of the draft the same day, with no new counsel question. A read-only query of production D1 that day found no `agreement_acceptances` row and no `request_confirmations` row recording Review Guidelines 1.1. Those tables held 1.0 (three acceptances and two confirmations) or no version. Nothing records a Privacy Policy version. So both changed in place. `last_updated` is December 3, 2026 on both, and no effective date is set. The Change histories are unchanged. Verdict `text`. The code shipped in the same change. Three changes:

- **Review Guidelines, "Withdrawing your review" (new section).** "You can withdraw a review of yours, whether it is published or still in moderation. Email support@aecintegrations.com from the address on your account and name the review. We take it off the site and out of the product's ratings and review count. Any updates to it and any vendor response come down with it. If the review was published and the vendor has claimed the product, we tell the vendor that a review was withdrawn. We keep the withdrawn review, unpublished, to prevent abuse. A withdrawn review is still your one review of that product, so you cannot post a new one." An operator records it with the `withdraw` action of `PATCH /api/admin/reviews/:id`: its own `withdrawn` status, a `review.withdrawn` audit row, the `review-withdrawn` confirmation email and one `portal-review-withdrawn` feed row per vendor that has claimed the product. It is not a removal, so the removal record stays a record of moderation. The legal agent's draft said "If the vendor has claimed the product". "If the review was published" was added because a review withdrawn in moderation was never shown to a vendor, and the build tells none.
- **Privacy Policy, "Deletion".** "or a review you submitted" now reads "or to withdraw a review you submitted", and the list of what we keep adds "a review you withdrew or we removed, which is kept unpublished".
- **Privacy Policy, "Retention".** "**Published reviews and requests**: for as long as the content remains published, plus a limited period for audit and abuse-prevention." now reads "**Reviews and requests**: for as long as the content remains published. A review you withdraw or we remove is kept, not published, for as long as we need it for audit and abuse prevention." No job deletes a removed or withdrawn review, so the old "limited period" had nothing behind it. A fixed period would need a deletion job, which is left to AECI-2240.

On December 3, 2026 **AECI-2355** edited the Terms of Service 1.1 draft in place, without a bump. Chris ruled the changes the same day (ruling 84, `docs/LEGAL_COUNSEL_RECORD.md`), verdict `text`, with no new counsel question. A read-only query of production D1 that day found no `terms_acceptances` row of any version, and no other table records a Terms of Service version (`request_confirmations.terms_version` and `agreement_acceptances` record the Vendor Terms). So 1.1 changed in place, and no signed-in reader is asked to accept anything. The Terms have no text hash. `last_updated` is December 3, 2026, and no effective date is set. The draft notice, the sign-off fields and the Change history are unchanged. Six changes:

- **"Suspending or closing your account" (new section, after "Copyright complaints").** We may suspend or close an account that breaks the Terms or the policies that are part of them. Closing means suspending for good. While suspended, nothing that needs the person signed in works (`requireAuth` answers 403 "Account suspended", `apps/api/src/lib/ban-message.ts`). Published reviews stay. A pending review, update or reply is not published while the author is banned (AECI-2232), and the ban may reject it (`reject_pending`, AECI-1949). A vendor seat points to the Vendor Terms. A person may delete their account from the account page, unless it is suspended or closed, because `DELETE /api/account` runs behind the same guard. Then the Privacy Policy's "Deletion" route applies. Published reviews stay online as written, unlinked (ruling 59), and a review comes down by withdrawal (ruling 83). **The section promises no notice, reason or appeal, because the build gives none.** A ban sends the person no email, and the reason an admin types is never shown (AECI-1973). The repeat-infringer sentence stays in "Copyright complaints".
- **"General terms" (new section, before "Contact").** Entire agreement: "These terms, with the Listing Accuracy Policy and the Review Guidelines, are the whole agreement between you and us about the service. If you claim a company, the Vendor Terms and, where you hold subscriptions, the Managed Plan Agreement are part of that agreement too, and the opening of these terms says which wins where they conflict." Severability and no waiver copy the Vendor Terms' own clauses. Assignment follows them too, except that we tell account holders of a transfer, not "you": the Terms bind anonymous readers, and we cannot reach them (Chris, December 3, 2026). No limitation-period, jury, arbitration or class clause (Q35, ruling 13).
- **The opening** ends "Our [Privacy Policy](/legal/privacy) explains how we handle personal data." The Privacy Policy is not made part of the Terms.
- **"Reservation of rights to correct or remove."** "at our sole discretion and without notice" now reads "at our sole discretion and without prior notice". Nothing in the Terms now contradicts the Review Guidelines' "When we remove a published review, we tell you why" or the vendor notice on a withdrawal.
- **"Acceptable use."** The crawl bullet ends "…or gain unauthorized access to the service, except that you may crawl the pages our [robots.txt](/robots.txt) file allows; or". The ban on scraping and bulk extraction stays. `robots.txt` is served by `apps/web/src/server/robots.ts`.
- **"Intellectual property"** ends "The site includes open-source software, used under its own licenses and listed in our [third-party notices](/third-party-notices.txt)." It is a plain link to the static file.

Counsel has not seen the new sections or sentences. They are posted on AECI-1363 for the sign-off brief.

On December 4, 2026 **AECI-2383** edited the Terms of Service 1.1 draft in place again, without a bump. Chris ruled six edits the same day from a Rocket Lawyer co-pilot review and declined six more (ruling 86, `docs/LEGAL_COUNSEL_RECORD.md`), verdict `text`, with no new counsel question. A read-only query of production D1 that day found no `terms_acceptances` row of any version and no `legal_versions` row. Sign-ins write no acceptance until a Terms version is published (`writeSignInTermsAcceptance`, `apps/api/src/lib/reader-legal-acceptance.ts`), so the Microsoft and LinkedIn sign-ins added none. So 1.1 changed in place, and no signed-in reader is asked to accept anything. `last_updated` is December 4, 2026, and no effective date is set. The draft notice, the sign-off fields and the Change history are unchanged. Six changes:

- **"Suspending or closing your account."** The first sentence adds a second ground: "…or if we reasonably need to do so to protect the service or the people who use it, or to comply with the law." An admin can ban for any reason, so the build already allows it. The section still promises no notice, reason or appeal.
- **"General terms"** gains a survival sentence: "The content license under Acceptable use, the Disclaimers and limitation of liability section and the Disputes section still apply after your account is closed or deleted."
- **Transfer.** "if we sell or reorganize the service" now reads "if we sell, merge or reorganize the service". "and we will tell account holders if we do" is unchanged.
- **"Acceptable use."** The crawl exception now reads "…except that a crawler that follows our [robots.txt](/robots.txt) file may crawl the pages it allows, so that search and answer engines can read and cite them;". A new bullet bars "copy our listings in bulk to build another directory or dataset, even from pages our robots.txt file allows". `robots.ts` allows answer-engine crawlers such as `GPTBot` and `OAI-SearchBot`, so the first sentence is true.
- **"Disputes."** The 30-day notice sentence is followed by "You send notice to us by email to support@aecintegrations.com, or by post to the notice address in the opening of these terms. We send notice to you at the email address on your account." No rule on when a notice counts as received.
- **The deletion paragraph** adds "Withdraw a review before you delete your account, because after that we may not be able to confirm it is yours." Erasure nulls `reviews.reviewer_id` and deletes the profile, and the withdrawal runbook needs the address on the account. It says "may not", because the email send ledger (`notification_sends`) still links a hashed address to a review for up to 400 days. That gap is **AECI-2384**, for the Privacy Policy review. The `/account` deletion screen and its confirmation dialog each gain one line: "If you want a review taken down, ask us to withdraw it before you delete your account. After that, we may not be able to confirm it's yours." The Privacy Policy's "The deletion screen tells you what is kept before you confirm" still holds, because nothing kept changed.

Counsel has not seen the new sentences. They are posted on AECI-1363 for the sign-off brief.

On December 6, 2026 **AECI-2392** edited the Privacy Policy 1.1 draft in place, without a bump. Chris ruled the changes the same day (ruling 87, `docs/LEGAL_COUNSEL_RECORD.md`), verdict `text`, with no new counsel question. The bump rule for this page is the one the AECI-1654 entry states: the Privacy Policy is never accepted by a click, no table records a Privacy Policy version, and 1.1 has never taken effect. So 1.1 changed in place. `last_updated` is December 6, 2026, and no effective date is set. The "Pending Legal Review" notice, the sign-off fields and the Change history are unchanged. Six changes:

- **Search.** "What we collect" gains a "Search" item. The facts are the build's. `/search` (`search-controller.factory.ts`), the header box (`autocomplete-search.factory.ts`) and the docs box (`docs-search.factory.ts`) query Algolia from the browser with the query-only key. No code sets `clickAnalytics`, `userToken`, `enablePersonalization` or `analytics`, and no Insights library is installed. So no click events are sent. The browser's queries do not pass `analytics=false`, as the server jobs do (`algolia-drift.ts`). Whether Algolia's search statistics are on is a dashboard setting, which nobody has checked. So the text says "Algolia may keep its own statistics on the searches made on our site", which is true either way (Chris, December 6, 2026). A `/search` query sits in `?q=`, so the technical request log keeps it (`stripSecretQueryParams` removes only secret parameters), the edge request log keeps it, and PostHog receives it as `search_performed.query` and in `$current_url` on the consented slice only. Search does not read Do Not Track or GPC, so that section says the signals do not change it. "How we share data" names search among the provider classes (counsel Q32).
- **The email send record.** `notification_sends` (one row per email, `recipient_hash` an unsalted SHA-256 that the schema calls pseudonymous, the entity the email was about) and `notification_delivery_events` (delivery outcome, same hash) are named in "What we collect", in "Retention" for up to 400 days (`NOTIFICATION_SENDS_RETENTION_DAYS`, `retention-prune.ts`), and in the "Deletion" list. Erasure does not touch either table (`erasureStatements`, `apps/api/src/routes/account.ts`). The text never calls the record anonymous.
- **The analytics provider's copies.** The audit forward to PostHog Logs (`forwardAuditBatch`, `moderation-forward.ts`) carries the action and entity id, and on a signed-in request `posthogDistinctId`, the account id (`packages/shared/src/posthog.ts`). Product analytics events carry the same id after `identify()`, on the consented slice. Erasure deletes neither. The "Deletion" list names both copies and points at the existing "Analytics and monitoring data" retention line. The repo records no PostHog retention period for logs or events. That is open on AECI-2392 for Chris.
- **The sign-in sections.** Google's "How long we keep it" named "a limited audit record". It now names the Terms of Service acceptance record and the email send record. The Microsoft and LinkedIn paragraph gains the send record too, so the two still say the same. The Google section's other sentences, and the Limited Use sentence, are unchanged. The section is the disclosure Google's brand review requires, and it still says how long we keep the data and what deletion keeps. LinkedIn's language setting is marked "which our authentication provider keeps with your sign-in record and we do not use". No application code reads it, and no D1 column stores it (`AUTH_AND_RLS.md` "What lands in D1").
- **Mailing list.** "Waitlist" was the list's pre-launch name. The build has one list: `mailing_list`, the signup form and `POST /api/subscribe`. The policy says "mailing list" in "Contact details", "Why we are allowed to use it", "Retention" and "Deletion". One sentence in "Contact details" says the list includes people who joined the waitlist before launch.
- **The deletion screen.** The `/account` "kept" line and the dialog's each gain: "Our record of the emails we sent you keeps your address, in a scrambled form, for up to 400 days. Our analytics provider also keeps copies of our records of what you did." So "The deletion screen tells you what is kept before you confirm" still holds. The operator reply in `docs/runbooks/account-requests.md` gains the same items.

Both paths of AECI-2384 are now disclosed. It stays open, because its second criterion, recording the PostHog Logs retention period, is not met. Deleting the send record on erasure is a separate, later decision. Counsel has not seen the new sentences. They are posted on AECI-1363 for the sign-off brief.

On December 6, 2026 **AECI-2396** edited the Privacy Policy 1.1 draft in place, without a bump. Chris ruled the four items the same day (ruling 88, `docs/LEGAL_COUNSEL_RECORD.md`), verdict `text`, with no new counsel question. The bump rule is the AECI-1654 entry's, as for AECI-2392: the Privacy Policy is never accepted by a click, no table records a Privacy Policy version, and 1.1 has never taken effect. `last_updated` stays December 6, 2026, and no effective date is set. The "Pending Legal Review" notice, the sign-off fields and the Change history are unchanged. Four changes:

- **"Deletion".** The audit record is kept "with your name removed". The build makes that true first: `auditNameErasure` (`apps/api/src/routes/account.ts`) clears `display_name` on rows about the profile, `seatName` on the `notification.sent` row of an AECi seat revoke and `seat_display_name` on `vendor_claim.granted`, in the erasure batch, keeping every row. A new item names "copies of what you sent us, until we remove them by hand": a claim or correction in the request tracker, with the name, email address, title and LinkedIn link (`buildDescription` in `apps/api/src/lib/linear.ts`, claim and correction forms only), and our team's email alerts in the support mailbox. "By hand" is the runbook's step (`docs/runbooks/account-requests.md` "After an account deletion"). No code removes either.
- **The sign-in sections.** Both name the request tracker and support mailbox copies as a third exception, and say "We keep them as described under Retention and Deletion". The review, product-request and release-request alerts carry the sign-in email. The Google section's other sentences and the Limited Use sentence are unchanged. The name is not an exception, because erasure now clears it from the audit record.
- **"Cookies and similar technologies".** One paragraph names the waitlist welcome banner's two local storage keys (`waitlist-welcome.service.ts`). `aeci_waitlist_welcome_dismissed` holds `'1'`, is not an identifier and is never sent. `aeci_waitlist_attribution_token` holds the `?token=` value from the launch email link, which the launch runbook makes per subscriber, so the text calls it an identifier. It is sent once to `POST /api/page-views` and kept in `page_views.ref_token`, except when the browser sends Do Not Track or GPC (`page-views.ts`). No code removes either key, so both stay until site data is cleared.
- **The deletion screen.** The `/account` "kept" line and the dialog's each gain "Copies of what you sent us stay in our request tracker and support mailbox until we remove them by hand." The operator reply in `docs/runbooks/account-requests.md` gains the same sentence.

Three more copies found on the way are AECI-2399. Counsel has not seen the new sentences. They are posted on AECI-1363 for the sign-off brief.

On December 7, 2026 **AECI-2384** edited the Privacy Policy 1.1 draft in place, without a bump. Chris ruled the change on December 6, 2026, and corrected one premise on December 7 (ruling 89, `docs/LEGAL_COUNSEL_RECORD.md`), verdict `text`, with no new counsel question. The bump rule is the AECI-1654 entry's, as for AECI-2392 and AECI-2396: the Privacy Policy is never accepted by a click, no table records a Privacy Policy version, and 1.1 has never taken effect. `last_updated` is December 7, 2026, and no effective date is set. The "Pending Legal Review" notice, the sign-off fields and the Change history are unchanged. Three changes:

- **"Retention".** "Analytics and monitoring data" read "for a limited retention window in line with the relevant provider's settings, after which it is deleted or aggregated." It now reads "our analytics provider keeps the logs we send it, including the copies of our audit record, for 14 days, and product analytics events for up to 2 years. Other analytics and monitoring data, such as error reports, is kept for a limited retention window in line with the relevant provider's settings, after which it is deleted or aggregated." Both periods were read from PostHog on 2026-12-06 (`OBSERVABILITY.md` "How long PostHog keeps it", `ANALYTICS.md` §8). The 2 years depends on the Pay-as-you-go plan. Error tracking retention was not checked, so the general clause stays.
- **"Deletion" is unchanged.** It already names the analytics provider's copies, "until they are deleted as described under 'Analytics and monitoring data'". That now points at the two periods. It still promises no removal of analytics events.
- **The deletion screen and the operator reply are unchanged.** They say "Our analytics provider also keeps copies of our records of what you did." A period does not fit that line truthfully: "up to 2 years" covers logs and events, but error reports have no checked period. The `/account` line links the Retention section, and the reply says "Our Privacy Policy, under Retention, says for how long."

`docs/runbooks/account-requests.md` gains a PostHog step: the account id is copied before an operator erasure, and the person is deleted in PostHog afterwards. The Monday sweep of self-deletions does the same with the account id the `account.deleted` row keeps. Counsel has not seen the new sentence. It is posted on AECI-1363 for the sign-off brief.

On December 7, 2026 **AECI-2404** edited the Vendor Terms 1.4 draft in place, without a bump. Chris ruled the changes the same day (ruling 90, `docs/LEGAL_COUNSEL_RECORD.md`), verdict `text`, with no new counsel question. A read-only query of production D1 that day found 12 `agreement_acceptances` rows for the Vendor Terms: five at 1.0, one at 1.1, three at 1.2 and three at 1.3, none dated after November 30, 2026, and none holding a `text_sha256`. `request_confirmations` held two claim rows at 1.3, and `legal_versions` held no row. So by `docs/LEGAL_IMPACT_REVIEW.md` §2 no acceptance records 1.4, and 1.4 changed in place. `LEGAL_AGREEMENT_TEXT_SHA256.vendor_terms['1.4']` is regenerated. No other hash changes, and nobody re-accepts, because 1.4 is an undated draft. `last_updated` is December 7, 2026. The draft notice, the sign-off fields and the Change history are unchanged. Three changes:

- **"Seats and revocation", the sign-in sentence.** "You sign in with a one-time link sent to your email address. Keep that mailbox secure." now reads "You sign in with a one-time link sent to the email address on your seat, or with a Microsoft, LinkedIn or Google account that uses that address. Keep that mailbox and any account you sign in with secure." The login page offers all four (`apps/web/src/app/auth/login.html`), with no flag, and the portal guard never checks the sign-in method (`requireVendor`, `apps/api/src/lib/authz.ts`). A seat is the `profiles` row of one Supabase account, keyed by its user id. A claim grant finds that account by the claimant's email, and an invite is redeemed only by an account whose sign-in email equals the invited address (`inviteRedeemState`). Supabase links a provider sign-in with the same email onto the same account: production auth held three accounts with two or more providers and no email on two accounts. So a Microsoft, LinkedIn or Google account with the seat's address reaches the seat. That is why the sentence names the address and widens the duty.
- **"General terms", transfer.** "if we sell or reorganize the service" now reads "if we sell, merge or reorganize the service", matching the Terms of Service since AECI-2383. "and we will tell you if we do" is unchanged. The Managed Plan Agreement still says "We may transfer it if we sell or reorganize the service" in its "General terms". It is out of scope here and left as it is.
- **Item 14.13 drafted, not applied.** The paragraph and its build check are under item 14.13 below.

Counsel has not seen the two new sentences or the drafted paragraph. They are posted on AECI-1363 for the sign-off brief.

On December 7, 2026 **AECI-2430** edited the Managed Plan Agreement 1.1 and Vendor Terms 1.4 drafts in place, without a bump. Chris ruled the changes the same day (ruling 91, `docs/LEGAL_COUNSEL_RECORD.md`), verdict `text`, with no new counsel question. A read-only query of production D1 that day found no `agreement_acceptances` row for the Managed Plan Agreement at any version, and 12 Vendor Terms rows (five at 1.0, one at 1.1, three at 1.2, three at 1.3), none at 1.4. `licenses.terms_version` was null on both rows, which are complimentary. `license_grants` and `legal_versions` were empty. So by `docs/LEGAL_IMPACT_REVIEW.md` §2 both changed in place. `LEGAL_AGREEMENT_TEXT_SHA256.managed_plan['1.1']` and `vendor_terms['1.4']` are regenerated. No other hash changes, and nobody re-accepts, because both are undated drafts. `last_updated` is December 7, 2026 on both. The draft notices, the sign-off fields, the Change histories and the box sentence "I have read and accept the Managed plan agreement." are unchanged. Four changes:

- **Removing your text after Managed ends, both documents.** "an owner seat may ask us to remove the text you wrote in those fields. We then blank them." (the agreement) and "an owner seat may ask us to remove the text you wrote in those fields, and we blank them." (the Vendor Terms) now read: "an owner seat can remove the text your company wrote on the product, from its plan panel in the portal. That covers its description, its summary, its "How teams use it" text and the links to its integrations page and API docs, except a field we have corrected and locked. The fields go blank, and this cannot be undone. A new subscription for the product, or a termination, ends the option." Each opens as before, "For 30 days after Managed ends" or "For 30 days after that date". The build: `POST /api/vendor/products/:id/removal-election` (`vendor-removal-election.ts`, AECI-1618), owner seats only, the five fields where a vendor seat wrote the text and an AECi lock does not hold it, through 30 whole UTC days after the subscription ends, closed by a live subscription on the product or by a termination (`end_reason = 'banned'`). Nothing restores the text.
- **The Plans page is bumped to 1.7.** Its body already matched the build. The closing panel's line (`@@app.docs.plans.cta.safety`) said "your text stays unless you ask us to remove it" and now says "unless you remove it". The panel is in the snapshot, so `v1.7.md` and `PLANS_PAGE_SHA256['1.7']` are added. No checkout or grant has recorded a Plans version in production. The vendor program FAQ line (`@@vendorProgram.faq.ends.a`) now says "unless an owner seat removes it within 30 days".
- **The chargeback sentence is deleted.** "If you file a chargeback, the affected products move to Free until it is settled." was false: no Stripe dispute event is handled (ADR 0047), and an admin revoke of a card subscription is granted back by the next sync. "Contact us before you file one. Most billing problems are fixed by email." stays, under a new "Chargebacks" subheading, so "one" still names a chargeback.
- **"General terms", transfer.** "if we sell or reorganize the service" now reads "if we sell, merge or reorganize the service", matching the Terms of Service (AECI-2383) and the Vendor Terms (AECI-2404). "and we will tell you if we do" is unchanged.

The monthly acceptance sentence in "Changes to this agreement" is unchanged. When it was written it was only partly true of the build: the click was asked only when the operator answered "Does it need acceptance?" Yes. **AECI-2431** (December 8, 2026) made every Managed Plan Agreement version need it: the `/admin/legal` card no longer asks, and the API refuses a version without it. It is off the gate list. The release-at-renewal flag and the rule that the oldest assignments keep their subscriptions were checked and match the build. Counsel has not seen the new sentences. They are posted on AECI-1363 for the sign-off brief.

On December 7, 2026 **AECI-2428** edited the Vendor Terms 1.4 and Privacy Policy 1.1 drafts in place, without a bump. The legal agent ruled on the wording the same day and Chris accepted it, verdict `text`. It is ruling 92 in `docs/LEGAL_COUNSEL_RECORD.md`, with no new counsel question. The bump rule is the AECI-2404 entry's for the Vendor Terms and the AECI-1654 entry's for the Privacy Policy. A read-only query of production D1 that day found 12 `agreement_acceptances` rows for the Vendor Terms and none at 1.4: five at 1.0, one at 1.1, three at 1.2 and three at 1.3. `request_confirmations` held two claim rows at 1.3 and six rows with an empty `terms_version`. So by `docs/LEGAL_IMPACT_REVIEW.md` §2 no acceptance records 1.4, and 1.4 changed in place. `LEGAL_AGREEMENT_TEXT_SHA256.vendor_terms['1.4']` is regenerated. No other hash changes, and nobody re-accepts, because 1.4 is an undated draft. `last_updated` is December 7, 2026 on both. The draft notice, the sign-off fields and the Change history are unchanged. The feature is the claim offer (ADR 0062). Six changes, the first five in the ruling's own words:

- **Vendor Terms, "Who may claim".** After "We check each claim before we approve it." comes "If we invite you to claim with a link made for your email address, we check that address before we make the link. Your claim can then be approved as soon as you send it, signed in with that address. The other checks in this section still apply, and we may still decline it." The check before the link is the admin's: the runbook says to check who the address belongs to, and the create refuses a staff address, an address that holds a seat at another company, an address that opted out of our email and, without a tick, a company with a parent company.
- **Privacy Policy, "Vendor claims and seats".** The bullet gains: "If we invite you to claim with a link made for your email address, we keep that address, which we took from public sources or from your contact with us, and the company it is for. We also keep when the link was first loaded, which an automated mail scanner can trigger, when Continue was pressed, when you signed in and when you claimed. We use these to check the claim and to count how many invitations lead to a claim." That is `claim_offers` (`DATABASE_SCHEMA.md` §8.1d).
- **Privacy Policy, "Edge request log" and "Debugging record".** They no longer call the claim invitation link single-use. Each says "a claim invitation link stops working after 30 days, or once it is used or cancelled". `CLAIM_OFFER_DAYS` is 30.
- **Privacy Policy, "Retention", "Claim invitations".** "An invitation that was not used to claim is deleted 400 days after it expired or was cancelled. One that was used is kept for as long as your account exists. Both are deleted when you delete your account. If you have no account, email us and we delete it." That is `CLAIM_OFFER_RETENTION_DAYS`, the daily prune in `scheduled.ts`, the erasure statement in `routes/account.ts` and the operator erase, `POST /api/admin/claim-offers/erase`.
- **Privacy Policy, "Why we are allowed to use it".** The Legitimate interests bullet gains "and inviting a company's representative to claim its listing".
- **NOT YET SEEN BY THE LEGAL AGENT: two sentences we added.** The ruling did not write them. They exist because the build keeps an email opt-out (`email_opt_outs`, ADR 0062 amendment 2026-12-07). In "Vendor claims and seats": "If you ask us not to email you again, we keep your email address, when you asked and a short note, so that we do not." In "Retention", a new bullet: "Email opt-outs: if you ask us not to email you again, we keep your email address, when you asked and a short note until you ask us to delete it. Deleting your account does not delete it, so that we keep honoring it." Both go to the legal agent before sign-off. Until it answers they are drafted, not approved.
- **Unchanged.** The funnel stamps (opened, button pressed, signed in) are covered by the Privacy Policy sentence above and write no audit row (ADR 0022).

The ruling's Part 2 questions, as answered in the build:

- **a. The token is stripped from the technical request log.** Yes since 2026-12-07. `stripSecretQueryParams` in `packages/shared/src/api/page-view-raw.ts` strips secret parameters inside a `return` or `next` same-site path value, so `/auth/login?return=/claims/offer?token=…` no longer keeps the token in `eyeball_url` or the referrer. Before the fix it did.
- **b. Approve on submit runs the AECI-2405 check.** Yes. It calls `approveClaim` in `apps/api/src/routes/admin-claims.ts`, which calls `assertGrantableAccount` with grant path `claim_offer`.
- **c. An operator can delete an invitation for a person with no account.** Yes. `POST /api/admin/claim-offers/erase`, from "Delete an address's invitation data" on the vendor page (`docs/runbooks/claim-offers.md`, `docs/runbooks/account-requests.md`). It also removes the person's opt-out, on their request.
- **d. AECI-2430 also edits Vendor Terms 1.4 in place.** AECI-2430 merged first. AECI-2428 merged `main` on 2026-12-08 and regenerated `LEGAL_AGREEMENT_TEXT_SHA256.vendor_terms['1.4']` over both edits.

Counsel has not seen the two sentences marked above. The rest is the legal agent's wording. All of it is posted on AECI-1363 for the sign-off brief.

On December 8, 2026 **AECI-2432** edited the Managed Plan Agreement 1.1 draft in place, without a bump, and regenerated its text hash. A read-only query of production D1 that day found no `agreement_acceptances` row for the Managed Plan Agreement at any version. The legal agent gave the verdict `text` and the wording, with no new counsel question. In "What a subscription is and does", "We notify search engines when you update the product's public page." now reads: "We notify search engines after you update the product's public page. We send notices once a day and limit how often we send one for the same page, so not every update leads to a notice. [Plans](/docs/vendors/plans) describes the schedule." The next sentence, "A notice does not decide whether or when a search engine crawls, indexes or ranks the page.", is unchanged. The old sentence read as one notice per update. The queue sends once a day, holds a page for 7 days after an accepted notice, and drops a notice 7 days after it was queued. Plans 1.8 states that schedule (below). AECI-2437 tracks whether a held notice should always be sent. *AECI-2437 (December 9, 2026, below) made the drop 9 days after the update, with no delivery promise. This sentence stays true.*

On December 8, 2026 **AECI-2433** bumped the Plans page to 1.8. The changes come from the help center audit of 2026-12-07. Chris and the legal agent approved them that day, and the legal agent ruled the verdict `text`, with no new counsel question. 1.7 (AECI-2430) is frozen unchanged, with its hash. The snapshot `v1.8.md` and `PLANS_PAGE_SHA256['1.8']` are added.

- **The search-engine notice.** "We tell search engines each time you update a public page." now reads "We tell search engines after you update a public page. We send notices once a day. After a notice for a page is accepted, we hold further notices for that page for 7 days. If a notice is refused, we try again the next day. We stop trying 7 days after the update, so a held or refused notice can go unsent." The comparison row reads "We tell search engines after you update a page, in a daily send". The legal agent first supplied "once a day, and no more than once every 7 days for the same page" with "An update made inside those 7 days is sent when they end." The PR review found both false at the edges: a refused notice is retried the next day, because the 7-day hold follows an accepted notice only (`recordIndexNowResult` in `apps/api/src/lib/indexnow-drain.ts`), and a held notice can pass the 7-day expiry sweep unsent when the daily send runs a little earlier than the one that was accepted (`INDEXNOW_QUEUE_MAX_AGE_DAYS` equals `INDEXNOW_RESEND_MIN_DAYS`). The page now states what the queue does and promises no delivery. The legal agent approved this wording as written on 2026-12-08. AECI-2437 tracks whether to change the queue so a held notice is always sent. The Managed Plan Agreement's own notice sentence is AECI-2432 and is not changed here.
- **Paying by card.** Production has card checkout off (`STRIPE_CHECKOUT_ENABLED`). The page now says an owner can pay on the Billing tab "Where paying by card is open for your company", and to contact us if the tab shows no **Pay by card** panel. The comparison row reads "By card where it is open for your company, monthly or yearly". Billing already said the same.
- **"Data it holds" on every plan.** AECI-2345 made the list editable on Free (`data_object_slugs` under `product.listing.edit`) and left the Plans page alone. The page and the comparison row now name it, on a product that is part of a platform and on the platform. No capability moved.
- **Removed.** "The product details on this list are the ones that feed search ranking." It was false both ways: the summary feeds no ranking, and the Managed tags feed search matching.

On December 8, 2026 **AECI-2450** edited the Listing Accuracy Policy 1.1 draft in place, without a bump. A read-only query of production D1 that day found no `agreement_acceptances` or `request_confirmations` row that records `listing_accuracy_version` 1.1, and no `legal_versions` row for the policy. Three acceptances and one confirmation record 1.0, which stays archived unchanged. The policy has no text hash. `last_updated` is December 8, 2026, and the change-history line is unchanged. The text covers the integration move (`docs/STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9, epic AECI-2445). Chris ruled its positions on December 8, 2026 (§4.9.1 rulings 1, 4, 5 and 8) and ruled that no counsel read is needed (ruling 7), so the verdict is `text`. Two paragraphs were added, and no other sentence changed:

- **"Who maintains an integration".** An owner may move an integration to another product, claiming it first if it has not. Some moves need a request to us, and the vendor account says which. The old page address sends readers to the new page. Another company's confirmations stay when the old and new product belong to one platform, and are cleared otherwise. Each other company on the integration, before or after the move, is told. We may move an integration a vendor maintains, and we tell the vendor our reason.
- **"Integrations a Sync Service delivers".** A Sync Service may move an integration it delivers. The vendors at both ends, before and after the move, are told. An integration cannot be moved while a vendor's removal of it stands, or onto two products where a removal of that Sync Service's integration stands.
- **The Vendor Terms 1.4 and the Managed Plan Agreement 1.1 are unchanged.** Neither lists what an owner may do to an integration. The Vendor Terms point to this policy for corrections, and the Terms of Service already let us reclassify a listing.

On December 9, 2026 **AECI-2437** bumped the Plans page to 1.9. Chris ruled option B that day (ruling 93 in `docs/LEGAL_COUNSEL_RECORD.md`, posted on AECI-2437), with the verdict `text` and no new counsel question. The queue now drops a notice 9 days after the update, the 7-day hold plus 2 days (`INDEXNOW_QUEUE_MAX_AGE_DAYS`, `INDEXNOW_EXPIRY_MARGIN_DAYS` in `apps/api/src/lib/indexnow-queue.ts`). With equal 7-day windows, a held notice could expire unsent when the daily send started earlier in the day than the accepted one. 1.8 (AECI-2433) is frozen unchanged, with its hash. The snapshot `v1.9.md` and `PLANS_PAGE_SHA256['1.9']` are added.

- **The search-engine notice.** "We tell search engines after you update a public page. We send notices once a day. After a notice for a page is accepted, we hold further notices for that page for 7 days. If a notice is refused, we try again the next day. We stop trying 7 days after the update, so a held or refused notice can go unsent." now reads "We tell search engines after you update a public page. We send notices once a day. After a notice for a page is accepted, we hold further notices for that page for 7 days. When the hold ends, a held notice is due at the next daily send. If a notice is refused, we try again in a later daily send. A daily send has a size limit, so a notice that is due can wait for a later one. We stop trying 9 days after the update. A notice can still go unsent if the notice service refuses it, our daily send does not run, or our sends stay full, for that long." The comparison row, "We tell search engines after you update a page, in a daily send", is unchanged. The legal agent first approved "a held notice goes out at the next daily send" and "we try again at the next daily send". The PR review found both false when a send is full: one send carries at most the notice service's limit of 10,000 pages, most important first (`INDEXNOW_MAX_URLS`), and the rest wait. The legal agent replaced them in place before merge, the same day, with "is due at", "in a later daily send", a sentence on the size limit, and full sends as a third reason a notice can go unsent. It left out the number and the order, because the limit is the notice service's and the order is tuning. The page promises no delivery. Chris declined a promise that a held notice is always sent, because it would depend on GitHub's scheduler and on an outside notice service.
- **Not changed.** The Managed Plan Agreement 1.1 notice sentences (AECI-2432) stay as written: "not every update leads to a notice" is still true.

On December 9, 2026 **AECI-2435** bumped the Plans page to 1.10. Version 1.9 (AECI-2437) took the number first, so this change took the next one. The legal agent (quebec-v1) approved it that day with the verdict `text` and no new counsel question. 1.9 is frozen unchanged, with its hash. The snapshot `v1.10.md` and `PLANS_PAGE_SHA256['1.10']` are added. The only content change from 1.9 is one Managed card line.

- **The Managed card's notice line.** "Search engines notified when you update a page" now reads "Search engines notified after you update a page, in a daily send" (`@@app.docs.plans.managed.notice`). It matches the comparison row and the 1.9 notice bullet. The old line read as one notice per update.
- **Not changed.** The legal pages. The Managed Plan Agreement 1.1 notice sentences (AECI-2432) already say we send once a day.

On December 9, 2026 **AECI-2461** removed the attorney sign-off wording from the Terms of Service 1.1, the Privacy Policy 1.1, the Vendor Terms 1.4 and the Managed Plan Agreement 1.1, in place and without a bump. Chris and Bill ruled the same day that no attorney signs off before launch (ruling 95, `docs/LEGAL_COUNSEL_RECORD.md`), verdict `text`. No promise to a user changed. A read-only query of production D1 that day found no `terms_acceptances` row, no `agreement_acceptances` row for the Vendor Terms at 1.4 (twelve rows at 1.0 to 1.3) and none for the Managed Plan Agreement, no `license_grants` row, no `legal_versions` row, and both `licenses` rows with a null `terms_version`. No table records a Privacy Policy version. So all four changed in place and nobody re-accepts. `LEGAL_AGREEMENT_TEXT_SHA256.vendor_terms['1.4']` and `.managed_plan['1.1']` are regenerated, because the notice sits inside the hashed text. `last_updated` is December 9, 2026 on all four, and no effective date is set. The Change histories are unchanged.

- **The notice.** "Draft, pending legal review. This document is a draft and is not yet in force. The version approved by counsel takes effect on its published effective date." now reads "Draft. This document is a draft and is not yet in force. It takes effect on its published effective date.", as on the two policies.
- **The Privacy Policy notice.** "Pending Legal Review" is deleted, with no replacement (Chris, December 9, 2026). Why is under "Status: in force, sign-off waived".
- **The sign-off fields.** `pending sign-off` is replaced on all four, as described under "Status: in force, sign-off waived".
- **The gates.** Counsel sign-off is off the gate list above and off launch gate F1. The change workflow's step 4 no longer requires a counsel review.
- **The check.** `legal-signoff-waived.spec.ts` fails a page whose body names legal review, a lawyer or an attorney, or whose fields still read `pending sign-off`. It checks that the Privacy Policy opens with no notice.

On December 9, 2026 **AECI-2215** edited the Privacy Policy 1.1 and Terms of Service 1.1 drafts in place, without a bump, to cover My stack, the saved software list (`docs/MY_STACK_SPEC.md`). Chris ruled the wording the same day (ruling 94, `docs/LEGAL_COUNSEL_RECORD.md`), verdict `text`, with no new counsel question. Neither document is in force: `LEGAL_READER_EFFECTIVE_ON` lists every version as `null` and `LEGAL_READER_UPCOMING_VERSIONS` is empty, so no sign-in has written a Terms acceptance (`reader-legal-acceptance.ts`). `last_updated` is December 9, 2026 on both. The notices, sign-off fields and Change history are unchanged. My stack is not built. Every sentence is conditional ("If you save a list of the software your firm uses…"), so each is true while `MY_STACK_ENABLED` is off.

- **Privacy Policy, "What we collect".** A "Saved software list" item: the products, groups, group names and when each was added. Only the reader sees it, our team does not read it, and we disclose it only where the law compels us. We use it to filter and annotate the directory. We "may" show a vendor on a paid plan a monthly total for its own products, as a range, never below 5, never who (ruling 57 names the total from day one). Group names reach no total, report, email or analytics event. Neither list nor names go to the search or analytics provider. The account-page switch, from the next monthly total. An employer's verified notice deletes the lists of accounts on its email domain or that it names, and updates the totals (Q59, spec §11.2).
- **Privacy Policy, "Why we are allowed to use it".** Contract covers filtering by a saved list. Legitimate interests covers the vendor total, with the switch (ruling 37). The balancing test is spec §17.
- **Privacy Policy, "Retention".** A "Saved software list" item: kept while the account exists, deleted with the product, group, list or account, out of backups within 30 days (ruling 56). The vendor totals hold no account.
- **Terms of Service, "Acceptable use".** One paragraph after the list: "If you save a list of the software your firm uses, you confirm that you are allowed to share that information with us." (Q59).

Not here: epic C's re-identification promise and bands, and epic D's list emails. Each lands with its own epic. "Deletion" is unchanged, because erasure keeps nothing from a list. Counsel has not seen the new sentences. They are listed on AECI-1363, parked for the review after revenue (ruling 95).

On December 10, 2026 **AECI-2473** edited the Privacy Policy 1.1 draft in place, without a bump, to say when our team may look at a saved software list. Chris ruled it the same day (ruling 96, `docs/LEGAL_COUNSEL_RECORD.md`), verdict `decision`, with no new counsel question. The policy is still not in force, and no table records a Privacy Policy version, so nobody re-accepts and no notice is owed. `last_updated` is December 10, 2026. The Change history is unchanged. The AECI-2215 entry above describes the sentence as it read for one day.

- **Privacy Policy, "What we collect", "Saved software list".** "Our team does not read it, and we disclose it only where the law compels us to." now reads "Our team does not look at it unless you ask us to help with it, we need to fix a fault or protect the service, or the law requires it. We disclose it to others only where the law compels us to." The old sentence was absolute, and nothing technical backed it: anyone with a database token can query the two tables. The new one is no access by default, with three named exceptions. The bullet stays conditional (ruling 94). "Only you see your list" is unchanged.
- **What keeps it true.** No admin page, admin endpoint, export or ops script displays a list. The exceptions cover direct database access only. Nobody, human or agent, queries the stack tables on a deployed tier outside them, and each use is recorded on a Linear issue (`docs/MY_STACK_SPEC.md` §4 rule 9, `docs/AUTH_AND_RLS.md` §4.5a).
- **Not changed.** The Terms of Service, the first-save notice and the page copy. None repeats the old sentence.

On December 10, 2026 **AECI-2478** let a document's first in-force version be published on `/admin/legal` with any effective moment in the future. Chris ruled it the same day (ruling 97, `docs/LEGAL_COUNSEL_RECORD.md`), verdict `none`, with no new counsel question. No text changed. Counsel's Q60 answer says text in a first version is not a change, so the change clause's 30 days are not owed for it. Q42 says a vendor who accepted a draft is bound by the acceptance screen, not by an email. The Managed Plan Agreement's monthly sentence, "at least 30 days before a new version binds", was the one open point, and Chris closed it the same day. It protects an existing monthly subscriber from a newer version. A first version binds nobody by email, because a customer accepts it at checkout or in the portal. So that document takes the same rule, with no text change.

- **Which version is first.** No `legal_versions` row of the document names another version, whatever its moment, and no committed version of it has an effective day (`legalPublishIsFirstVersion`). The first version published is the first. A second version published before the first takes effect still needs 30 days.
- **What is recorded.** A first version published less than 30 days before its moment records `short_window_reason` `first_version`. It never records an expedited reason, so no notice calls it expedited.
- **Not changed.** Every later version keeps the 30-day window and the expedite rules. The change email still goes for a first version (ruling 62), and the day-of email is unchanged. A first version takes no `notices.json` change entry. The in-force band covers it.

On December 10, 2026 **AECI-2500** edited the Privacy Policy 1.1 draft in place, without a bump, so that its two sentences on leaving the vendor totals name no kind of control. Chris set the wording on the issue the same day (ruling 98, `docs/LEGAL_COUNSEL_RECORD.md`), verdict `text`, with no new counsel question. He had ruled on AECI-2476 that the control is a sentence and a button, not a switch. The policy is still not in force: `effective_date` is empty, `LEGAL_READER_EFFECTIVE_ON` lists every version as `null`, and `LEGAL_READER_UPCOMING_VERSIONS` is empty. So nobody re-accepts and no notice is owed. `last_updated` stays December 10, 2026. The Change history is unchanged. The AECI-2215 entry above describes "the switch" as the text read before this edit.

- **Privacy Policy, "What we collect", "Saved software list".** "If you save a list, your account page has a switch that leaves it out of those totals from the next monthly total." now reads "If you save a list, you can leave it out of those totals on your account page, from the next monthly total."
- **Privacy Policy, "Why we are allowed to use it", "Legitimate interests".** "…which you can switch off on your account page." now reads "…which you can opt out of on your account page." The issue proposed "which you can leave", which reads as if the reader leaves the account page. "Opt out of" is used instead.
- **Not changed.** The promise: a reader can leave a saved list out of the vendor totals on the account page, from the next monthly total. Both sentences stay conditional (ruling 94), so they are true while `MY_STACK_ENABLED` is off. The first-save notice and the page copy are UI, rewritten under AECI-2476.

On December 10, 2026 **AECI-2512** edited the Privacy Policy 1.1 draft in place, without a bump, to name the two local-storage entries My stack sets (AECI-2508). The wording is proposed. Chris has not ruled on it, and merging the PR is his approval. No ruling number is recorded for it. Verdict `text`, with no new counsel question. The policy is still not in force: `effective_date` is empty, `LEGAL_READER_EFFECTIVE_ON` lists every version as `null`, and `LEGAL_READER_UPCOMING_VERSIONS` is empty. So nobody re-accepts and no notice is owed. `last_updated` stays December 10, 2026. The Change history is unchanged.

- **Privacy Policy, "Cookies and similar technologies".** A new paragraph after the "Last used" paragraph. It describes `aeci.myStack.saveIntent` without naming the key. It holds the product a signed-out reader pressed "Add to my stack" on, and the time. The code saves it only when a signed-in page for that product reads it within 30 minutes. It is removed by the first signed-in product page that reads it, whichever product that page shows (`stack-save-intent.ts`). It also describes `aeci.myStack.noticeOpen` (`'1'`), which keeps the first-save notice open across a reload until "Got it" removes it (`my-stack-store.ts`).
- **What the text does not claim.** It does not say the entries hold no personal data, unlike its neighbours. The intent records which product a reader wanted, and it becomes part of their list. It says neither entry is sent to us, which is true of the stored values. The product id does reach us in the save request, so the paragraph says so. It does not say an entry is removed after 30 minutes. The code stops using it then, but leaves it in storage until a signed-in product page reads it.
- **Not changed.** Both sentences that set an entry are conditional ("If you press…", "If you save a list…"), so they are true while `MY_STACK_ENABLED` is off. The code is on `batch/my-stack-ui`, not yet on `main`.

On December 11, 2026 **AECI-2520** edited the Privacy Policy 1.1 and Vendor Terms 1.4 drafts in place, without a bump, to add the text My stack epics C and D need. Chris approved the three sentences in conversation the same day (ruling 100, `docs/LEGAL_COUNSEL_RECORD.md`), verdict `text`, with no new counsel question. He had ruled that each epic would carry its own text later, and the December 16 effective date changed that. Neither document is in force: both have an empty `effective_date`, `LEGAL_READER_EFFECTIVE_ON` and `LEGAL_AGREEMENT_EFFECTIVE_ON` list every version as `null`, and no upcoming map has an entry. A read-only query of production D1 that day found 12 `agreement_acceptances` rows for the Vendor Terms (five at 1.0, one at 1.1, three at 1.2, three at 1.3), none at 1.4, and no `legal_versions` row. So by `docs/LEGAL_IMPACT_REVIEW.md` §2 both changed in place, and nobody re-accepts. `LEGAL_AGREEMENT_TEXT_SHA256.vendor_terms['1.4']` is regenerated. `last_updated` is December 11, 2026 on both. The draft notices, the sign-off fields and the Change histories are unchanged. Every new sentence is conditional (ruling 94), so each is true while `MY_STACK_ENABLED` is off. Five changes:

- **Privacy Policy, "What we collect", "Saved software list".** After "That total is shown only as a range, never when fewer than 5 accounts list the product, and never with who they are." a new sentence: "We do not try to work out which accounts are behind a total, and vendors who see a total agree not to try." It is about the totals, not the list, so "Our team does not look at it unless…" (ruling 96) still holds.
- **Privacy Policy, "What we collect", a new "Emails about your list" bullet** after "Saved software list": "**Emails about your list**: if you ask us to email you when something changes for software on your list, we send those emails to your account's email address. We keep a record of your request, including the words you agreed to and when you agreed, confirmed or withdrew, for as long as your account exists. We may ask you to confirm by email before the first one. You can stop these emails at any time, from a link in any of them or on your account page."
- **Privacy Policy, "Why we are allowed to use it", "Consent".** "…for example for non-essential analytics cookies and the optional About you answers; you can withdraw consent…" now reads "…for example for non-essential analytics cookies, the optional About you answers, and emails about your saved list if you ask for them; you can withdraw consent…".
- **Privacy Policy, "Retention", a new "Emails about your list" bullet** after "Saved software list": "**Emails about your list**: if you ask for them, the record of your request is kept for as long as your account exists, including after you stop the emails. It is deleted when you delete your account." This matches `docs/MY_STACK_SPEC.md` §8: a withdrawal never deletes the row, and the erasure batch does.
- **Vendor Terms, "Personal data", last paragraph.** After "Do not publish it or pass it to anyone outside your company without our written permission." a new sentence: "If we show you a total of how many accounts list one of your products, you agree not to try to identify the accounts or firms behind it, alone or by combining it with other information." It uses the document's own "you" and "we".
- **Not changed.** "Deletion" names what is kept after an account is deleted. The consent record is deleted with the account, so it is not added there. The "Email send record" bullet already covers every email we send, these included. The confirmation link is one of the "confirmation" links the edge request log and debugging record bullets name, with the same 7-day lifetime (`docs/MY_STACK_SPEC.md` §9.1). The text names no band above 49, no email schedule and no rule on who gets a confirmation email, because none is decided.
- **The dated copies.** AECI-2479 (PR #1811) was open on this day. It copies each draft into a dated upcoming file. Those copies were cut before this edit, so they must be re-cut from these drafts, with the Vendor Terms 1.5 hash regenerated, before it merges.

On December 11, 2026 **AECI-2479** committed the first in-force version of all six documents as upcoming versions, on one effective day (ruling 74). The legal agent ruled the details that day (ruling 101, `docs/LEGAL_COUNSEL_RECORD.md`), verdict `text`. Chris ruled the Terms acceptance answer the same day: No. The six files are Vendor Terms 1.5, Managed Plan Agreement 1.2, Terms of Service 1.2, Privacy Policy 1.2, Listing Accuracy Policy 1.2 and Review Guidelines 1.2, under `versions/`. Each is the current draft copied byte for byte with four changes only. The frontmatter has the new version, the effective date and `last_updated` December 11, 2026. The draft notice is removed; the Privacy Policy had none. The Change history names the new version as "this version", effective on its date, and the draft it replaces as "draft, never in force", superseded on that date. Vendor Terms 1.5 also gains the item 14.13 paragraph, word for word, as the last paragraph of "Accepting these terms". `counsel_approved_by` and `counsel_approved_on` are unchanged. The current draft files are unchanged, as "Announcing a new version" requires.

- **The date in the files is a rehearsal date, December 15, 2026.** Staging publishes and switches on it first (AECI-2480). One later change moves all six to December 16, 2026, the date Chris set, and turns publishing on for demo and production. That change regenerates the two agreement hashes and leaves `last_updated` alone. No build with December 15 is promoted to demo or production. `docs/runbooks/legal.md` "The first effective date: launch-day order" has the steps, the publish answers and the summaries.
- **The date moved to December 16, 2026 in the follow-up change (AECI-2479), after the staging rehearsal.** All six files, the upcoming maps and the two agreement hashes changed together. `last_updated` did not. The same change turned `LEGAL_PUBLISH_ENABLED` on for demo and production.
- **The Privacy Policy 1.2 includes the AECI-2512 paragraph** (December 10, 2026, above), because 1.2 was cut after it merged.
- **Privacy Policy 1.2 and Vendor Terms 1.5 include the AECI-2520 text** (ruling 100, December 11, 2026, above). Both were re-cut from the drafts on December 13, 2026, and the Vendor Terms 1.5 hash was regenerated.
- **The in-force band is not in this change.** `notices.json` accepts an in-force entry only for a version that is current and dated that day (`legal-notices.ts`). So the entry lands in the bump-day cleanup change on the effective day, as step 7 below says.
- **The digest lists `legal_agreement_unpublished` on a tier from the day this build reaches it until that tier publishes**, because each first version is under 30 days from its moment. On staging that is Monday December 14 until the rehearsal publish the same day. On demo and production it is Tuesday afternoon December 15, when the build is first promoted, until the Tuesday evening publish. That is expected.

On December 16, 2026 **AECI-2479** landed the bump-day cleanup, after all six versions were published on production with their notices delivered. No text changed. Each file moved byte for byte, and its sha256 matched before and after.

- **The six first versions are current.** Vendor Terms 1.5, Managed Plan Agreement 1.2, Terms of Service 1.2, Privacy Policy 1.2, Listing Accuracy Policy 1.2 and Review Guidelines 1.2 are now the current `<name>.md` files.
- **The six drafts are archived.** Vendor Terms 1.4 and the five 1.1 drafts moved to `versions/`, each with `supersededOn` December 16, 2026 in `LEGAL_ARCHIVES`. `LEGAL_UPCOMING` and the three upcoming maps are empty. `LEGAL_AGREEMENT_EFFECTIVE_ON` and `LEGAL_READER_EFFECTIVE_ON` date the new versions December 16, 2026. `LEGAL_AGREEMENT_TEXT_SHA256` is unchanged.
- **The in-force band is not in this change.** It broke three E2E specs after the moment, so Chris shipped the cleanup without it (option A). `notices.json` stayed `[]`. **AECI-2571 fixed the band and added the in-force entry back**, naming all six (step 7), for the rest of its window. It fixed the missing space before "Read them", kept the date and the link each on one line so the band keeps its line count when the web font arrives, gave the header nav its full width from the first paint, and made the card click test scroll the card into view. The window ended at 00:00 UTC on December 30, 2026. **AECI-2577 removed the entry after that day**, so `notices.json` is `[]` again.
- **API specs written for the pre-launch world pin it.** They mock the shared maps with `PRE_LAUNCH_LEGAL_MAPS` (`apps/api/src/test/pre-launch-legal-maps.ts`), so they keep testing the draft-only and upcoming paths. The shared specs pin the real maps.

On November 24, 2026 **AECI-1913** added the workflow tables (`workflow_instances`, `workflow_transitions`) to the legal retention prune, four years after the action, under ruling 51. No text changed. They record who moved a request and when, so the "Audit record for abuse prevention" bullet already covers them: "kept for four years after the action". A vendor hold keeps that company's workflow rows by the same categories the hold sentence names. No acceptance record depends on a workflow row, so the kept-longer sentence is unaffected.

**The portal acceptance screen is built (AECI-1677, November 12, 2026).** It makes text item 13.12 true and gives counsel's Q42 answer its screen. No text changed. Rulings 24 and 25 set the rules (`docs/STAGE_2_VENDOR_PORTAL_SPEC.md` §6.24).

- **How the API knows a version is in force.** `LEGAL_AGREEMENT_EFFECTIVE_ON` (`packages/shared/src/api/agreements.ts`) holds each known version's effective day, mirrored from its frontmatter `effective_date` (`legal-page.component.spec.ts` checks every version with a page). A published `legal_versions` row dates its version too. A version is in force from 12:00 UTC of that day. Today every entry is `null` and no row exists, so nothing is in force and the screen shows to no one.
- **A draft is never in force.** Vendor Terms 1.0 to 1.4 and Managed Plan Agreement 1.0 and 1.1 stay `null` for good (`agreements.spec.ts`), because every acceptance of them was given against "draft, not yet in force". **So the effective-date change must bump to a new version** with its own entry, even if its words equal 1.4's. Setting `effective_date` on 1.4 in place fails CI.
- **Required mode (ruling 24).** Once the Vendor Terms are in force, a company with no acceptance of a version in force sees only the acceptance screen, and every vendor write but the accept and the Stripe portal link is refused. Any owner seat accepts for the company. The listing stays claimed. No deadline ends the claim. A draft acceptance does not count.
- **Optional mode (ruling 25, counsel Q3).** A published version with "Does it need acceptance?" Yes is offered to owner seats of covered companies, who may choose "Not now" for the session. Until an owner accepts, the earlier version applies. For the Managed Plan Agreement, only companies paying monthly by card are asked. The screen records the click and nothing else. It does not say what happens without an acceptance. AECI-1690 builds that: see the next paragraph.
- **The record.** Source `portal`, with the claim's fields: name, title, legal name, email, time, version, the box label naming the version and the company, its hash and the unticked flag. **No IP address or browser yet.** The Privacy Policy's "Agreement acceptance records" names them only "for a claim or an in-portal acceptance of a granted subscription". Recording them on this screen needs that sentence changed first, then `PORTAL_RECORDS_EVIDENCE` set to true.
- **Who has accepted.** `/admin/legal` lists, per final version, the accepted and not-yet counts and the companies not yet accepted (`docs/ADMIN_PANEL_SPEC.md` §5.22a). The effective-date change uses it.

**The renewal bind is built (AECI-1690, November 12, 2026), and it puts two text items on the gate list.** A Stripe renewal now binds the Managed Plan Agreement version in force at the new period's start. A monthly charge does not bind a version that needs acceptance until an owner seat has accepted it. Until then the version the subscriptions are on keeps applying, and they keep renewing (ADR 0047 decision 9). That version can be one the company never clicked: an annual bind, or a version that needed no acceptance. Chris ruled against an automatic cancel. The 45-day renewal notice names the version that binds, its effective date and summary, links its fixed copy and attaches its PDF.

**Applied in legal branch 6 (AECI-1363, November 18, 2026), in place in the Managed Plan Agreement 1.1 draft, because production holds no acceptance of it.** Both sentences now match the build, so they are off the gate list.

- **"If you do not accept, your subscriptions end at the end of the month you have paid for, and we do not charge you again."** Nothing ends them, by decision. It now reads: "If no owner seat has accepted it by your next charge, your monthly subscriptions keep renewing on the version they are on. The new version then binds at the first charge after an owner seat accepts it." (`terms-binding.ts`).
- **"A new version binds you at your next renewal or your next purchase, whichever comes first."** It stays, followed by: "A subscription you add to a plan you already have is not a new purchase for this purpose. It takes the version that plan's subscriptions already carry, or the latest of them if they carry different versions." The build gives an added subscription the highest version its live siblings on the same Stripe subscription carry (`stripe-licenses.ts`). One account can still hold two versions: a granted subscription keeps its grant-date version, and siblings can differ when only some were carried forward. The change-notice email's "your next purchase" stays true, because an added subscription is not a new purchase.

Built rules that match the current text, for the legal stream to know:

- **A click binds at the next charge, never mid-period** ("binds you at your next renewal", "Nothing is re-signed mid-term"). A monthly charge counts only the acceptances recorded at or before its period start. An owner who accepts mid-period is bound at the following charge. The daily reconcile only completes a charge whose webhook was missed, by the same rule.
- **An annual renewal binds only a version its notice announced** ("We announce it in the renewal notice sent 45 days before your renewal date"). A version published less than 45 days before the renewal date binds at the following renewal. The notice and the renewal make the same call, so the notice never names a version the renewal will not bind.
- **A new subscription's first period is never a renewal.** A checkout that straddles an effective moment keeps the version it was sold under, and so does a subscription added mid-period. That keeps "A purchase you make inside those 30 days stays on the version you accepted" true, and so does the checkout stamp: the version in force at request time, which before an upcoming version's moment is the current one.
- **Each subscription moves only as far as its own version allows.** A subscription is never carried past an unaccepted version because another subscription of the same plan is on a later one.

**Publishing is gated too (AECI-1688, AECI-1677).** The API var `LEGAL_PUBLISH_ENABLED` is `"true"` on every tier, and the publish answers `409 LEGAL_PUBLISH_DISABLED` wherever it is off (`docs/environments.md` "Legal publish per tier"). **Demo and production were off until the gate list above had shipped. The release that sets the first effective date turned them on (AECI-2479, after the AECI-2480 rehearsal).** The reason: once a published version's effective moment passes, the acceptance screen blocks every claimed vendor's writes until an owner seat accepts. The change-notice email (AECI-1620) has shipped, so a publish tells vendors before that moment.

**Decided, no change (ruling 49, November 18, 2026): the IP address and browser on a portal acceptance.** The acceptance screen records no IP address or browser, and it stays that way. The owner seat is signed in, so the record already names the account, and an IP address deleted after 90 days would be gone before most disputes. The Privacy Policy's "Agreement acceptance records" names them only "for a claim or an in-portal acceptance of a granted subscription", which stays true. `PORTAL_RECORDS_EVIDENCE` stays `false` in `apps/api/src/lib/agreement-acceptances.ts`. This is no longer an open item before the first effective date.

**Open item for the legal stream (AECI-1363): does a policy change need the Vendor Terms email?** Since AECI-1689 the Listing Accuracy Policy and the Review Guidelines switch to an upcoming version on its date alone, with the site-wide notice band as their notice. The Vendor Terms make both policies "part of these terms" and promise an email 30 days before "we change these terms". Whether a policy change is therefore a change to the Vendor Terms, and needs that email, is a legal question that predates AECI-1689. Answer it before the first policy change after an effective date goes out. **Answered by counsel on November 19, 2026 (Q68): yes.** A policy change is a change to what the vendor agreed to, the site band is not the promised email, and a vendor stays on the policy version it accepted until the change process is followed. Either the publish flow sends the 30-day email for the two policies, or the change clause is amended. **Ruled the same day (ruling 54): the publish flow sends the email. Built by AECI-1969 (November 19, 2026), so this item is closed.** A policy version now publishes on `/admin/legal` like the Vendor Terms, and switches in only once published ("The effective date switches by itself" below). Which version a company is on is in "Which policy version a company is on" below.

**Closed (AECI-2479, ruling 101, December 11, 2026): the first in-force version is a new version number.** The code requires it (the draft versions are pinned undated), and the legal agent confirmed it for all six documents. The change notice of that first version knows it is first (AECI-2234): its lead says it is the first version to take effect, and no line of the email names a current or earlier version (`docs/email.md`). The upcoming page it links opens the same way, with no link to the draft (`STAGE_1_SPEC.md` §27.3). Neither says anything about the drafts.

**Counsel's batch 4 answers, November 15 and 16, 2026: applied in legal branch 6 (AECI-1363, November 18, 2026).** Counsel answered Q44 to Q60 on two planned features. Most of it waits for those features. The items that touch the documents that exist today are applied, all in place, because production held no acceptance of Vendor Terms 1.3, no acceptance recording a Review Guidelines version and no acceptance of Managed Plan Agreement 1.1 on November 18, 2026. The answers and rulings 26 to 45 are in `docs/LEGAL_COUNSEL_RECORD.md`.

- **Text items 14.1 to 14.4, Vendor Terms 1.3 (Q50, ruling 26). Applied.** The upload warranty adds that third-party material (a customer's drawings or project details, a person's name, likeness or words, personal or confidential information) needs every consent and license, and that a vendor removes what it may not share. The indemnity now says it includes privacy, name and likeness, data-protection and confidentiality claims about submitted content. The uncapped list names those claims, and the confidentiality carve-out is "your breach of any duty of confidentiality, whether you owe it to us, to your customers or to anyone else".
- **Text item 14.5, Terms and Vendor Terms content license (Q53, ruling 27). Applied.** Both licenses now say "You also authorize our service providers to do these things on our behalf." The Q53 Privacy Policy disclosure of automated screening still waits for the screening build (ruling 29).
- **Gate.** Items 14.1 to 14.5 are in the drafts that become the first in-force versions, so every vendor accepts them once on the acceptance screen. Landed after an effective date, they would reduce a vendor's rights under the indemnity and content license sections, and ruling 25 would make each company accept them in the portal.
- **Text item 14.6, Review Guidelines "Vendor responses" (AECI-1872, ruling 42). Applied.** "Labeled" now reads: "A response appears after the review text, in its own panel labeled "Response from" the company's name, with the date it was published. It is never mixed with the reviewer's words." It is true of `main`'s separate block and of the redesigned panel inside the review card, so it reaches `main` before AECI-1784's layout, as ruling 42 requires. When the redesign merges, `content/docs/vendors/replying-to-reviews.md` ("never inside it") must change with it.
**Counsel's batch 6 answers, November 19, 2026 (Q62 to Q70), and legal branch 7 (AECI-1363, November 19, 2026).** The answers and rulings 52 to 58 are in `docs/LEGAL_COUNSEL_RECORD.md`. Legal branch 7 changed the Privacy Policy 1.1 draft only, in place, because it has never taken effect.

- **Item 14.8, the ranking promise (Q62, Q70, Q71, rulings 52 and 65). Applied November 26, 2026 (AECI-2230).** "No plan changes where you rank or appear" was false as written, counsel said. Ruling 65's wording replaces it, all in place: "Payment never changes the order in which products are listed or returned in search. A paid plan lets a vendor edit more of its own listing, such as the trades, audiences and phases tagged on its product, which can help it match more searches and appear on more category pages." The places it landed:
  - **Vendor Terms 1.3.** The heading "Plans never affect ranking or reviews" is now "Plans, listing order and reviews". The ruled wording is followed by "No plan changes whether a review is published." The sentence "That holds on Free, on Managed, and for anything else you pay us for." is gone. The change-history line says so, and `LEGAL_AGREEMENT_TEXT_SHA256.vendor_terms['1.3']` is regenerated.
  - **Managed Plan Agreement 1.1.** The same heading change and the same two sentences. "A subscription changes what you can edit. It never changes the order of listings." is kept after them. The change-history line says so, and `LEGAL_AGREEMENT_TEXT_SHA256.managed_plan['1.1']` is regenerated.
  - **Terms of Service 1.1, "What the service is".** "Neither it nor our editorial choices are ever influenced by payment." is replaced by the ruled wording. "Search ranking is algorithmic." and "we do not sell ranking position" stay. **"we do not sell ranking position" left on December 1, 2026 (AECI-2319, ruling 72).** The promise about editorial choices is dropped, because the Browse menu's top trades are ordered by product count, which Managed tags can move (ruling 63). The change-history line says so.
  - **How ranking works 1.2, folded in.** "No plan, at any price, changes a listing's position…It changes what a page says, never where it appears." is replaced by the ruled wording, then "There is no sponsored placement and no promoted tier." The live page and `versions/how-ranking-works/v1.2.md` are edited together, and the 1.2 `## Versions` line names the change. 1.2 has never been published, so there is no 1.3. The description now ends "what a paid plan changes".
  - **Listing Accuracy Policy, missed, then applied in 1.1 (AECI-2312, December 1, 2026, ruling 70).** "We do not sell listings or ranking position" became "We do not sell listings." followed by the ruled wording.
  - **Plans page bumped to 1.6.** It quotes the portal line below. The snapshot `v1.6.md` and `PLANS_PAGE_SHA256['1.6']` are added.
  - **Outside `/legal`.** The portal plan panel line (`@@vendor.plan.decision10`) reads "Payment never changes the order in which products are listed or returned in search, or whether a review is published." `/methodology` and `/docs/vendors/overview` carry the ruled wording. On `/methodology`, "These are the details that feed search, so no payment is needed to improve them" became "These details feed search, and no payment is needed to edit them", because Managed-only tags now feed search too. The claim-approved email's account-status note ends "payment never changes the order in which products are listed or returned in search". The Vendor Terms meta description ends "seats, plans, listing order and reviews".
  - **Counsel.** Counsel has not seen the "such as" widening, the new heading, or the reworded review sentence. All three go on the sign-off brief (ruling 65). Both agreements are edited in place because they are unaccepted drafts. Check before merge that production holds no acceptance of Vendor Terms 1.3 or Managed Plan Agreement 1.1.
- **Item 14.9, Retention, copyright notices (Q64). Applied.** Three years, "or longer if a claim, dispute or legal hold is pending", "whether or not you have an account".
- **Item 14.10, How we share data, the counter-notice (Q65). Applied.** "There is one exception" is gone. The whole counter-notice is forwarded, with no further notice to the sender. The poster is told of a removal.
- **Item 14.11, Retention, the audit hold (Q66). Applied for the hold (AECI-1970, ruling 55, November 19, 2026).** The job now pauses audit deletion only for the held company's records, and the sentence says so: "A hold placed for one company pauses deletion only for that company's records: records about the company, its products and their reviews, the integrations and connections it built or its products take part in, and requests to claim its listings, and records of what its current team did. Every other audit record is still deleted on schedule. When the duty is not limited to one company, or we do not yet know its scope, we place a hold for all records, and it pauses deletion of every audit record while it is open." The trigger stays "when we reasonably anticipate or are subject to a legal duty". Edited in place in the 1.1 draft, which has no effective date, so no bump. The list matches the six ties of `auditRowOfVendor` (ADR 0058 decision 3). Counsel has not seen the new sentence. The "or four years if there is no acceptance record" fallback is AECI-1971 (ruling 60).
- **Item 14.12, Retention, acceptances with no vendor account (Q67). Applied.** The three start days are named: the day a claim is declined, withdrawn or expires, the day of the acceptance, the day the company was deleted.
- **Item 14.14, Deletion, the legal-process sentence (Q70). Applied.** "legally required to preserve, or that we need to keep for an actual or reasonably anticipated legal claim".

**After the build checks of November 19, 2026 (AECI-1972, rulings 59 to 61).** Still the Privacy Policy 1.1 draft, in place.

- **Retention.** The acceptance sentence names only a declined claim, because a claim has no withdrawn or expired state.
- **How we share data.** "Only in response to legal process" now covers a person or company outside the service. Four things shown inside a vendor company are named: a claimant's details to the company's owners, seats to each other, acceptances to owners, and the sender's name on an invitation. The sentence "The claim form tells you this before you send it" is kept true by the claim form's notice and by the route, which sends a claim to the owners only when the form showed that notice (`routed_notice_shown`).
- **AECI-1971 (ruling 60). Built November 26, 2026, with a Privacy Policy text change, off the gate list.** Audit rows of an acceptance that no longer exists were kept forever. The prune now deletes them four years after the action. The fallback went in widened, naming the grant and the Terms acceptance (see the AECI-1971 paragraph above). Counsel has not seen the widened sentence.

**Not applied, and each gates the first effective date:**

- **Item 14.13, the first in-force Vendor Terms (Q69, ruling 58).** It takes a new version number, says it replaces every earlier draft, says it covers the listing and content already submitted, and says a company that has not accepted sees only the acceptance screen and keeps its claimed listing. It lands in the change that creates that version. **Drafted December 7, 2026 (AECI-2404, ruling 90). Applied December 11, 2026 in Vendor Terms 1.5 (AECI-2479), so it is off the gate list.** The rest of this item is the record of the draft. The wording below is ready for the Vendor Terms version that takes the first effective date. It goes there as the last paragraph of "Accepting these terms", because that section says how a company accepts. It stays out of the 1.4 draft, because "This version replaces every earlier draft" is untrue while the page is itself a draft. It is recorded here and not in an upcoming file, because an upcoming file under `versions/` creates the version, and the effective date does not exist yet. The wording:

  > This version replaces every earlier draft of these terms. Those drafts were never in force. It applies to your company's listing and to the content you submitted before it took effect, as it does to anything you submit later. If your company has not accepted this version, the portal shows only the screen where an owner seat accepts it. Your listing stays claimed while you wait, and no deadline ends your claim.

  Each sentence was checked against the build on December 7, 2026. A draft acceptance covers nothing (`acceptanceCovers`, `apps/api/src/lib/legal-acceptance.ts`), and every draft version is pinned undated (`LEGAL_AGREEMENT_EFFECTIVE_ON`). The content license covers submitted content, and nothing in the build removes or re-asks for content at the switch. In required mode the portal replaces its tabs with the acceptance screen for every seat, and the API refuses every vendor write except the accept and the Stripe billing link (`authz.ts`, `vendor.authz-matrix.spec.ts`). Reads stay open, and the screen keeps the portal header and the billing link. Nothing changes the claim, the seats, the public listing or its claimed label while acceptance is pending, and no job ends a claim for not accepting. The screen already says "Your listing stays claimed in the meantime. There is no deadline." Applying the paragraph needs no build change.
- **Item 14.14, the account deletion screen (Q70).** Counsel's wording says we remove the name and profile from published reviews. Confirm that first.
- **Ruling 53 (Q63): a tick box.** A line beside the sign-in buttons does not bind a reader to a rights-reducing change. The box shows at the first sign-in after such a version (AECI-1637). This narrows ruling 43.
- **Ruling 54 (Q68): AECI-1969. Built November 19, 2026, no text change, off the gate list.** A policy version is published on `/admin/legal`, emailed to every seat and the billing email of each claimed company by `legal-terms-change`, and switches in only once published. A company the email did not reach stays on the version it accepted.
- **Ruling 55 (Q66): AECI-1970.** A hold pauses only the held company's records.

- **AECI-1869, Privacy Policy "Retention": done, no text change (November 17, 2026).** The audit record no longer stores About you values, and a one-time scrub removes the old ones (`scripts/ops/2026-11-about-you-audit-scrub/`). The sentence is true once the scrub has run on a tier.
- **Text item 14.7, Privacy Policy "Deletion" (AECI-1683, ruling 45). Applied.** After the list of what is kept: "We also keep a copy of information that the law requires us to preserve, for example when we have received legal process about it, for as long as that requirement lasts."
- **AECI-1871, `/docs/trust/how-ranking-works` (Q44, ruling 36). Applied in ranking page 1.1.** "A paid plan lets a vendor edit more of its own listing. It changes what a page says, never where it appears." **Superseded in 1.2 by item 14.8 (AECI-2230, November 26, 2026).**
- **AECI-1870 (Q60, ruling 28). Built November 26, 2026, off the gate list.** A short notice when the first versions take effect. Counsel said none is owed for text added before the first effective date. A new use of data we already hold needs notice whenever its text lands. Ruling 69 set the audience, the band and the wording: an email to every unbanned account holder at the moment, and a 14-day band. What goes out is in "Announcing a new version before it takes effect" step 4, and the band entry in "Site-wide notice of a material change". The Privacy Policy changed in the v1.1 draft, in place (see November 26, 2026 below). The band links `/legal`, the legal index AECI-2237 built.

**Also applied in legal branch 6 (AECI-1363, November 18, 2026), all in place:**

- **AECI-1681, Privacy Policy "Edge request log" and "Debugging record".** "They stop working within days" is replaced, in both, by: "A sign-in link stops working within a day, a confirmation link after 7 days, and a seat invite 14 days after it was last sent." A seat invite re-send keeps its token and moves the expiry forward (`vendor-seat-invites.ts`), so the sentence counts from the last send. Unsubscribe and mute links, which never expire, stay unnamed (ruling 4A, 2026-11-18).
- **AECI-1532, Privacy Policy "Contact details" and "Retention".** A waitlist signup or feedback message keeps the referring page and approximate location from the connection. A waitlist signup also keeps campaign tags, metro area and network provider. Retention now reads "Waitlist and feedback records".
- **AECI-1857, Terms of Service "What the service is".** "Our editorial judgment and search ranking are algorithmic" became "Search ranking is algorithmic. Neither it nor our editorial choices are ever influenced by payment." Chris ruled option B on 2026-11-18. Counsel has not seen it. Q62 may touch it again. **Superseded on November 26, 2026 by item 14.8 (AECI-2230):** the second sentence is replaced by ruling 65's wording.
- **AECI-1894, ranking page 1.1, "A product page".** The order of every list `main`'s product page renders, taken from the code. The redesign's lists (Similar products, the long-list groups, the hero category list, the empty-pair closest matches) and its Browse menu section go into the redesign branch's ranking bump, which becomes 1.2.
- **AECI-1915, `/account` delete text.** The sentence saying published reviews are anonymized now reads "Reviews you've published stay online, but they are no longer linked to your account." That wording is ruling 3 of 2026-11-18. The confirmation dialog says the same ("Your published reviews stay online, but are no longer linked to your account."). The missing space before "Read the Retention section" is back. Both the page and the dialog gained one line for the rest of the Privacy Policy's "Deletion" list, which the screen did not name before (the audit record, an agreement accepted for a company, and the new legal-preservation copy), so "The deletion screen tells you what is kept" holds. The em dash guard for `.html` templates is still open on that issue. **Superseded on November 19, 2026 by ruling 59 (AECI-1972):** both now read "Reviews you've published stay online. They never showed your name or profile, and they are no longer linked to your account. The text stays as written, so anything in it that identifies you will remain visible."

**The gate list after legal branch 6.** Every counsel text item for the documents as they stand today is applied. The Q53 screening disclosure waits for the screening build (ruling 29). Every build issue named on the November 5 list, AECI-1677, AECI-1638, AECI-1665 and AECI-1690 is Done in Linear. AECI-1621 reads On Hold in Linear, though this README records it built on November 16, 2026. Before the first effective date, these remain: AECI-2431, which makes every Managed Plan Agreement version need acceptance at publish (merged December 8, 2026; it must be in the production release), and production card checkout staying off until the effective date (`STRIPE_CHECKOUT_ENABLED` is `"false"` on production). Counsel's sign-off is off the gate list since ruling 95 (AECI-2461, December 9, 2026). The sentences counsel has not seen stay listed on AECI-1363 for the review after revenue. Item 14.13's wording is applied in Vendor Terms 1.5 (AECI-2479, December 11, 2026). The AECI-1870 notice for the day the first versions take effect is built (November 26, 2026), and its band waits for the `/legal` page (AECI-2237). The first effective date needs no 30-day lead since AECI-2478 (ruling 97, December 10, 2026): each document's first version needs only a future date at publish.

On November 6, 2026 **AECI-1625** added one clause to the Privacy Policy's "Vendor claims and seats" bullet: a buyer of Managed subscriptions is asked for their title, and we use the company's legal name on record. An owner seat invited by a colleague has no claim, so checkout asks its title. It went into the v1.1 draft in place, without a bump, because that draft has never taken effect. The "Agreement acceptance records" bullet is left as counsel batch 2 (AECI-1363) wrote it, which says the signer fields go to Stripe with the checkout. Counsel should check the clause with AECI-308.

On November 28, 2026 the Privacy Policy 1.1 draft gained a "Signing in with Microsoft or LinkedIn" section, for AECI-2251 and AECI-2252. It says what each provider shares, what we never request, that the data is held by Supabase and in our database, that it is deleted with the account except the Terms of Service acceptance record, and how to remove our access. "Account details" names all three providers. "How we share data" says a profile picture loads from Google or LinkedIn in the browser, and that a provider learns of a sign-in. The cookie paragraph now says "which sign-in option you last chose". The "Signing in with Google" section is unchanged, because Google's OAuth brand review fixes its wording. It went in place, without a bump, because the draft has never taken effect. **The sign-in code for either provider must not merge before this text.** Counsel has not read the new section. It is question Q75, a wording check, ready to send.

On November 7, 2026 the sign-in page redesign added a paragraph to the Privacy Policy's "Cookies and similar technologies": the sign-in page keeps one word in local storage, the method last chosen, to mark it "Last used". It went into the v1.1 draft in place, without a bump, because that draft has never taken effect. Counsel should check it with AECI-308.

On November 4, 2026 **AECI-1592** added a paragraph to the Privacy Policy's "Cookies and similar technologies": dismissing a notice is the visitor's choice, the browser keeps a per-notice flag, and we remove the flag on the first visit after the notice period ends. It went into the v1.1 draft in place, without a bump, because that draft has never taken effect. Counsel should check it with AECI-308.

On November 26, 2026 **AECI-1870** (ruling 69) widened that paragraph's first sentence, in the v1.1 draft in place, without a bump, because that draft has never taken effect: "You can dismiss a notice about a change to our legal documents, or a notice that they are now in force." Its last sentence now reads "We remove it the first time you visit after that notice's period ends.", which holds for both kinds: the band drops a stored flag once its notice's window has closed, 30 days before and through the effective day for a change notice, 14 days from the effective day for an in-force notice. The change-history line for 1.1 says so. The Privacy Policy has no text hash, so nothing else changes. Counsel has not seen the sentence.

**DMCA designated agent: registered** with the U.S. Copyright Office DMCA Designated Agent
Directory on October 28, 2026 (**AECI-305**, registration number DMCA-1084399), as the role
"Copyright Agent, The WBS Project, Inc." at the address and `copyright@thewbsproject.com` printed in
the Terms' "Copyright complaints" section. The directory entry and the Terms block must stay
identical; change both together. The registration **lapses on October 28, 2029** unless renewed
before then, and a lapse loses the §512 safe harbor for user reviews.

**Arbitration / class-action waiver: decided against** (AECI-312, October 14, 2026). Disputes go
to the courts named above. Rationale is on the issue; revisit if user volume grows.

## Versions and URLs (spec §27.3, AECI-1361)

Every version has a stable URL. The repo is private, so git history is not the public version log.

| What                | Where                                   | URL                          |
| ------------------- | --------------------------------------- | ---------------------------- |
| Current version     | `<name>.md` (this folder)               | `/legal/<slug>`              |
| Current version, at its own address | `<name>.md` (this folder) | `/legal/<slug>/v<version>` |
| Upcoming version    | `versions/<slug>/v<version>.md`         | `/legal/<slug>/v<version>`   |
| Superseded version  | `versions/<slug>/v<version>.md`         | `/legal/<slug>/v<version>`   |

- An archive file is the superseded version's **final text, copied unchanged**, frontmatter
  included. Recover it with `git show <sha>:apps/web/src/content/legal/<name>.md`, where `<sha>`
  is the last commit before the bump.
- The current pointer is the current file's frontmatter `version`. `currentLegalVersion(slug)` in
  `app/legal/legal-content.ts` reads it. The shared agreement map
  (`LEGAL_AGREEMENT_CURRENT_VERSIONS`, `packages/shared/src/api/agreements.ts`) must equal it for
  the vendor terms and the Managed Plan Agreement; a spec checks this.
- Each archive is listed in `LEGAL_ARCHIVES` (`app/legal/legal-manifest.ts`) with its superseded
  date: the date of the commit that bumped the current file. Every `/legal/<slug>/v<version>`
  page is served by one route: a URL matcher (`legal-version-matcher.ts`) and a lazy guard
  (`legal-version-route.ts`) that reads this manifest. A version with no page falls through to
  the 404 route. The manifest also holds them out of the index (`NOINDEX_PATH_PREFIXES`).
- An archive page opens with "This is version X, superseded on <date>. Read the current version."
  It is noindex, canonicalises to the current page, and is not in `sitemap.xml`.
- An **upcoming version** (AECI-1610) is a version committed before it takes effect. It uses
  the same `versions/` slot and URL as an archive. Its entry in `LEGAL_UPCOMING`
  (`app/legal/legal-manifest.ts`) is `{ slug, version, effectiveOn: 'YYYY-MM-DD' }`, and
  `LEGAL_UPCOMING_PATHS` derives from it. **The manifest entry is what makes it upcoming, not a
  frontmatter flag.** A flag would have to be edited out of the text on bump day, and the text
  must stay as published. The file's `effective_date` is `effectiveOn` written out ("March 31,
  2027"). The page opens with "This version takes effect on <date>. Until then the current
  version applies.", linking the current page. It is noindex, canonicalises to the current
  page, gets the egress `X-Robots-Tag`, and is not in `sitemap.xml`, the same as an archive. It
  keeps the static `/legal/*` TTL with no purge. That TTL ends at the effective moment, when the
  page switches by itself (next section).
- **The current page announces it, not the current file.** While an entry is listed, `/legal/<slug>`
  and the current version at its own address show "Version X takes effect on <date>. Read version
  X.", linking the upcoming page. `LegalPage` builds that line from the manifest. **Announcing a
  version never edits the current Markdown file**, and the registry does not ask for a
  `## Change history` line for it. The current files promise that every version is listed under
  Change history, so the page also lists the upcoming version there, from the manifest: a line
  "Version X: takes effect on <date>." right after the body, with the version linked. The
  registry checks `## Change history` is the body's last section, so that line always lands in
  it. The promise holds without a text edit. The current file of an agreement is hashed
  (`LEGAL_AGREEMENT_TEXT_SHA256`), and an acceptance stamped with that hash must keep matching
  the file while the version is in force (the ruling on AECI-1610, 2026-11-12).
- The **current version is served at its own address** too, `/legal/<slug>/v<version>`
  (AECI-1610). A change notice links that address, and on bump day the upcoming file moves into
  `<name>.md`. Without this route the link in every notice already shown would 404 from the
  effective date. So one address serves one version for life: upcoming, then current, then
  archived. The route's guard reads the current version from `LEGAL_CURRENT_VERSIONS`
  (`app/legal/legal-manifest.ts`), because it cannot import the Markdown. The page serves the
  current text and opens with "This address always shows version X. For the version that
  currently applies, see <document title>.", linking `/legal/<slug>`. It does not say the
  version is in force, because a draft's own text says it is not. It is noindex, canonicalises
  to `/legal/<slug>`, gets the egress `X-Robots-Tag`, and is not in `sitemap.xml`. It serves the
  text rather than redirecting, because a notice must link a fixed copy.
- For the vendor terms and the Managed Plan Agreement, `LEGAL_AGREEMENT_UPCOMING_VERSIONS`
  (`packages/shared/src/api/agreements.ts`) mirrors the upcoming entry as
  `{ version, effectiveOn }`. For the Listing Accuracy Policy and the Review Guidelines,
  `LEGAL_POLICY_UPCOMING_VERSIONS` (same file) does the same, because a claim records their
  versions. Specs check each mirror equals the manifest. `agreement-text-hash.spec.ts` requires
  the upcoming agreement file's hash in `LEGAL_AGREEMENT_TEXT_SHA256` from the change that adds
  it, because the version can be in force, and stamped, before bump day (AECI-1689).
- Every current file **ends with** `## Change history`: one list line per version, naming
  `Version X.Y` once. Give the effective date, or say "draft, never in force" for a version that
  never took effect. A superseded version's line links its archive URL and gives its superseded
  date. For example:

  ```markdown
  ## Change history

  - **Version 1.1** (this version): draft, not yet in force.
  - [Version 1.0](/legal/terms/v1.0): draft, never in force. Superseded October 14, 2026.
  ```

  **What a line may contain (AECI-2313, ruling 71).** The version, its status ("this version" and
  "draft, not yet in force", or its effective date), and for a superseded version its archive link
  and superseded date. Nothing else: no summary of what changed, no drafting passes, no counsel. A
  reader of a draft needs one line, and what counsel advised is not public. The record of each
  change goes in this README's dated log and in `docs/LEGAL_COUNSEL_RECORD.md`.
  `legal-versions.spec.ts` fails a line over 25 words or one naming counsel or a drafting pass, in the current file and in any upcoming file.
  It covers all six current files with no exemption since AECI-2319 (December 1, 2026).
  Archived files keep the lines they were published with.

  An upcoming version gets no line in the current file. Its own file carries its final change
  history: "this version", then the old current version linked and superseded on the effective
  date. The registry checks that history as if the file were current (AECI-1689).

- The registry (`app/legal/legal-versions.ts`) checks all of this at module init. It throws, and
  fails `ng test`, on any of these:
  - a version collision, or a file in both manifests;
  - a filename/frontmatter mismatch;
  - a `versions/` file missing from both `LEGAL_ARCHIVES` and `LEGAL_UPCOMING`, or an entry with
    no file;
  - a `LEGAL_CURRENT_VERSIONS` entry that is not the current file's `version`;
  - a second upcoming entry for the same document;
  - an upcoming version not later than the current one, an `effectiveOn` that is not a real
    `YYYY-MM-DD` day, or an `effective_date` that is not that day written out;
  - an archived version not listed, with its link and superseded date, in the change history;
  - a listed version or link that does not resolve;
  - an upcoming file whose own change history, read as current, breaks any of the last two: the
    old current version must be listed with its link and the effective date as its superseded
    date.
- No check reads the clock. An upcoming entry whose date has passed still builds, so `main`
  never turns red on a date. The site switches on the date by itself (next section), and
  `scripts/legal-upcoming-overdue.mjs` prints a CI warning, never a failure, once an entry is more
  than 14 days past its moment.

### The effective date switches by itself (AECI-1689)

From the effective moment, 12:00 UTC of `effectiveOn`, an upcoming version is the current one
with no deploy. One rule decides it everywhere: `legalAgreementVersionInForce`,
`legalReaderVersionInForce` and `legalPolicyVersionInForce`
(`packages/shared/src/api/legal-in-force.ts`).

- **Every document switches only once published: the Vendor Terms, the Managed Plan Agreement,
  the Terms, the Privacy Policy, the Review Guidelines and the Listing Accuracy Policy.** Until
  AECI-1637 (2026-11-13) the Terms and the Privacy Policy switched on their date alone, and until
  AECI-1969 (2026-11-19, counsel Q68, ruling 54) the two policies did. The upcoming
  version needs a `legal_versions` row with the same effective moment ("Publishing an upcoming
  agreement version" below). A row means its change notice went out. No row, no switch, on any
  surface, ever: the page keeps the old version current and keeps saying "takes effect on
  <date>", and new claims and checkouts keep stamping the old version. Publishing is refused in
  demo and production while `LEGAL_PUBLISH_ENABLED` is `"false"`, so each agreement's first
  effective date waits for that release.
- **A policy version is the Vendor Terms change email too (AECI-1969).** The Vendor Terms make
  both policies "part of these terms", so publishing one emails every seat and the billing email
  of each claimed company (`legal-terms-change`), with the version, its effective date, the
  summary, the archived link and the PDF. Every policy version is material and none needs
  acceptance; the API refuses either answer. It may be expedited for the Vendor Terms' two
  reasons. The site-wide band in `notices.json` still announces it to readers, but it is not the
  vendors' notice.
- **What switches.** `/legal/<slug>` serves the new text as current. `/legal/<slug>/v<new>` is the
  current version at its own address. `/legal/<slug>/v<old>` serves the old text, superseded on
  the effective date. The announcement and the extra Change history line stop. A new claim,
  listing request, checkout or grant stamps the new version, its text hash and, for a policy,
  its version on the claim row. The 45-day renewal notice compares against it.
- **How the pages know.** The legal pages have no database. Once the moment of any upcoming version has come,
  the SSR Worker reads `GET /api/legal/published` over the service binding, decides, and hands
  the browser the same answer. If that read fails, the page shows the old version and is cached
  for a minute (`docs/CACHE_STRATEGY.md` §4). Every cacheable page's cache ends at the moment, the
  claim box and the docs included, so no purge is needed.
- **A daily warning.** The data-quality digest lists `legal_agreement_unpublished` when an upcoming
  version of any publishable document (the two policies included since AECI-1969) is 30 days or
  less from its moment, or past it, with no publish. Publish it or
  move the date. A document's first version may still be published up to its moment, because it
  needs only a future date (AECI-2478, ruling 97).

### Which policy version a company is on (AECI-1969, counsel Q68, ruling 54)

A claim records the Listing Accuracy Policy and Review Guidelines versions its box named
(`agreement_acceptances.listing_accuracy_version` / `review_guidelines_version`), and so does an
owner's Vendor Terms acceptance on the portal screen (AECI-1677). Counsel: a company stays bound
to that version until we follow the change process. So a company is on the **newest** of:

- the version its latest Vendor Terms acceptance recorded (a claim or a portal accept; a claim
  older than the policy columns recorded none and is skipped); and
- each published version whose effective moment has passed **and** whose change email reached
  that company (`legal_notice_deliveries.status = 'delivered'`).

A company the email did not reach (no address, dropped, expired, or claimed after the fan-out)
stays on its earlier version. A re-send before the moment reaches it, because the re-send queues
every company not yet delivered. After the moment, only the next version's email moves it on.
No new row is written: the acceptance row and the delivery row are the record, and
`companyPolicyVersion` (`packages/shared/src/api/policy-binding.ts`) reads them. The admin
Billing tab of each company shows the answer, with any version it missed and the one coming next
(`GET /api/admin/vendors/:id/billing`, `policy_versions`). The public page and a new claim follow
the version in force (`legalPolicyVersionInForce`), which is the same for everyone.

**The first in-force version is a new number (AECI-2479, ruling 101).** The first in-force version of every legal document takes a new version number. A draft's number is pinned as undated for good, and a publish accepts only an upcoming version later than the current one.

**When to bump.** Once a version is in force (`effective_date` set), any text change is a new
version: bump and archive. While a document is still a draft that never took effect, a wording
fix may be made in place without a bump; update `last_updated`. AECI-1361 did this for the four
launch documents when it replaced the "public commit log" sentence.

**Announcing a version is not a text change to the current one.** It adds the new file and the
manifest entry only. Never edit the current file to announce it: for an agreement that changes
the hashed text of a version in force.

**When the change materially affects how we use personal data, add the notice first.** Add the entry to
`notices.json` and deploy it at least 31 days before the effective date. If that date is missed, move
the effective date. See "Site-wide notice of a material change" below. A document's first version is
not a change, so it takes no change-band entry (AECI-2478, ruling 97). The in-force band covers it.

### The Plans page is versioned too (AECI-1619)

`/docs/vendors/plans` is not a legal page, but a checkout or grant acceptance records it (counsel
ruling 16, and the Managed Plan Agreement's "We record the Plans page as it stood when you
accepted"). So it joins the versioned set, with its own rules. The governing doc is
`docs/STAGE_2_PRODUCT_DOCS_SPEC.md` §4, and the how-to is `apps/web/src/content/README.md`.

- **A rendered snapshot per version, not a copy of the source.** The page is Markdown plus code
  widgets: the plan cards, the comparison table built from `TIER_CAPABILITIES`, and the prices. So
  each version's file, `content/docs/vendors/versions/plans/v<version>.md`, prints them as
  Markdown (`plans-snapshot.ts`, written by `pnpm docs:plans-snapshot`). The current version has a
  file too, so every stored hash resolves. The acceptance row stores the version and the file's
  SHA-256 (`PLANS_PAGE_SHA256`).
- **`## Versions`, not `## Change history`.** The live page lists each version just before
  `## Related`, with its recorded date (`PLANS_PAGE_RECORDED_ON`). The section is left out of the
  snapshot, so a new line does not change an older hash. `buildDocsManifest` checks it the way
  `legal-versions.ts` checks a change history.
- **Every content change bumps.** There is no draft window. Acceptances can already reference the
  page, so any change to its copy, the cards, the table, a capability or a price is a new version.
  `plans-snapshot.spec.ts` fails until the bump is done. Never edit an older version's file.
- **The archive route.** Each version is served at `/docs/vendors/plans/v<version>`. It is
  noindex, canonicalises to `/docs/vendors/plans`, and is not in `sitemap.xml` or the docs search.

### The ranking page is versioned too (AECI-1621)

`/docs/trust/how-ranking-works` is not a legal page either. The Terms of Service link it for
"Payment never changes the order in which products are listed or returned in search" (since
November 26, 2026, item 14.8), with "If that page and these terms conflict, these terms control", and the
Vendor Terms link it too. Counsel Q23 asks that we can show what the page said on any past date. So
it joins the versioned set, on the Plans pattern with three differences. The how-to is
`apps/web/src/content/README.md`.

- **A copy, not a rendered snapshot.** The page is plain Markdown with no widgets. Each version's
  file, `content/docs/trust/versions/how-ranking-works/v<version>.md`, is the page's body with the
  `## Versions` section left out.
- **No hash.** No acceptance stores this page's version, so there is nothing to hash. Its constants
  live in `apps/web/src/app/docs/ranking-page-versions.ts`, not in `@aeci/shared`.
- **Every content change bumps, a typo included.** `ranking-page-versions.spec.ts` fails until the
  bump is done. The `## Versions` line names what changed. Never edit an older version's file.

The archive route is `/docs/trust/how-ranking-works/v<version>`, on the same terms as Plans.

Version 1.1 (November 18, 2026, legal branch 6) says what a paid plan does change and adds the order of each product page list `main` renders. The redesign branch, which also cut a 1.1 for its Browse menu, renumbers its bump to 1.2.

Version 1.2 is still unpublished, so on November 26, 2026 item 14.8 (AECI-2230) was folded into it in place, live page and archive copy together, with no 1.3. It replaces the 1.1 sentence "It changes what a page says, never where it appears" with ruling 65's wording.

On November 27, 2026 AECI-2090 added one sentence to 1.2's search section, in place, live page and archive copy together, with no 1.3: a search also matches the names of the products a connecting product, such as a Sync Service, connects. The field orders nothing, so the payment promise is unchanged.

Version 1.3 (December 4, 2026, AECI-2346) is a new version, not a fold into 1.2, because 1.2 reached production on November 30, 2026. It states the order of the "Through {platform}" group, "Products on {product}" and the "Data it holds" list, and says the data a product holds never changes where a listing appears (`docs/STAGE_1_5_SPEC.md` §14.14). 1.2's file is now frozen by its hash. Chris approved freezing 1.2 and publishing 1.3 on 2026-12-03, so AECI-1894's "record 1.2's hash when Chris approves" note is closed. A later wording change to the 1.2 text becomes 1.4. The recorded date is meant to be the epic batch's merge to `main`. If that day moves, change it in the four places `ranking-page-versions.ts` names.

On December 4, 2026 Chris ruled that one sentence of 1.3 changes in place, live page and archive copy together, with no 1.4 (AECI-2382). 1.3 went live that day, so it was early enough. The host's section on a product page was renamed from "Extensions built within {product}" to "Products built within {product}". The sentence before: "**Extensions built within** a product, and the products an extension is **Built within**, are listed A to Z by name." After: "**Products built within** a product, and the products an extension is **Built within**, are listed A to Z by name." The order it states is unchanged. The recorded date stays December 4, 2026, and the frozen 1.0, 1.1 and 1.2 files are untouched.

Version 1.4 (December 7, 2026, AECI-2407) is a new version, because 1.3 went live on December 4, 2026. Chris ruled on 2026-12-07 that integrations a connector delivers join the **Through** group, in their own groups by connector (`docs/STAGE_1_5_SPEC.md` §14.10). 1.4 adds one sentence to the **Through** bullet: "Integrations in it that run through a connector tool come after the others, grouped by connector in the same order as the connector groups above, with the same order inside each group." The order it states reads no plan. 1.3's file is now frozen by its hash. The recorded date is meant to be the day AECI-2407 merges to `main`. If that day moves, change it in the four places `ranking-page-versions.ts` names.

Version 1.5 (December 8, 2026, AECI-2433) is a new version, because 1.4 merged to main first. It comes from the help center audit of 2026-12-07. Chris ruled option B that day: the **Products** sort on the category, audience, phase and trade lists drops its integration-count tie-break, so a product-count tie falls to the name, A to Z. A term's integration count moves with which products carry it, and only a paid plan can tag audiences, phases and trades, so a Managed tag could move a term through that tie-break. Ruling 63 (AECI-1836) accepted product count only. 1.5 also names the lists earlier versions left out despite the "every list" opening: the lists of categories, audiences, phases and trades, the products on a vendor page, the reviews on a product page, the types of data on a pair page, and the order of the search and browse filters. It corrects which listings with a description come last (`tierFrom` in `packages/shared/src/listing-tier.ts`). It adds to "What a plan does not buy" that payment never changes a product's or a vendor's place in the order of any other list, and that a paid plan can change how many products a trade, audience or phase shows, and so where it sits in a list ordered by product count. 1.4's file (AECI-2407) is now frozen by its hash. The legal agent read the draft on 2026-12-08: verdict `text`, with two changes, both applied. It supplied the sentence on trades, audiences and phases. It asked whether the automated ranking check covers every ordering code path. It does not: the registry scan in `apps/api/src/lib/on-page-ordering-firewall.spec.ts` (block 7, AECI-1841) calls itself "a tripwire, not a proof", and misses a comparator written without `orderBy`, `.sort(` or `.toSorted(` and any `lib/` file not listed in `PUBLIC_READ_LIB`. So "whether this page names that list or not" was dropped from the sentence and from the Versions line.

## Change workflow (spec §27.2)

Most changes to these files start as a code change somewhere else. `docs/LEGAL_IMPACT_REVIEW.md`
maps each behaviour the app changes to the section here that describes it, and every plan and PR
states a `Legal impact` verdict against it. A `text` verdict is step 1 below.

To change a legal document:

1. **Proposed change** — identify the needed update (regulatory change, terminology fix, a new
   feature requiring a policy update).
2. **Linear issue** — open one describing the rationale, scope, and urgency.
3. **Branch + PR** — commit the text change on a branch; open a PR linking the Linear issue.
   Reviewers (and counsel) can read the rendered change from the diff, or by running the branch locally. There is no per-PR preview deploy (retired 2026-10-10, AECI-1268).
4. **Owner review** — Chris rules on the wording; record the ruling in
   `docs/LEGAL_COUNSEL_RECORD.md` and the Linear issue. No counsel review is needed before an
   effective date (ruling 95). Ask counsel only when Chris wants a question answered.
5. **Bump frontmatter** — increment `version`, set `effective_date`, keep `counsel_approved_by` /
   `counsel_approved_on` saying the read was waived (never claim an approval that did not
   happen), update `last_updated`, and remove the draft notice. Archive the
   superseded text and add its `## Change history` line in the same PR (see above). For the
   vendor terms or the Managed Plan Agreement, add the new version to
   `LEGAL_AGREEMENT_EFFECTIVE_ON` with the same day (AECI-1677). The first effective date of
   either agreement is always a new version number: the draft versions stay undated for good.
6. **Merge** — the new version goes live on the next deploy.
7. **Close the Linear issue** — link the merged PR and note the effective date.

When a change materially affects users, see §27.4 and the next two sections.

## Announcing a new version before it takes effect (spec §27.3, AECI-1610)

Use this when a version is published ahead of its effective date, so a notice can link it. Run the
steps in this order.

1. **Prepare the text on a branch.** Copy the current `<name>.md` to `versions/<slug>/v<new>.md` and
   make the change there. Set `version` to the new version, `effective_date` to the effective day
   written out ("March 31, 2027"), and `last_updated`. Pick an effective date at least 31 days after
   the day you expect to deploy. A document's first in-force version needs only a date after the
   day you expect to publish it (AECI-2478, ruling 97). Leave a day for the deploy and the PDF run.
   Write its `## Change history` as it will read once it is current:
   the new version is "this version", and the old one links `/legal/<slug>/v<old>` with the
   effective date as its superseded date. The file then moves unchanged on bump day, so the text
   published ahead is the text that takes effect. **For an agreement, the date is fixed once the
   version is published** (next section): never edit its `effectiveOn` after that. A wrong date
   means a new version.
2. **Register it in the same branch.**
   - Add `{ slug, version, effectiveOn: 'YYYY-MM-DD' }` to `LEGAL_UPCOMING` in
     `app/legal/legal-manifest.ts`. This alone puts the announcement on the current page.
   - Import the file in `app/legal/legal-content.ts` and add it to `ARCHIVE_SOURCES`.
   - For the vendor terms or the Managed Plan Agreement, add the same `{ version, effectiveOn }` to
     `LEGAL_AGREEMENT_UPCOMING_VERSIONS` (`packages/shared/src/api/agreements.ts`). For the Terms
     or the Privacy Policy (AECI-1637), add it to `LEGAL_READER_UPCOMING_VERSIONS` in the same
     file. They have no text-hash map.
   - Do **not** edit the current `<name>.md`.
   - For the vendor terms or the Managed Plan Agreement, add the file's hash to
     `LEGAL_AGREEMENT_TEXT_SHA256` under the new version (`agreement-text-hash.spec.ts` prints it
     when it is missing). For the Listing Accuracy Policy or the Review Guidelines, add the same
     `{ version, effectiveOn }` to `LEGAL_POLICY_UPCOMING_VERSIONS`.
   - If the change is material, add the `notices.json` entry (next section). A document's first
     version is not a change, so it takes no change-band entry. The in-force band in step 7 covers
     it.
3. **Merge and deploy to production** at least 31 days before the effective date, or for a first
   version before the day you publish it. The page goes live at `/legal/<slug>/v<new>`. Publish it next ("Publishing an upcoming agreement version"
   below): without a publish no document switches, the two policies included since AECI-1969.
4. **On the effective moment, nothing to do.** At 12:00 UTC of the effective day the site switches
   to the new version by itself ("The effective date switches by itself" above). Check
   `/legal/<slug>` shows the new version after the moment.
   - **For a document's first in-force version, an email goes out too** (AECI-1870, ruling 69).
     The 12:00 UTC tick runs the `legal_first_effective_notice` job. It finds every document
     whose first in-force version took effect at that moment and emails every unbanned account
     one `legal-first-effective` notice listing them, with the owner-seat line about accepting
     the Vendor Terms when they are in the list. A later version gets no such email, and a
     moment more than 7 days old is never sent. Nothing to run. Check it went out as
     `docs/runbooks/legal.md` "The day the first versions take effect" says.
5. **Clean up within two weeks, in one change.** For a version that switched, it changes no page
   and no stamp: the switch already shows exactly what this change builds
   (`legal-bump-equivalence.spec.ts`). Run these steps in order:
   - **First, for any document (the two policies included since AECI-1969), confirm the switch happened.**
     `/admin/legal` on production must show the version published with the same effective date
     as the entry (no "will not take effect" alert), and its change notice delivered. If it does
     not, do NOT clean up: this change would make the version current with no notice sent. Move
     the effective date instead, and publish.
   - Move `versions/<slug>/v<new>.md` into `<name>.md` byte for byte, and delete the `versions/`
     file. Its change history was written in step 1, so nothing in it changes.
   - Archive the old current text unchanged at `versions/<slug>/v<old>.md`, with a `LEGAL_ARCHIVES`
     entry whose `supersededOn` is the effective date. Fix the imports in `legal-content.ts`.
   - Remove the `LEGAL_UPCOMING` entry, and the `LEGAL_AGREEMENT_UPCOMING_VERSIONS`,
     `LEGAL_READER_UPCOMING_VERSIONS` or `LEGAL_POLICY_UPCOMING_VERSIONS` entry.
   - If this lands on the effective day itself, leave the version's `notices.json` entry in place:
     the band runs through that whole day, and `legal-notices.spec.ts` accepts a notice for the
     version that is now current. On any later day, remove it here (step 6).
   - Set the slug's `LEGAL_CURRENT_VERSIONS` entry to the new version. The notice's link
     `/legal/<slug>/v<new>` then keeps serving the same text as the current version, and
     `/legal/<slug>/v<old>` serves the archive.
   - For the Terms or the Privacy Policy, set `LEGAL_READER_CURRENT_VERSIONS` to the new version,
     append it to `LEGAL_READER_KNOWN_VERSIONS`, add its day to `LEGAL_READER_EFFECTIVE_ON` (never
     `null`, as for the agreements) and remove its `LEGAL_READER_UPCOMING_VERSIONS` entry (all in
     `agreements.ts`). Confirm the switch happened first, as for an agreement above.
   - For the vendor terms or the Managed Plan Agreement, set `LEGAL_AGREEMENT_CURRENT_VERSIONS` to
     the new version and append it to `LEGAL_AGREEMENT_KNOWN_VERSIONS`. Its
     `LEGAL_AGREEMENT_TEXT_SHA256` entry is already there from step 2, and the file moved byte for
     byte, so it does not change.
   - In the same file, add the new version to `LEGAL_AGREEMENT_EFFECTIVE_ON` with its
     `effectiveOn` day (`'YYYY-MM-DD'`), the day its `effective_date` writes out (AECI-1677). This
     is how the API knows the version is in force. Never date a version listed there as `null`:
     each was accepted as a draft. `agreements.spec.ts` and `legal-page.component.spec.ts` fail
     until the entry matches the file.
   - For the Listing Accuracy Policy or the Review Guidelines, set `LEGAL_POLICY_CURRENT_VERSIONS`
     to the new version, append it to `LEGAL_POLICY_KNOWN_VERSIONS`, and remove its
     `LEGAL_POLICY_UPCOMING_VERSIONS` entry (same file). A claim records those two versions. The
     Terms and the Privacy Policy use the `LEGAL_READER_*` maps above, not these.
   - Deploy it through the normal release. There is no deadline: no spec fails when the date
     passes. More than 14 days after the moment, the `Legal bump reminder` CI step prints a
     warning on every run until this lands. It never fails a check.
6. **Once the effective day is over, remove the `notices.json` entry.** The band closed at the end of
   that day (UTC), so a closed entry renders nothing. This is tidying, and can ride the cleanup
   change in step 5.
7. **For the first in-force versions, add the in-force band in the cleanup change** (AECI-1870,
   ruling 69). Add one `kind: "in-force"` entry naming every version that took effect at the moment
   ("Site-wide notice of a material change" below). It runs from the effective day for 14 days, so
   land the cleanup on the effective day to show all 14. Remove it once those days are over. The
   `/legal` page it links shipped with AECI-2237.

## Publishing an upcoming agreement version (AECI-1688)

For the Vendor Terms and the Managed Plan Agreement, since AECI-1637 (2026-11-13) for the
Terms of Service and the Privacy Policy too (see "Publishing a Terms or Privacy version" at the
end of this section), and since AECI-1969 (2026-11-19) for the Listing Accuracy Policy and the
Review Guidelines (see "Publishing a policy version"). Publishing records the announcement in
D1 (`legal_versions`, `docs/DATABASE_SCHEMA.md` §8.6i): a summary of the changes, the two flags
(material, needs acceptance; since AECI-1977 an agreement or policy is always material), and the fingerprint of a PDF a customer can save. A material version's publish
also emails the change notice (`legal-terms-change`, AECI-1620) to every affected company. The
vendor acceptance screen (AECI-1677) and the sign-in Terms acceptance (AECI-1637) read the record too. Since AECI-1689
the record is also what lets the version become current at its moment: an unpublished agreement
version never switches. ADR 0054 is
the decision. Run the steps in this order, once per tier.

1. **Commit the upcoming file and its manifest entries.** Steps 1 and 2 of "Announcing a new
   version before it takes effect" above: `versions/<slug>/v<new>.md` with its `effective_date`
   filled, the `LEGAL_UPCOMING` entry, and the same `{ version, effectiveOn }` in
   `LEGAL_AGREEMENT_UPCOMING_VERSIONS`. The publish reads the version and the day from that map,
   never from the form. Pick an effective date at least 31 days after the day you expect to
   publish. A document's first version needs only a future date (AECI-2478, ruling 97). The card
   on `/admin/legal` says which kind each upcoming version is.
2. **Deploy** to the tier: staging from `main`, production through `promote-to-prod`. The page
   lists only versions in the deployed map.
3. **Run the PDF workflow** for that tier, dispatched from `main`: `.github/workflows/legal-pdf.yml`
   with the slug, the version and the env (`docs/CICD_PLAN.md` §11a-ter). It refuses any other
   branch. It prints the version with its title, "Version X, effective <date>", absolute links
   and a footer with the version's URL and page numbers, and uploads it to
   `legal/<slug>/v<version>.pdf` in the tier's uploads bucket, `aeci-uploads-<env>`. It fails when
   `effective_date` is blank. It never overwrites a file that is already there. A production run
   waits for the `production` reviewer.
4. **Check the PDF before you publish.** The run's summary names the commit (`github.sha`), the
   slug, the version, the env, and the stored object's sha256 and size. Confirm that the upcoming
   file at that commit is the text the tier serves at `/legal/<slug>/v<version>`: the commit must
   be the one deployed to that tier, or one with the same upcoming file. Then open the PDF. On the
   run's page in GitHub Actions, the Artifacts section at the bottom holds a zip named
   `legal-pdf-<slug>-v<version>-<env>` with the PDF in it. From a terminal, the same download is:

   ```bash
   gh run download 19234567890 --name legal-pdf-vendor-terms-v1.4-staging --dir legal-pdf
   ```

   Here `19234567890` is the run id from the run's URL, the name is the artifact's (slug
   `vendor-terms`, version `1.4`, env `staging` in this example), and `legal-pdf` is the folder it
   is saved to. Read the title, the "Version X, effective <date>" line, the footer and a few links.

   **A wrong PDF found before publishing** is removed and printed again, because the workflow
   never overwrites. Delete the object from the same tier's bucket, then re-run the workflow:

   ```bash
   pnpm --filter @aeci/api exec wrangler r2 object delete aeci-uploads-staging/legal/vendor-terms/v1.4.pdf --remote
   ```

   The path is the bucket `aeci-uploads-staging` (use `aeci-uploads-production` or
   `aeci-uploads-demo` for those tiers) followed by the key `legal/vendor-terms/v1.4.pdf`, which is
   `legal/<slug>/v<version>.pdf` for the version you printed. It needs Cloudflare credentials for
   the AEC account with R2 write access.

   **After publishing, never move the effective date either.** The row records the moment. If a
   later commit changes the `effectiveOn` of `LEGAL_UPCOMING` or `LEGAL_AGREEMENT_UPCOMING_VERSIONS`,
   the row no longer matches and the version takes effect NOWHERE: the page keeps the old version,
   new acceptances keep stamping it, and the acceptance screen asks nothing (AECI-1689). The card on
   `/admin/legal` then says so, and the digest lists `legal_agreement_date_moved`. Move the entry back
   to the published date. A different date needs a new version, announced and published again.

   **After publishing, never replace the stored PDF.** The `legal_versions` row records its sha256,
   and every reader of the file re-hashes it. A replaced file no longer matches the record. If the
   published text is wrong, that is a new version.
5. **Publish on `/admin/legal`** on that tier. For a Vendor Terms version, answer "Does it need
   acceptance?" (no default). **The Managed Plan Agreement card does not ask it (AECI-2431,
   ruling 91, 2026-12-07):** every version needs acceptance from customers who pay monthly, so
   the card says so, sends it, and the API refuses a version without it. Write one summary line
   per change (1 to 10 lines, each up to 300 characters, plain text with
   no tabs or hidden characters), and give an expedited reason only for a later Vendor Terms or
   policy version inside 30 days. **A document's first version is never expedited (AECI-2478,
   ruling 97, 2026-12-10).** Its card hides the expedited question and says it needs only a
   future date. When it takes effect inside 30 days, the row records `short_window_reason`
   `first_version`, and the published card shows "Less than 30 days because: It is the first
   version of this document". The change email still goes out (ruling 62), and it states no
   notice period. **Every agreement version is a material change and is emailed (AECI-1977,
   ruling 62, 2026-11-20):** both agreements promise the email for every new version, so the
   card does not ask, and the API refuses "not material". A version that only fixes an error
   still gets the email; say so in the summary ("This version fixes a typo. Nothing else
   changed."), and give the "fixes an error" reason only if a later version must take effect
   sooner than 30 days. The Terms of Service and the Privacy Policy still ask "Is this a material change?". The
   confirmation says what each answer causes. A publish cannot be undone. The summary lines go
   into the email word for word.
6. **Check the change notice on the card** (every agreement version), after a minute and a
   Refresh. It should say "The last send queued N companies". The Vendor Terms notice goes to
   every unbanned seat and the billing email of every company with a seat. The Managed plan
   notice goes to the owner seats and the billing email of every company with a live
   subscription, grants and complimentary included. Each email carries the version and date, the
   summary, a link to `/legal/<slug>/v<version>` and the PDF. Over the next hour "Delivered"
   should reach "Companies queued" and "Not yet delivered" should reach 0. Every company listed
   under "Companies not reached" has its reason beside it. Fix the cause and press "Send the
   notice again": it queues only the companies not yet delivered and never emails an address
   twice for one company. `docs/runbooks/legal.md` "A legal change notice did not go out" has
   the checks. Staging delivers every notice to the support inbox, so a staging publish is the
   rehearsal. A notice can only go before the effective moment: after it, the re-send is
   refused and a queued retry sends nothing. A first version published a day ahead leaves little
   time, so finish the checks and any re-send before 12:00 UTC of the effective day.

The publish refuses, in this order: publishing off on the tier (`LEGAL_PUBLISH_ENABLED`), a
version that is not the upcoming one, a version already published, an effective moment that has
already passed (move the date; an expedited reason does not help) or is less than 30 days away
(move the date, or expedite a Vendor Terms or policy change), and a missing, non-PDF or over-5 MB
file. "Less than 30 days away" applies only to a later version. A document's first version needs
only a future moment (AECI-2478, ruling 97). It is first when no `legal_versions` row of the
document names another version, whatever its moment, and no committed version of it has an
effective day. So once any version of a document is published, every later one needs 30 days,
even before the first takes effect.

**The effective moment is 12:00 UTC on the `effectiveOn` day.** Not midnight: 00:00 UTC is the
evening before in the Americas, which would start a version early there and shorten the 30-day
notice. Noon UTC falls on the named day from UTC-12 to UTC+11. `legalEffectiveAtMs`
(`packages/shared/src/api/legal-moment.ts`) is the one conversion. It sets
`legal_versions.effective_at` and measures the 30-day window a later version needs. Anything else that has to know when
a version takes effect should call it rather than build its own date.

### Publishing a Terms or Privacy version (AECI-1637)

The steps are the ones above, with these differences.

- **Slug and maps.** Dispatch the PDF workflow with slug `terms` or `privacy`. The upcoming entry
  goes in `LEGAL_READER_UPCOMING_VERSIONS`, not the agreement map. Until a row publishes the
  version it never switches, so the Terms' first effective date waits for the release that turns
  `LEGAL_PUBLISH_ENABLED` on.
- **The notice goes to accounts, not companies.** A material publish emails every unbanned
  account holder (`legal-account-change`, no unsubscribe link: it is a legal notice), with the
  summary, the version link and the PDF. The card says "accounts". `docs/runbooks/legal.md`
  "A legal change notice did not go out" has the checks.
- **Window and expedite.** The 30-day window applies to every later version, because the Terms
  promise 30 days for a change. No reader document can be expedited, so a later version dated
  inside 30 days means moving the date. The first in-force version is not a change and needs
  only a future date (AECI-2478, ruling 97, counsel Q60).
- **Set `material` to Yes** when the change materially affects users: new data collection,
  wider use of personal data, a new restriction, or a change to how they may use the service. A
  wording fix or a correction that changes nothing for them is No, and sends nothing. When in
  doubt, ask counsel before publishing: a publish cannot be undone, and the 30-day banner
  (`notices.json`) is separate.
- **Set `requires_acceptance` to Yes only for a Terms change that reduces a reader's rights.**
  Signing in is the acceptance (ruling of 2026-11-13): the login page and the sign-in dialog
  always say "By signing in, you agree to our Terms of Service and Privacy Policy." A version with Yes needs more
  (counsel Q63, ruling 53, built 2026-11-19). At each account holder's first sign-in after it
  takes effect, `/auth/terms` shows one unticked box, "I have read and accept the updated Terms
  of Service." The version applies to that account only once they tick it, never on continued
  use, and the email says so. Until then the earlier version applies. A reader who leaves
  without ticking stays signed in on the earlier version, and the next sign-in asks again. An
  account created by that sign-in never sees the box. Nothing else is blocked, and a live
  session is not interrupted. A Terms change that does not reduce rights is material at most, and binds by
  continued use. **Privacy never takes it.** The form hides the
  question and the API refuses `requires_acceptance` for a Privacy publish: a Privacy change
  gets the email and the 30-day window and nothing else.
- **Check the card** for "Accounts queued", "Delivered" and "Accounts not reached", and the
  account count in "The last send queued N accounts". The count is of every unbanned account.
- **After the effective moment** every sign-in records the acceptance of the new Terms version,
  once per account. With Yes, the record is the ticked box, not the sign-in line. The acceptance records are in `terms_acceptances`
  (`docs/DATABASE_SCHEMA.md` §8.6k).
  They are kept for the life of the account plus 6 years, even after deletion, and the IP
  address and browser go at 90 days. The legal retention prune deletes them six years after
  the account's `account.deleted` audit row (AECI-1718). The Privacy Policy "Agreement acceptance records" names
  this record. The sign-in line's text is `SIGN_IN_TERMS_LINE`: change it only with the legal
  text, and the record stores the exact text shown. The box label is `TERMS_CHANGE_BOX_LABEL`
  (`packages/shared/src/api/agreements.ts`) and follows the same rule.

### Publishing a policy version (AECI-1969, counsel Q68, ruling 54)

The steps are the agreement steps above, with these differences.

- **Slug and maps.** Dispatch the PDF workflow with slug `listing-accuracy` or
  `review-guidelines`. The upcoming entry goes in `LEGAL_POLICY_UPCOMING_VERSIONS`. Until a row
  publishes the version it never switches, on the page or in a new claim.
- **The notice is the Vendor Terms notice.** The Vendor Terms make both policies "part of these
  terms", so the publish emails every unbanned seat and the billing email of every claimed
  company (`legal-terms-change`), with the summary, the version link and the PDF. The card says
  "companies".
- **No questions.** Every policy version is material, because the Vendor Terms promise the email
  for every change, and none needs acceptance. The card asks neither, and the API refuses
  `material: false` and `requires_acceptance: true` for a policy.
- **Window and expedite.** The 30-day window applies to every later version. Like the Vendor
  Terms, a later policy version may take effect sooner when the law requires the change or it
  corrects an error. A policy's first version needs only a future date and is never expedited
  (AECI-2478, ruling 97). The policies have no effective-day map, so only their
  `legal_versions` rows decide which version is first.
- **Check the card** for "Companies queued", "Delivered" and "Companies not reached". A company
  not reached stays on the version it accepted ("Which policy version a company is on"). Send
  the notice again before the effective moment to reach it.

## Runbooks behind these promises (AECI-1622, AECI-1674)

Some sentences here are promises about what we do when something happens. The procedure for each is in
`docs/runbooks/legal.md`. Change the runbook when the promise changes.

| Promise | Document and section | Runbook |
|---|---|---|
| We disclose identifying information only in response to legal process, and tell the user first where the law permits | Privacy Policy "How we share data"; Terms of Service | "Subpoena or legal process for a reviewer's identity" |
| Single-use links stop working: a sign-in link within a day, a confirmation link after 7 days, a seat invite 14 days after its last send | Privacy Policy "Edge request log" and "Debugging record" | "Data breach (Fla. Stat. 501.171)", recorded checks |
| We promptly notify the poster, forward a counter-notice, restore between 10 and 14 business days after it unless a court action is filed, and keep a log of every notice and counter-notice | Terms of Service "Copyright complaints" | "Copyright notice or counter-notice" |

### The acceptance evidence chain (AECI-1680)

Every acceptance of these agreements is a row in `agreement_acceptances`. Each night at 18:00 UTC
a job writes the SHA-256 fingerprint of every new or changed acceptance and grant row to a
hash-chained file in the `UPLOADS` R2 bucket under `evidence/acceptance-chain/`, and DigiCert
timestamps each file (ADR 0057). The files hold fingerprints and fields that are not personal,
never the rows, and the IP address and browser are not in the fingerprint. To prove an acceptance
was not edited, run `pnpm --filter @aeci/api ops:verify-acceptance-chain -- --env production`.
The steps are in `docs/runbooks/legal.md` "Prove an acceptance was not edited". No page promises
this record, so a change to it needs no new legal version.

## Site-wide notice of a material change (spec §27.4, AECI-1592)

The Privacy Policy promises a notice on every page for 30 days before a material change takes effect,
naming what changes and linking to the new version. `LegalNoticeBand` (`app/legal/legal-notice-band.ts`)
renders it from `notices.json` in this folder. The file ships as `[]`.

**No notice entry without an upcoming version in the manifest.** A notice links to the new version
at `/legal/<slug>/v<version>`, the upcoming page ("Announcing a new version before it takes effect"
above, AECI-1610). `LEGAL_UPCOMING_PATHS` (`app/legal/legal-manifest.ts`) derives from the
`LEGAL_UPCOMING` entries. `legal-notices.spec.ts` fails on any notice whose URL is not listed, and on
one whose `effectiveDate` is not the entry's `effectiveOn`. After the bump it accepts a notice for the
version now current. Add the upcoming version and its notice in the same change, and remove the
notice once the effective day is over. This does not gate a document's first effective date.

Each entry:

```json
{
  "slug": "privacy",
  "title": "Privacy Policy",
  "version": "1.2",
  "effectiveDate": "2027-03-31",
  "effectiveDateLabel": "March 31, 2027",
  "summary": "One line naming what changes."
}
```

- `title` is the document's frontmatter `title`. `effectiveDateLabel` is `effectiveDate` written out.
  The spec checks both, and keeps `summary` to 200 characters.
- The band opens at 00:00 UTC, 30 days before `effectiveDate`, and closes when that date has passed.
- Merging is publishing. Deploy to production at least 31 days before the effective date. A late deploy
  shortens the 30 days, so move the effective date instead.
- A change notice is for a change. A document's first version takes no entry, whatever its date
  (AECI-2478, ruling 97). The in-force notice below covers it.
- Nothing has to happen on either boundary. Every page's cache TTL ends at the boundary
  (`docs/CACHE_STRATEGY.md` §4).
- Remove the entry once the effective day is over (step 6 above). The band runs through that day,
  so do not remove it before the day is over. A closed entry renders nothing.
- `summary` is content, like the Markdown body, so it is not extracted into `messages.xlf`.

**The in-force notice (AECI-1870, ruling 69).** When the first in-force versions take effect, a
second kind of entry says so on every page: "Our legal documents are now in force from {date}." with
a "Read them" link to `/legal`. It is dismissed like a change notice, under its own id
(`in-force@<effectiveDate>`), so a dismissal never hides any other notice.

```json
{
  "kind": "in-force",
  "effectiveDate": "2027-01-15",
  "effectiveDateLabel": "January 15, 2027",
  "documents": [
    { "slug": "terms", "version": "1.2" },
    { "slug": "vendor-terms", "version": "1.4" }
  ]
}
```

- It opens at 00:00 UTC of `effectiveDate` and closes 14 days later. Every page's cache TTL ends at
  both boundaries, as for a change notice.
- `documents` names each version that took effect that day. `legal-notices.spec.ts` accepts the entry
  only when each is the slug's current version (`LEGAL_CURRENT_VERSIONS`), not an upcoming one, and
  the current file's `effective_date` is `effectiveDateLabel`. So add it in the bump-day change (step 7
  above), and remove it once the 14 days are over.
- The band links `/legal`, the legal index AECI-2237 built.
- The day-of email is separate and needs no entry: the 12:00 job sends it (step 4 above).

## Open Government Licence attribution (AECI-1310)

Company facts can come from Companies House under the Open Government Licence v3.0. Its attribution is
not in these files. It is the blanket line in `app/shared/company-facts-note/company-facts-note.ts`,
ruled on 2026-11-04, on the vendor page's sidebar and `/search`. Keep it while any company fact comes from
Companies House. The review app's `docs/company-data-sources.md` is the source register.

## i18n

The markdown body is **content**, not UI strings — it is not extracted into `messages.xlf`. Only
the page chrome (title/meta/labels) is `$localize`-wrapped in `legal-page.ts`. Future localization
adds per-locale files (e.g. `terms-of-service.es-ES.md`) selected by the active locale, not message
catalogue entries.
