# AEC Integrations — Vendor Performance Reporting Specification

**Version:** 0.1 — **build contract** (the decomposition of the three vendor-performance epics)
**Date:** 2026-09-14
**Status:** Build contract, admitted into **Stage 2.5** as the second named exception to its "no new surface area" rule (`STAGE_2_5_SPEC.md` §10). Promotes `docs/design/vendor-performance-direction.md` from discovery draft to a buildable spec; that draft stays as the rationale record and the evidence of the 2026-09-14 repository verification. Decisions in §1.1 were settled with the operator on 2026-09-14.
**Supersedes:** nothing. `STAGE_2_SPEC.md` §2.2 and §8.1(3) list "vendor analytics" as a Verified benefit; this is that benefit's contract.
**Inherits from:** Stage 1 / 1.5 / 2 — every constraint carries. In particular the no-pay-for-placement firewall (`STAGE_2_PAID_TIERS_SPEC.md` §3.2): this surface **reports** attention and never influences it.
**Companion docs:** `ANALYTICS.md` (events, consent tiers — §2, §3), `ADMIN_PANEL_SPEC.md` (`page_views`, classification, caveat envelope — §2, §4.4), `DATABASE_SCHEMA.md` §9 (analytics tables — §3), `API_CONTRACTS.md` §6.14 (vendor portal endpoints — §4), `AUTH_AND_RLS.md` §4 (Layer-1 authz — §4.3), `STAGE_2_REALTIME_SPEC.md` (why this page is not a live scope — §4.3), `STAGE_2_PAID_TIERS_SPEC.md` (the `analytics.view` capability — §4.3), `waf-rate-limits.md` §3b (the AI-crawler allow posture the crawl panel depends on — §2.3).

> **Data-layer note (ADR 0016 / 0021).** Every write goes through `getDb(env)` and a single `db.batch([...])`. The reads in this spec are reads: **no `audit_log` row**, no rate limit (AECI-773), no live-portal scope (§4.3). There is no Prisma, no Postgres, no RLS on app tables.

---

## 1. Overview

**The question the page answers:** *what attention did our listings receive, what did visitors do next, and what should we improve?* It exists so a vendor's founder or marketing lead can decide whether their AECi presence deserves continued investment, and so AECi can show that the information it holds is being seen.

**What it must never do:** claim that paying caused exposure, turn a click into a lead, turn a request into a person, or feed anything back into ranking. The rationale for each of those is in the discovery draft and is not repeated here.

**Integration pages carry equal weight to product pages** in every section. AECi is a directory of integrations; a product-only view of attention misrepresents it. That is why AECI-929 is the first blocker (§3.1).

### 1.1 Decisions (settled 2026-09-14)

| # | Decision | Answer |
|---|---|---|
| 1 | Stage | **Stage 2.5**, all three epics. Admitted under `STAGE_2_5_SPEC.md` §10. |
| 2 | Commercial placement | **Included in Verified.** `analytics.view` is already held by the `verified` tier (`packages/shared/src/entitlements.ts`); no new rung. |
| 3 | Comparative figures (share of catalogue, category percentile) | **None until Stage 3, possibly 4.** The page shows the vendor's own counts only. Recorded in `STAGE_3_SPEC.md` §4. |
| 4 | Privacy policy | **Add a sentence** that aggregate listing statistics are shared with the vendor whose listing they concern, and that **no individual's information is included**. Exact wording in §7.1. |
| 5 | Who sees it inside a vendor | **All seats** (owner and members). |
| 6 | Monthly report delivery | **In-app download only.** Emailed reports are **Stage 4** (`STAGE_3_SPEC.md` §4). |
| 7 | Search consoles | **Google Search Console and Bing Webmaster Tools both in scope.** The operator provisions the GSC service account (shared with AECI-820) and the Bing API key. |
| 8 | Pre-claim history | **Shown**, labelled as the organic baseline recorded before the vendor claimed. |
| 9 | Design fidelity | **Wireframes before any build**, produced with Mobbin under the Anchor-Site Rule. The wireframe issue blocks the page issue. |

> **Amended 2026-10-13, decision 2.** Ruled 2026-10-13: performance reporting is the Insights plan, a rung above Managed. The public pages no longer promise it to Managed (#960). `analytics.view` leaves `verified` when the rung is built; see docs/ROADMAP.md. Decision 1 is also stale: Stage 2.5 was retired as a stage on 2026-10-14, and the three epics sit in the Insights project.

Defaults taken without objection: report days are **UTC**, labelled on the page; nav label **Performance**; route `/vendor/:vendorSlug/performance`.

### 1.2 Issue map & build order

Three epics. Each sub-issue opens with `**Spec section:** §X.Y (docs/VENDOR_PERFORMANCE_SPEC.md)`. **The subsection numbering below is load-bearing — do not renumber without updating the issues.**

| Epic | Anchor | Issue | Surface |
|---|---|---|---|
| **A — Measurement foundation** | §3 | **AECI-930** | Makes the counts attributable and honest. Operator-facing; no new public surface. |
| A | §3.1 | AECI-929 | Pair-page views and crawls attributed to both endpoint products (filed first, High) |
| A | §3.2 | AECI-933 | Outbound-click ownership properties on `external_link_clicked` |
| A | §3.3 | AECI-934 | Vendor self-visit exclusion flag at ingest |
| A | §3.4 | AECI-935 | Consented pair-page view event + `ANALYTICS.md` catalogue fix |
| A | §3.5 | AECI-762 (existing, under AECI-788) | Crawler purpose split; related, not re-parented |
| **B — Search-console channel** | §6 | **AECI-931** | Per-URL search data for the vendor's pages |
| B | §6.4 | AECI-949 | Operator: Google service account (shared with AECI-820) + Bing API key; blocks 936 and 938 |
| B | §6.1 | AECI-936 | Per-URL storage + Google Search Analytics per-page pull (extends AECI-820) |
| B | §6.2 | AECI-937 | Weekly URL Inspection for paying vendors' URLs |
| B | §6.3 | AECI-938 | Bing Webmaster Tools pull |
| **C — The Performance page** | §4, §5, §7 | **AECI-932** | The vendor-facing surface. Blocked by A. |
| C | §5.4 | AECI-939 | Wireframes via Mobbin (blocks the page build) |
| C | §4 | AECI-940 | `GET /api/vendor/performance` + caveat codes + CSV export |
| C | §5 | AECI-941 | The page: route, nav, sections, states, fixtures; rebuilding the overview Views tile, removed 2026-10-13 (§5.6) |
| C | §7 | AECI-942 | Public disclosures: privacy policy sentence + `/methodology` update |

**Build order.**

```
A: 929 → 933 ∥ 934 ∥ 935      (762 runs on its own epic; C reads its output when present)
B: 820 (existing) ∥ 949 (operator credentials) → 936 → 937 ∥ 938
C: 939 (wireframes) → 940 (endpoint) → 941 (page) → 942 (disclosures, same release as 941)
C is blocked by A. C may ship before B; the search-console section then renders its "not yet connected" state (§5.3).
```

### 1.3 Explicitly not in this contract

Comparative figures (decision 3), emailed reports (decision 6), enquiries or any outcome layer (§8), on-site listing impressions in browse and search results (§8), per-vendor history beyond the 400-day `page_views` retention (§3.7), and any capability that touches ranking. Since AECI-1228 that older history survives in the permanent R2 archive (ADR 0050), but the page never reads it. It is read ad hoc, by an operator, with DuckDB.

Monthly usage totals drawn from readers' saved software lists will show on this page, behind the same `analytics.view`. Their contract is `docs/MY_STACK_SPEC.md` §10, not this spec.

---

## 2. Measurement contract

### 2.1 Sources and what each can honestly say

| Source | Consent | What it counts | Use on the page |
|---|---|---|---|
| D1 `page_views` | none (Tier 1, server-side, `ANALYTICS.md` §5) | Every full-document arrival and SPA navigation, including crawlers, with `is_bot` / `bot_name` and the entity ids | **Views and crawls.** The primary source. |
| PostHog product events | opt-in (Tier 3) | `product_viewed`, `external_link_clicked`, and `integration_viewed` (the pair-page view event, §3.4) | **Outbound clicks only.** Never totals: it is a funnel, not a census. |
| Google Search Console | n/a | Per-URL impressions, clicks, CTR, position; per-URL index verdict and last crawl | **Discovery** (§6). Two-to-three-day lag. |
| Bing Webmaster Tools | n/a | Per-URL page and query stats, per-URL last crawl | **Discovery** (§6). Labelled Bing's, never blended with Google's. |

### 2.2 Population and classification

The report reads **one** population definition, the versioned classification record AECI-872 introduces (`ADMIN_PANEL_SPEC.md` §13 D19, agreed 2026-10-14; `DATABASE_SCHEMA.md` §9.7). The record exists since Phase 2 (AECI-1345, 2026-10-21). Older days are filled by the AECI-1444 backfill (`DATABASE_SCHEMA.md` §9.7).

**The report reads the record from its first release (AECI-1445, ruled 2026-10-23).** It is never built on the bare shared predicates first. It applies the same class filter the `/admin/overview` and digest top-products and top-sources tables apply since AECI-1460: a view classed `identified_automation` or `suspected_automation` on its day's latest classifier version does not count (§2.3 rule 1). The filter lives in one module, `apps/api/src/lib/admin-classification.ts`. AECI-940 generalises `automationClassFilterForDay` there to a multi-day window, one latest version per day through `latestVersionPerDay`, and keeps its `NOT EXISTS` shape so unclassified rows survive. The report adds **no third predicate set** and no class rule of its own. It uses the classes as a filter only: it never shows a vendor class counts, a per-row class or reason codes (`ADMIN_PANEL_SPEC.md` §13 D19(g), amended 2026-10-23). Days evaluated under different classifier versions are flagged, never blended, and the version in force is shown in the definitions block (§5.2 item 7).

Rows from 2026-09-07 to 2026-09-12 are degraded (AECI-868) and carry the corresponding caveat when the range includes them.

### 2.3 Counting rules

1. **A view is one `page_views` row** for the vendor's entity that passes `HUMAN`, excludes operator rows (`is_operator`, via `NOT_INTERNAL`) and owner-visit rows (`NOT_OWNER_VISIT`, §3.3), and is not classed as automation (§2.2). The class test drops a row with a `page_view_classifications` row in `identified_automation` or `suspected_automation` on its day's latest classifier version. `unresolved` rows count. A day with no classification rows yet (before the first nightly run, or yesterday until the 00:45 UTC `traffic-classify` run classifies it) counts unfiltered, and the `days_unclassified` note says so (§4.4). Rows from before migration `0068` are NULL and count. Arrival and SPA rows both count; the AECI-743 dedupe key already prevents the double-fire. A DNT/GPC row (`privacy_signal = true`, AECI-1386) has no dedupe key, so a rare double-fire of one counts twice. It also adds no distinct visitor, because it stores no UA hash or ASN.
2. **A crawl is one `page_views` row with `is_bot = 1`** for the vendor's entity, grouped by purpose: **search indexing**, **AI training**, **on-demand assistant fetch**, **preview / social**, **other**. The purpose is `page_views.bot_purpose` (`index`, `training`, `assistant_fetch`, `preview`, `other`), stored at ingest since AECI-762 (§3.5). SEO-tool crawlers are not search indexing, and a read-time allow-list decides which crawlers a group names (§3.5). A row with a NULL `bot_purpose` and `is_bot = 1` has no knowable purpose: it predates migration `0154` and carries a label that mixed purposes. The page shows those rows under the operator label (`bot_name`) and marks purpose as unavailable. A crawl is a request. The page states that it is not indexing, not model inclusion, and not a citation.
3. **On-demand assistant fetches** (`ChatGPT-User`, `Perplexity-User`, `Claude-User`) are reported on their own line: each one means a person asked an assistant a question and the assistant fetched the vendor's page. They are the nearest observable thing to an AI-answer referral. The line reads `bot_purpose = 'assistant_fetch'`. `Claude-User` has its own label from the AECI-1626 deploy forward. `ChatGPT-User`, `Perplexity-User`, `MistralAI-User` and `DuckAssistBot` have their own labels, and every row its purpose, from the AECI-762 deploy forward (classifier `tc-2026.12.1`). Before that, `ChatGPT-User` rows sit under `OpenAI` and `Perplexity-User` rows under `PerplexityBot`, mixed with index crawls, and cannot be split. Since AECI-1301 (migration `0072`, 2026-10-13) each row also stores Cloudflare's `cf_verified_bot_category`, and the report-only traffic classifier maps `AI Assistant` to `purpose_assistant_retrieval` (AECI-872). No vendor-facing count reads it yet, rows before 2026-10-13 have none, and the `cf_verified_bot` boolean is always null (AECI-1348). The verified record is Cloudflare's, kept 90 days since the 2026-10-04 Enterprise move (31 before). The edge request log keeps it for 400 days (ADR 0045, epic AECI-1196): Logpush writes every request, `VerifiedBotCategory` included, to R2 bucket `aeci-edge-log-prod-us` from 2026-10-22, when AECI-1447 started the jobs. The first full day is 2026-10-23. No reader or daily rollup exists yet; that is deferred to a later epic. Days before the first Logpush day are in the manual backfill from 2026-08-31 (AI-assistant fetches, all requests for 31 days, Web Analytics for 184 days), under `graphql-backfill/` in the same bucket. AECI-1448 copied it there and closed the gap with a final pull on 2026-10-24. The pull scripts and column docs are in `scripts/ops/2026-10-ai-assistant-fetch-history/` and `scripts/ops/2026-10-traffic-history/`.
4. **Crawl history for AI crawlers starts 2026-09-09** (AECI-800). The zone-level allow posture in `waf-rate-limits.md` §3b is a measurement dependency; when it changes, the crawl panel changes with no error. The DQ check in §3.5 exists for that, and **AECI-948** (due 2026-09-16) is the operator re-check after the toggle deprecates.
5. **A pair view counts once for each endpoint product**, and **once in the vendor's total** even when the vendor owns both endpoints. Both URL orientations are one pair.
6. **Outbound credit follows destination ownership** (§3.2). A click to the other endpoint's website or to a connector's listing is not a visit delivered to this vendor. Pair-page interest and clicks delivered to the vendor are separate measures.
7. **Unknown is a state, not zero.** Unavailable source, outage, no eligible activity, and degraded telemetry are different states and each has a caveat code (§4.4) and a rendering (§5.3). Missing days are gaps in the chart, never zeroes.
8. **Previous period** is the same-length window immediately before, in absolute counts beside the change. A zero previous period shows counts only, never a percentage.
9. **Pre-claim history is shown** (decision 8), labelled "before you claimed this listing" from the claim's approval date. The page must not present post-claim growth as caused by claiming.
10. **Definition changes are dated** in the definitions block. No growth is computed across a classifier version boundary. The seam is the one `versionSeamFor` in `admin-classification.ts` reports for the operator surfaces (D19(c)).

### 2.4 Privacy

Aggregate only. No individual browsing trail, no visitor-attributed search text, no inferred company identity, no contact details, no per-visitor row. The one text this report carries is the search-console **per-URL query aggregate** (§6.1) — Google's and Bing's own already-aggregated top queries for a page, never joined to a visitor, a session, or a `page_views` row. Country and referrer-source breakdowns apply a small-group floor (fewer than 5 rows in a cell renders as "fewer than 5"), and the floor also applies to the CSV export so a filter cannot reconstruct a suppressed cell. The privacy policy sentence in §7.1 ships in the same release as the page.

---

## 3. Data model — Epic A (measurement foundation)

### 3.1 Pair-page attribution on `page_views` — AECI-929

The contract is the issue. Summary: two nullable product columns holding the pair's endpoints as an **unordered pair** (canonical order), keyed on product ids and never on an integration row id (edges move between `integrations` and `connector_evidenced_pairs`; a pair page with no edge still renders). `product_id` stays NULL on pair rows so the existing XOR readers hold. Partial index mirroring `page_views_product_idx`. Retraction NULLs the side that names the retracted endpoint and keeps the row, so the other endpoint keeps the view. One-time `concrete_path` backfill under `scripts/ops/`, not run against production inside that issue. `home.trending_products` and the admin product breakdown count pair views for both endpoints.

**As built (AECI-929, `ADMIN_PANEL_SPEC.md` §13 D25).**

- Columns `page_views.pair_product_a_id` and `pair_product_b_id`, migration `0067`. Lower id first, compared BINARY. A side whose slug did not resolve is NULL, and a lone resolved id sits in `_a`.
- Two partial indexes, `page_views_pair_a_idx` and `page_views_pair_b_idx`. A per-product read probes both sides, so §5's aggregates read three indexes, not two.
- Ingest derives both ids from `concrete_path`. The pair resolver still sends only the route. This covers SSR arrivals, SPA hops and crawler rows alike.
- Retraction detaches and never deletes, as stated above. The issue text said "delete"; Chris ruled detach on 2026-10-09.
- Per-product readers go through `apps/api/src/lib/product-attributed-views.ts`, which counts a pair view once per endpoint.
- **The vendor-total rule is not built.** No reader groups `page_views` by vendor yet. Rule 5 in §2 ("once in the vendor's total even when the vendor owns both endpoints") belongs to AECI-941, which builds that read. Counting `productAttributedViews` rows per vendor would count such a pair twice.
- The switch date and the backfill status live in `ADMIN_PANEL_SPEC.md` §7.3. That date is the boundary `pair_attribution_starts_at` reports.

### 3.2 Outbound-click ownership — AECI-933

**Amended 2026-10-09 (AECI-933).** The first version of this section predates two pair-card links. AECI-1007 added each endpoint vendor's own listing and docs links. AECI-1158 added the owner's price link. A single "mechanism owner" rule would credit the wrong vendor for both. Chris ruled two things on 2026-10-09. Collect the properties now, ahead of the Performance page. Record facts on the event, and decide credit when the page reads them.

`external_link_clicked` keeps `destination` and `source` and gains five properties. All are identifiers (`ANALYTICS.md` §2). Every one is always present. An unknown owner is sent as `null` and is never omitted.

| Property | Values | Meaning |
|---|---|---|
| `owner_vendor_id` | vendor uuid or `null` | The vendor whose site the link leads to. `null` means unknown. |
| `link_origin` | `vendor` or `aeci` | `vendor` is the owner's own link to its own property. That covers a website, a social profile, a pair side's own listing or docs link, and the owner's price page. `aeci` is the curated listing or docs link AECi shows when neither pair side has set its own. |
| `source_entity_type` | `product`, `vendor` or `pair` | The kind of page the click came from. |
| `source_entity_id` | uuid, or `a:b` for a pair | A pair is `canonicalPairIds(a, b).join(':')` from `packages/shared/src/pair-page-path.ts`. That is the AECI-929 order, so both URL orientations give one key. |
| `link_purpose` | `website`, `docs`, `listing`, `social`, `pricing`, `connector` or `source` | What the link is for. `pricing` is new in this amendment. `connector` is reserved. `source` is AECI-1614's correction source link. |

Owner per surface:

| Surface (`source`) | Link | `owner_vendor_id` | `link_origin` | `link_purpose` |
|---|---|---|---|---|
| `product_detail` | the product website | the product's primary vendor, else `null` | `vendor` | `website` |
| `product_detail` | the integrations page and API docs links under Resources (AECI-1309) | the product's primary vendor, else `null` | `vendor` | `listing` (integrations page) or `docs` (API docs) |
| `vendor_detail` | the vendor website | this vendor | `vendor` | `website` |
| `vendor_detail_social` | a social profile | this vendor | `vendor` | `social` |
| `pair_detail` | a side's own listing or docs link | that side's product's primary vendor, else `null` | `vendor` | `listing` or `docs` |
| `pair_detail` | the curated `listing_url` or `docs_url` | `built_by_vendor`, else the connector's vendor, else `null` | `aeci` | `listing` or `docs` |
| `pair_detail` | the price link (`pricing_url`) | `built_by_vendor`, else `null` | `vendor` | `pricing` |
| `product_detail`, `vendor_detail`, `pair_detail` | the source link on a "Corrected by AEC Integrations" caption (AECI-1614), in the page's "About this listing" panel since AECI-1666 | `null`, because who runs a source site is unknown | `aeci` | `source` |

"The connector's vendor" is the primary vendor of `powered_by_product` on an `integrations` row, or of `via` on a connector-evidenced pair. The pair response carries it as `ProductPairMechanism.connector_vendor_id` (`API_CONTRACTS.md`).

**The read-time rule, for AECI-941.** This PR builds none of it. Take a vendor V and a pair page where V owns an endpoint. Each click on that page falls in exactly one bucket.

| Bucket | Rule |
|---|---|
| Delivered | `owner_vendor_id = V` |
| Shared | `link_origin = 'aeci'` and `owner_vendor_id` is not V |
| Elsewhere | every other click |

Shared never adds to delivered. A shared click is a curated link AECi showed on V's pair that leads to someone else's site. The page may show it beside delivered, never inside it. Historical events without these properties stay unattributed. **No backfill from URLs.**

**As built (AECI-933).**

- The directive `apps/web/src/app/analytics/external-link-tracker.ts` takes a required `aecLinkContext` input of type `ExternalLinkContext`. The type and its value unions live in `analytics.ts`. A surface that omits the input does not compile, so every surface sends every property.
- The pair page builds each link's context in its view model (`mechanismLinks()` and `glanceFacts()` in `products-pair.ts`). The pair key is computed once per page.
- `connector` is reserved. No public page renders an external connector link today. "Through {connector}" is an internal link to the connector's product page, so it fires no event.
- A product's owner is its primary vendor, the same vendor `ProductListItem.vendor` resolves through `pickPrimaryVendor`. A product with several vendors credits only the primary one.
- The price link never falls back to the connector's vendor. A price page is the builder's own page, so with no builder the owner is unknown.
- Events sent before this shipped carry none of the five properties. They stay unattributed and are not backfilled.

### 3.3 Vendor self-visit exclusion — AECI-934

`page_views.is_owner_visit` (boolean, NULL = unknown, reads as not owner). Set at ingest by extending `lib/operator-session.ts` to return `vendor_id` for a verified `vendor_admin` session; the flag is `1` when the row's entity (product via `product_vendors`, vendor, or either pair endpoint) belongs to that vendor. One boolean whose only consumer is an exclusion predicate, no identity stored, the same D7-safe shape as `is_operator`. Signed-out self-visits stay unknowable and the page says so.

As built (2026-10-12, AECI-934, `ADMIN_PANEL_SPEC.md` §13 D26):

- Migration `0068` adds the column. `resolveVisitorSession()` replaces `isOperatorRequest()` and returns `{ isOperator, ownerVendorId }` from one token verification and one `profiles` read. `ownerVendorId` is set only for `vendor_admin` with a non-null `vendor_id`, and the AECI-689 expiry grace applies to it.
- Ownership is wider than the primary vendor. Any `product_vendors` row ties the vendor to `product_id` or to either pair endpoint, because a co-owner viewing its own listing is not buyer demand either (Chris, 2026-10-12).
- An SPA hop stores no entity id, so the flag also matches the `/products/:slug` or `/vendors/:slug` slug in the path (Chris, 2026-10-12). `product_id` and `vendor_id` storage is unchanged.
- The read side is `NOT_OWNER_VISIT` in `lib/page-view-predicates.ts`, NULL-safe. It is deliberately not part of `NOT_INTERNAL`, so platform figures are unchanged. The reader built under AECI-940 must AND it with `NOT_INTERNAL` and the §2.2 class filter.
- Rows from before `0068` are `NULL`, count as not owner, and are never backfilled. A pilot vendor's earliest self-visits therefore stay in its counts.
- The page-side disclosure that signed-out self-visits cannot be excluded is not part of AECI-934. It ships with the page under AECI-941.

### 3.4 Consented pair-page view event — AECI-935

**Shipped.** `integration_viewed` had no emitter and its catalogue row cited a file that no longer existed. It is re-homed: emit from the pair page with `product_a_id`, `product_b_id` (canonical order) and `source`. The ids use the AECI-933 `pairKey` order (product ids, not slugs), so views and clicks join on one key. The `ANALYTICS.md` §4 row was fixed in the same change (§7 checklist item 4). It exists so the outbound funnel on pair pages has a denominator in the same consented slice as its clicks; it is never a total.

### 3.5 Crawler purpose split — AECI-762 (existing)

Not re-parented. What this spec needs from it: a `bot_purpose` value beside `bot_name` (index / training / assistant-fetch / preview / other), `Claude-User` and `Claude-SearchBot` matched, `perplexity-user` and `chatgpt-user` separated from their index crawlers, and a DQ check that AI-crawler rows have not dropped to zero for three consecutive days (the §2.3(4) dependency). A comment recording these asks is on the issue.

**As built (AECI-762, 2026-12-10, classifier `tc-2026.12.1`).** The measurement part is built. The operator reports AECI-762 also asks for are not (see the issue).

- Column `page_views.bot_purpose`, migration `0154`, a plain `ADD` with no CHECK and no index. Values `index`, `training`, `assistant_fetch`, `preview`, `other`. NULL when `is_bot = 0`. Ingest sets it from the label with `botPurposeOf` in `lib/bot-classification.ts`. It is not a classifier input.
- One label, one purpose. `ChatGPT-User (OpenAI)` and `OAI-SearchBot (OpenAI)` replace `OpenAI`. `Perplexity-User` leaves `PerplexityBot`. `Claude-SearchBot (Anthropic)` is new. `Claude-User (Anthropic)` already had its own label (AECI-1626). Four more splits rode along, because each merged label hid an AI purpose: `MistralAI-User`, `DuckAssistBot`, `CCBot (Common Crawl)`, and `Meta` into `Meta-ExternalAgent (Meta)` and `Facebook (link preview)`. `BOT_TRAFFIC_CLASSIFICATION.md` §2.2 lists them.
- A purpose comes from the label alone. The Cloudflare category stays in its own column, `cf_verified_bot_category`. A reader that wants the edge's check can prefer it, as the traffic classifier does. That reader must not take the category `Search Engine Optimization` as search indexing, or the next bullet's ruling is undone.
- SEO-tool crawlers are not search indexing (Chris, 2026-12-15). `AhrefsBot` and `SemrushBot` store `other`. A vendor must not see them counted beside Google. The traffic classifier still maps them to `purpose_indexing`, and that difference is deliberate (`BOT_TRAFFIC_CLASSIFICATION.md` §2.2). `MJ12bot`, `DotBot` and `DataForSeoBot` still store `index` until Chris rules on them.
- What a vendor sees per group is a separate read-time allow-list (ruled 2026-12-15). Search indexing names Google and Bing only. Every label the list does not name shows as Other. So the stored `bot_purpose` stays finer than the display: a stored `index` row from `Applebot` still shows under Other.
- Rows written before `0154`: `scripts/ops/2026-12-page-view-bot-purpose-backfill/` sets `bot_purpose` from the stored label, except for six labels that mixed purposes (`LEGACY_MERGED_LABELS`), which stay NULL. Rule 2 says how the page shows them. The script has not run on any deployed tier.
- The DQ check is `ai_crawler_rows_absent`, severity `warn`. It fails when no `is_bot = 1` row with a label in `AI_CRAWLER_LABELS` was written in the last three closed UTC days on a tier that has recorded one before. It counts by label, retired labels included, so it reads history without the backfill.
- `page_view_product_daily` does not carry the column. Its only bot dimension is `human`, and adding a purpose would multiply its cells for one panel. Crawls by purpose stay a raw read over `page_views`, like the other §3.7 live reads. The R2 archive copies it without a change, because the writer reads `SELECT *`. The raw envelope carries it as `derived.bot_purpose`.

### 3.6 Search-console per-URL storage — AECI-936

`search_console_daily` (`DATABASE_SCHEMA.md` §9, new subsection): `day`, `engine` (`google` | `bing`), `host`, `url`, `product_id` / `vendor_id` / pair columns resolved from the URL at write time (nullable, existence-checked), `impressions`, `clicks`, `ctr`, `position`, `fetched_at`. Primary key `(day, engine, host, url)`. Every row carries its host filter (the AECI-820 rule). Index-status reads (§6.2) land in `search_console_url_status`: `url`, `engine`, `verdict`, `last_crawled_at`, `canonical_url`, `checked_at`. Neither table joins `metrics_daily`, which stays platform-wide.

### 3.7 Retention and rollups

`page_views` retention is 400 days (`PAGE_VIEWS_RETENTION_DAYS`) and the page aggregates live over `page_views_product_idx` and the §3.1 pair index, the same pattern as the admin panel. **No per-vendor rollup table in this contract.** Re-open trigger: the first vendor anniversary, or a request for a comparison older than 400 days. Either is answered first by reading the archive. Since AECI-1228 the 03:00 retention job copies every `page_views` day to the R2 bucket `aeci-page-views-archive-production` before the prune deletes it, and keeps the copy indefinitely (`ADMIN_PANEL_SPEC.md` §7.4 rule 5, ADR 0050). History older than 400 days is read from there with DuckDB (`ANALYTICS.md` §11c). No live request reads the archive, so building a rollup is a separate decision. `search_console_daily` is retained indefinitely (it is small and is the only copy).

**Amended 2026-12-06 (AECI-2262).** That separate decision is made. Chris ruled on 2026-11-29 that AECI-2262 is it. A per-product daily rollup now exists: `page_view_product_daily` (`DATABASE_SCHEMA.md` §9.18). It is not per vendor. It is keyed by day, attributed product, `human`, `owner_visit` and the traffic class at the day's build version, and it holds only `NOT_INTERNAL` rows. The pair fan-out is §3.1's: a pair view counts once for each endpoint product. It is pruned at 400 days with the raw rows. The first readers are the home "Most viewed" and trending keys. This report does not read it yet. When AECI-940 builds `GET /api/vendor/performance`, it should read closed days from the rollup and today raw, like `countProductViewsSince`. Its §2.3 rule 1 population (`owner_visit = 0`, automation classes out) is a filter on stored columns, but that reader does not offer it yet. Three things the report needs are still live reads over the window: distinct visitors, and the ASN and country breakdowns (Chris, 2026-11-29). §2.3 rule 5, "once in the vendor's total", still cannot be summed from per-product rows when one vendor owns both endpoints. The vendor total stays a raw read until a pair dimension is added.

---

## 4. API contract — Epic C

Full shapes go in `API_CONTRACTS.md` §6.14 when AECI-940 lands; this section fixes the semantics.

### 4.1 `GET /api/vendor/performance`

Query: `from`, `to` (UTC `YYYY-MM-DD`, default the last 30 complete days, maximum 400 days back), `product` (optional owned product id; a miss is 404, the AECI-520 rule). Response:

```
{
  window: { from, to, timezone: 'UTC', previous: { from, to } },
  measurement: { started_at, classifier_version, claimed_at | null, last_refreshed_at },
  totals: { profile_views, product_views, pair_views, outbound_clicks, crawls, assistant_fetches }  // each { current, previous }
  series: [{ day, profile_views, product_views, pair_views, outbound_clicks } | { day, unavailable: true }]
  products: [{ product_id, slug, name, views, pair_views, outbound_clicks, previous: {...} }]
  pairs: [{ pair_key, products: [{id, slug, name}], views, crawls, assistant_fetches, outbound_clicks_to_you, outbound_clicks_elsewhere, previous: {...} }]
  crawls: [{ purpose, bot_name, count }]
  sources: [{ referrer_source, arrivals }]            // small-group floor applied
  search: { google: {...} | { unavailable: reason }, bing: {...} | { unavailable: reason } }   // §6
  suggestions: [{ kind, entity, href }]                // ≤ 3, §5.2 item 6
  notes: VendorNote[]                                  // §4.4
}
```

Every number is a count of rows after the §2 rules. `distinct visitors` does not exist on this contract. `measurement.classifier_version` is the latest classifier version in the window, or null when no day in it is classified; when the window spans a version change, the `classification_version_seam` note carries both versions and the change date (§2.3 rule 10).

### 4.2 `GET /api/vendor/performance/export`

Same query, `Content-Type: text/csv`, one row per day per metric, plus a header block carrying `window`, `measurement`, and the note codes, so the file is self-describing. The small-group floor applies. The print-friendly monthly report is the page's own print stylesheet over the same payload; there is no server-rendered PDF.

### 4.3 Authorization and gating

- `requireVendor()` then `requireCapability(c, 'analytics.view')`, in that order. The vendor id comes from the session and never from the request. All seats (decision 5): no owner check.
- A connector-only vendor holds no `vendor_entitlements` row (`STAGE_2_SPEC.md` §8.9), and since AECI-1355 no subscription, and therefore never passes the gate; the no-entitlement state (§5.3) must not imply that vendor can buy its way in. A `hybrid` vendor counts as an endpoint and does.
- **No `audit_log` row** (a read). **Never rate-limited** (AECI-773). **Not a `VendorPortalScope`**, not in `GET /api/vendor/updates`, not in `GET /api/vendor/me`; the page fetches on demand and re-fetches on its own filter changes only.
- `requireCapability` is the first consumer of `analytics.view`; no registry edit.

### 4.4 Caveat envelope — `VendorNote`

A **vendor-safe subset** of `AdminNoteCodeSchema` (`packages/shared/src/api/admin-panel.ts`), exported from a new `packages/shared/src/api/vendor-performance.ts` with the same `{ code, message }` shape, so the operator console and the vendor page describe the same bias in the same words. Minimum codes, revised 2026-10-23 (AECI-1445):

| Code | When | Admin counterpart |
|---|---|---|
| `classification_is_heuristic` | Unconditional. Views exclude rows classed as automation, and the classes are a heuristic judgement | exists (AECI-1345) |
| `days_unclassified` | Gated: some days in the window have no stored classes, so their views are not filtered by class. `params.days` carries the count | new, the window form of `tables_unclassified` |
| `classification_version_seam` | Gated: the window spans a classifier version change. `params` as on the admin code | exists (AECI-1345) |
| `series_spans_degraded_days` | Gated: some days in the window fail the arrival-telemetry coverage bar the admin code uses, which includes the AECI-868 days (§2.2). `params.degraded_days` carries the count | exists (AECI-869) |
| `search_console_not_connected`, `search_console_stale` | §6 | new |
| `pair_attribution_starts_at` | The AECI-929 backfill boundary | new |
| `small_group_suppressed` | §2.4 floor applied | new |
| `partial_failure` | A section's source failed | new |

AECI-940 adds every "new" code to `AdminNoteCodeSchema` too, so the vendor set stays a subset and both surfaces use the same words. Codes are additive; removing one is a contract change. The earlier list named `automation_filter_applied`, `arrival_telemetry_degraded` and `classifier_version_changed`. None exists in `AdminNoteCodeSchema`: AECI-1460 retired the first, and the other two were never the admin names. The table above replaces them.

---

## 5. The page — Epic C

### 5.1 Route, nav, fixtures

- Route `performance` under `VENDOR_SECTION_ROUTES`, one entry in `VENDOR_NAV_ITEMS` labelled **Performance** (the two-file rule). It is vendor-level, not product-level; the product filter lives on the page.
- `/preview/vendor-dashboard/performance` renders the same component against fixtures, and the fixture set includes the zero-activity, no-entitlement, degraded, and search-not-connected states on day one.
- Data loads on demand from §4.1, never through `VendorPortalStore`.

### 5.2 Sections, in order

1. **Period and scope.** Default last 30 complete days; 1 / 7 / 90 / custom where history exists. The 1-day window is the last complete UTC day (yesterday, never the last 24 hours), added 2026-09-17 for the overview tile (§5.6). Product filter. Shows timezone (UTC), measurement start date, claim date when present, last refresh, classifier version.
2. **Attention and actions.** Profile views, product views, pair views, outbound clicks, crawls, assistant fetches. Views and actions never share a card. Previous-period absolute counts beside changes. No funnel across unmatched populations.
3. **Activity over time.** One metric at a time with its previous period. No dual axes. Table alternative. Gaps stay gaps.
4. **Product performance.** Sortable table: views, pair views, outbound clicks, change. Row selection narrows the page.
5. **Integration interest.** Same columns as the product table, plus crawls and assistant fetches per pair, both orientations merged. Selecting a pair shows outbound clicks split into "to you" and "elsewhere" with destination ownership. Delivered / reachable / buildable vocabulary retained where it applies.
6. **Crawlers and discovery.** Crawls by purpose with the §2.3(2) disclaimer; referrer sources with the small-group floor; the search-console block (§6) or its not-connected state; at most three suggestions, each an evidence-attached gap (an unconfirmed claim on a viewed pair, a missing docs URL on a clicked mechanism, an empty rich field on a viewed product), linking to the existing editor and promising nothing about traffic or ranking.
7. **Download and definitions.** CSV export; print view; inline definitions naming every rule in §2 in plain words, including the crawl disclaimer and the pre-claim label.

> **Docs hook (2026-10-13).** No public page promises this reporting. The "Coming soon" sections on `/vendor-program` and `/docs/vendors/plans` were removed on 2026-10-13 (Chris) because they said it was "coming to Managed" before its tier was ruled. The PR that ships the page adds the reporting to the comparison table (`apps/web/src/app/docs/docs-plans-comparison.ts`) as `analytics.view` rows and to the Plans page's feature lists, under whichever plan the ruling picks. Until then, no page names a plan for it.

### 5.3 States

| State | Behaviour |
|---|---|
| First use | Measurement start date and when the first complete report will exist. |
| Valid zero | "No recorded activity" with one profile-management action. Never implies an upgrade brings visitors. This is the **normal** launch state (draft finding 2). |
| Small sample | Counts stay; percentages and breakdowns withheld. |
| Loading | Skeletons in the report layout. |
| Partial failure | Available sections stay; stale sections show their timestamp and an inline retry. |
| Degraded telemetry | The interval is marked and the chart does not join across it. |
| No entitlement | Explains that Performance is part of Verified; portal and plan panel stay reachable. Connector-only wording per §4.3. |
| Search not connected / stale | The block explains the console is not connected or the last pull is older than 7 days. |
| Long history | States the earliest available date (400 days). |

### 5.4 Design — wireframes first (decision 9) — AECI-939

Before any component is written: `/impeccable critique` of the existing portal for the baseline, then a Mobbin search for the anchor site of *this* surface (an analytics or performance dashboard inside a B2B product that reads restrained and evidence-first), recorded on AECI-939 under the Anchor-Site Rule. Wireframes for sections 1–7 and every §5.3 state, on desktop and a narrow viewport, reviewed by the operator before AECI-941 starts. Design work then runs the `AGENTS.md` design checklist: build via Impeccable, `npx impeccable detect` against the running route (never a file path), axe locally, light theme only.

### 5.5 Accessibility and i18n

Every visible string through `i18n` / `$localize`. The chart has a table alternative and never encodes meaning in colour alone (`dataviz` skill). Keyboard-operated filters and sortable headers with visible focus. Long product names wrap. The suggestions list is a list, not a card grid.

### 5.6 Overview tile (added 2026-09-17, AECI-983)

The vendor overview carried a **Views** tile in its glance band (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.10). AECI-983 shipped it as a placeholder with no number and no server read. From 2026-10-08 it said only "Coming soon". **Removed 2026-10-13 (Chris).** The tile and its component (`vendor-views-tile.ts`) are deleted, and the band shows two tiles: In conflict and Suggestions about your listing. A "Coming soon" tile promised a feature whose plan was not yet ruled. AECI-941 builds the tile again when the figure ships, as a third tile in the band, to the rules below. It also updates `docs/vendors/your-dashboard` and adds the performance page `STAGE_2_PRODUCT_DOCS_SPEC.md` §6 defers, in the same PR.

- **Windows.** 1d = the last complete UTC day. 1w = the last 7 complete UTC days. 1m = the last 30 complete UTC days. The overview defaults to **1w**. The page keeps its own 30-day default (§5.2 item 1).
- **Comparison.** Each window shows the previous same-length window as an absolute count. §2.3 rule 8 is unchanged: never a percentage, and never across a classifier version boundary.
- **Source and gate.** The tile reads the same §4.1 endpoint the page reads, gated by `analytics.view` exactly as the page is. It is a read outside the AECI-516 cursor, like the page, so it is the one tile in the band that does not live-update.
- **Binding.** The tile emits the chosen period, and the overview section fetches on it. The toggle is an `aria-pressed` button set (`DESIGN.md`, Views period toggle).
- **Disclosure.** The tile going live is a vendor-facing count, so it ships in the same release as the AECI-942 privacy sentence, never before it.

---

## 6. Search-console channel — Epic B

### 6.1 Google per-URL pull — AECI-936

Extends AECI-820's weekly pull. Same service account, same host-filter rule. Search Analytics with `page` dimension for every catalogue URL (`/vendors/:slug`, `/products/:slug`, pair pages), writing `search_console_daily` (§3.6). The `query` dimension is pulled **per page in aggregate** and stored only as counts of distinct queries plus the top ten query strings per page, which is what Google already exposes and never joins a visitor. `searchAppearance` per page is stored where present. Fail-open, `discardResponseBody` on every unread body, no unbounded fan-out (AECI-666).

### 6.2 URL Inspection — AECI-937

Weekly, **paying vendors' URLs only** (those with an active `vendor_entitlements` row; since AECI-1355, a live subscription, and migration 0082 dropped that table on 2026-10-17, AECI-1358), writing `search_console_url_status`. Budget stated in code as a constant with the reasoning: the quota is roughly 2,000 inspections a day per property and AECI-824 needs it clean; never used to sample an indexed count (the AECI-820 rule). If the budget is exceeded the job stops and warns; it never fails the cron.

### 6.3 Bing Webmaster Tools — AECI-938

Key-based API. Per-URL page stats and per-URL query stats into `search_console_daily` with `engine = 'bing'`; per-URL info (last crawled, discovered) into `search_console_url_status`. **Method names are verified against the Bing Webmaster API reference in the issue before any code**, because this spec's list came from memory. Bing's index feeds DuckDuckGo, Yahoo, Copilot, and ChatGPT search, which is why it is in scope; every Bing figure is labelled Bing's.

### 6.4 Credentials

The operator provisions the GSC service account (shared with AECI-820) and the Bing API key, per the per-env secret convention in `environments.md` — tracked as **AECI-949**, which blocks AECI-936 and AECI-938. Absent credentials → the block renders "not connected" (§5.3); nothing errors.

---

## 7. Public disclosures — AECI-942

### 7.1 Privacy policy

Add to `apps/web/src/content/legal/privacy-policy.md`, in the sharing section, in sentence case:

> We share aggregate statistics about a listing, such as how many times it was viewed, crawled by search engines, or clicked through, with the vendor that owns that listing. These statistics are counts only. They do not include your name, email address, IP address, browsing history, search terms, or any other information about you as an individual.

Update the "last updated" date. Ships in the same release as AECI-941, never before it.

### 7.2 `/methodology`

`STAGE_2_5_SPEC.md` §7.1 point 5 currently **forbids** the page from claiming `analytics.view` does anything, and the shipped page says nothing about analytics at all — verified 2026-09-14: `apps/web/src/content/methodology.md` contains no analytics sentence, and `methodology.component.spec.ts` pins the `integration.version_diff` halves, not this. So AECI-942 **adds** a sentence rather than editing one:

> Vendors with active analytics access can see aggregate attention statistics for their own listings. Those statistics have no effect on ranking or placement.

*(Edited 2026-10-09, AECI-1264: the sentence ended "ranking, placement, or account-status labels". No public account label exists now, so naming one would describe a feature that is gone.)*

Amend `STAGE_2_5_SPEC.md` §7.1 point 5 in the same PR so the prohibition it states no longer contradicts the page, and pin the new sentence in `methodology.component.spec.ts` the way point 5's other halves are pinned.

---

## 8. Deferred, with re-open triggers

| Item | Where it goes | Trigger |
|---|---|---|
| Comparative figures (share of catalogue, category percentile) | Stage 3, possibly 4 (`STAGE_3_SPEC.md` §4) | Vendor feedback asking "compared to what"; a disclosure decision on platform totals. |
| Emailed monthly report | Stage 4 (`STAGE_3_SPEC.md` §4) | A vendor asks for it, or renewal conversations show the in-app export is not being used. |
| Enquiries and outcomes (submitted, accepted, demo, won) | Separate spec | The commercial model adds a lead-generation offer. |
| On-site listing impressions (browse, search results) | Not scheduled | A vendor question the search-console data cannot answer. |
| Per-vendor rollup table | §3.7 | First vendor anniversary. Read the R2 archive first (ADR 0050). A rollup is built only if a live page needs history older than 400 days. |
| Edit-to-recrawl timeline, Trending appearances, external demand from the review app, Bing backlink counts | Draft "further ideas" | Pilot vendor feedback after the first release. |

---

## 9. Docs to update as each issue lands

| Issue | Docs |
|---|---|
| AECI-929 | `DATABASE_SCHEMA.md` §9.1, `ADMIN_PANEL_SPEC.md` §7.3 + §13, `POST_LAUNCH_MONITORING.md` if the digest's top-products table changes |
| AECI-933, AECI-935 | `ANALYTICS.md` §4 (rows), §6 (funnel) |
| AECI-934 | `DATABASE_SCHEMA.md` §9.1, `ADMIN_PANEL_SPEC.md` §13 (a decision beside D13) |
| AECI-936, AECI-937, AECI-938 | `DATABASE_SCHEMA.md` §9 (new subsections), `OBSERVABILITY.md` (the crons), `environments.md` (secrets), `ANALYTICS_BASELINE.md` (what is now automatic) |
| AECI-940 | `API_CONTRACTS.md` §6.14, `AUTH_AND_RLS.md` §4 (the capability consumer), `DATABASE_SCHEMA.md` §9.7 "Read by" list and the `admin-classification.ts` docblock (the window class filter, §2.2), the `AdminNoteCodeSchema` table for the §4.4 codes it adds |
| AECI-941 | `STAGE_2_VENDOR_PORTAL_SPEC.md` §6 (an as-built subsection), `DESIGN.md` (the surface entry and its anchor site), `docs/design/LESSONS.md` |
| AECI-942 | `privacy-policy.md`, `/methodology` content, `STAGE_2_5_SPEC.md` §7.1 |
| all | this document's as-built subsections; `AGENTS.md` source-of-truth row if the description changes |

## 10. Cross-references

- `docs/design/vendor-performance-direction.md` — the discovery draft and the 2026-09-14 verification findings this contract rests on.
- `STAGE_2_5_SPEC.md` §10 — the admission paragraph.
- `STAGE_3_SPEC.md` §4 — the two deferrals recorded there.
- `ADMIN_PANEL_SPEC.md` §7.3, §13 — `page_views` ingest and its decisions.
- `STAGE_2_PAID_TIERS_SPEC.md` §3.1–§3.3 — the capability registry and where `hasCapability` may be consulted.
- `STAGE_2_REALTIME_SPEC.md` §2.2 — the cursor invariant this page stays outside.
