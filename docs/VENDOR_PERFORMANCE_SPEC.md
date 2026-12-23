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

> **Amended 2026-12-10, operator-first build.** Ruled by Chris on 2026-12-10. The page is built first for the operator, and a vendor sees it later, at a step this spec calls **the handoff**.
>
> 1. **Operator first.** The page is built first as an **Insights** tab on the admin vendor detail page, `/admin/vendors/:id` (`ADMIN_PANEL_SPEC.md` §5.7). Chris uses it to check the collected data before any vendor sees it.
> 2. **One component, two mounts.** The admin tab must look exactly like the page a vendor will see. The page is built once as a shared component. The admin tab mounts it first. The vendor route `/vendor/:vendorSlug/performance` mounts the same component at the handoff (§5.1).
> 3. **One reader, two endpoints.** A new admin read returns the §4.1 payload: `GET /api/admin/vendors/:id/performance` and `.../performance/export`, behind `requireAdmin()` (§4.3). The reader is one module, shared with the vendor endpoint. The vendor endpoint, its gate, the vendor nav entry and the overview Views tile (§5.6) wait until the handoff.
> 4. **One deliberate difference** (three since 2026-12-15, below). In the referrer-source and country breakdowns, the admin tab shows exact numbers. Every cell a vendor would see as "fewer than 5" carries a marker (§2.4). The vendor view and the vendor CSV keep the floor. Everything else is identical.
> 5. **My stack totals are out of this build.** The usage totals in `MY_STACK_SPEC.md` §10 (epic AECI-2210) get no slot beyond what §1.3 already says.
> 6. **Search console does not block.** If per-URL search data (epic AECI-931) is not flowing, the page ships with the search-console block in its "not connected" state (§5.3).
> 7. **Wait for the handoff.** These ship with the handoff, not with the admin tab: the AECI-942 disclosures (§7), the plan rung, its price and its agreement text, the plans comparison rows (§5.2 docs hook), the help page (§5.6), and the final wording of the "No entitlement" state (§5.3). Nothing reaches a vendor before then, so no disclosure ships with the admin tab. Every "same release as the page" rule in this spec now reads "the release that first shows the page to a vendor".
> 8. **Wireframes still first.** AECI-939 still comes first and still blocks AECI-941 (§5.4).
> 9. **Credentials.** Mostly in place. See the dated note in §6.4.

> **Amended 2026-12-15, rulings on the open questions.** Ruled by Chris on 2026-12-15. Each point is a ruling unless it says PROPOSED or OPEN. Point 4 of the 2026-12-10 amendment named one difference between the admin tab and the vendor view. There are now three (point 9 below).
>
> 1. **The two tables page from the top 10.** The Products table and the Integrations table (§5.2 items 4 and 5) show the top 10 rows by the active sort, then a "Show 25 more" control. Sort applies to the whole list, on the server. Each table heading shows the full count, as in "10 of 100". A table gets a search box once it has more than 10 rows. Rows with no activity in the period fold into one line, such as "88 products had no views in this period", with a control that shows them. The headline totals, the chart and the CSV always cover every row. This departs from the Same-Behavior Rule's infinite scroll (`DESIGN.md`). The reason: each table sits mid-page with sections below it, and infinite scroll would push those sections out of reach. The departure is recorded in `DESIGN.md`, on the Performance entry under the vendor portal. The contract change is in §4.1.
> 2. **The product filter is a searchable picker.** Picking a product narrows every section of the page except company profile views. Those show as not applicable while a product is picked (§4.1, §5.2 item 1).
> 3. **Country breakdown is in.** It sits beside referrer sources (§4.1, §5.2 item 6), under the same §2.4 small-group floor.
> 4. **No totals beside floored cells in the vendor view.** The referrer-source and country tables carry no total row or total figure in the vendor view or the vendor CSV. A "fewer than 5" cell therefore cannot be worked out by subtraction. The admin view shows exact numbers, marks each cell a vendor would see as "fewer than 5", and may show totals (§2.4).
> 5. **Named crawlers are chosen on purpose.** Each crawl group names only crawlers picked deliberately. Every other crawler counts under "Other". A crawler leaves Other only by a deliberate ruling, never to fill space. **Search indexing names Google and Bing only (ruled).** The same rule applies to the AI groups. Their named lists were proposed on 2026-12-15 and **ruled on 2026-12-16** (point 1 of the next block):
>    - AI training: GPTBot (OpenAI), ClaudeBot (Anthropic).
>    - On-demand assistant fetch: ChatGPT-User, Claude-User, Perplexity-User.
>    - AI search indexing: OAI-SearchBot, Claude-SearchBot, PerplexityBot. A fourth named group (ruled 2026-12-16).
>    - Preview and social: folded into Other.
>
>    The display list is a read-time allow-list in one module. It is separate from the stored `page_views.bot_purpose` (AECI-762), which stays finer-grained. Changing the display list changes no stored row. The §2.3 rule 2 group names and the §3.5 purpose values are not edited here. They are reconciled when the AI lists are ruled.
> 6. **AhrefsBot and SemrushBot are "Other" (ruled).** They are not search indexing. §2.3 rules 2 and 3 and §3.5 are not edited in this amendment, because another branch owns that text (AECI-762, AECI-2544). The ruling governs where they disagree.
> 7. **Operator-only "What is in Other" table.** The admin Insights tab lists the crawlers inside Other, with a count for each, so Chris can decide what to name. Vendors never see it. It is not in the vendor payload or the vendor CSV (§4.1).
> 8. **Suggestions are plain text in the admin tab.** The admin tab shows each suggestion without a link, because the links lead into the vendor's editor, where the operator has no seat. The vendor view keeps the links (§5.2 item 6).
> 9. **Three ruled differences, and only three.** The admin tab differs from the vendor view in exact numbers in floored cells (point 4 and §2.4), the "What is in Other" table (point 7) and plain-text suggestions (point 8). Everything else is identical.
> 10. **One chart is allowed in the vendor portal**, for this page only. It shows one metric at a time and has a table alternative (§5.2 item 3). `DESIGN.md` "Data visualization" records the exception.
> 11. **Anchor site: Shopify admin Analytics.** Shopify admin already anchors the vendor portal (§5.4, `DESIGN.md`).
> 12. **Names, provisional.** The admin tab is **Insights**. The page heading is **Performance**. In the vendor portal the tab sits after Products. Chris: "fine for now, may change later".
> 13. **Defaults taken without objection.** The admin tab stays in the Insights project, not Platform. The admin tab shows data for every vendor, whatever plan it holds.
> 14. **The small-numbers threshold: ruled 2026-12-16.** 20 views, for now (point 4 of the next block, §5.3).
> 15. **My stack totals stay out.** Unchanged from the 2026-12-10 amendment, point 5.
> 16. **Issues.** AECI-2499 holds the handoff (§1.2). AECI-2544 holds the unbuilt half of AECI-762: AI-referred visits and the operator view of AI crawler trends.

> **Amended 2026-12-16, rulings.** Ruled by Chris on 2026-12-16. "For now" marks a ruling he expects to revisit. Where this block and the 2026-12-15 block disagree, this one governs. The code cites each as "Ruled 2026-12-16" beside the constant or function it governs. The letters are the review's labels for the questions.
>
> 1. **Crawl groups (J).** Search indexing names Googlebot and Bingbot. AI training names GPTBot and ClaudeBot. On-demand assistant fetch names ChatGPT-User, Claude-User and Perplexity-User. AI search indexing is a fourth named group: OAI-SearchBot, Claude-SearchBot and PerplexityBot. There is no preview group. Everything else is Other. The list is `crawl-display-groups.ts`.
> 2. **More SEO tools are Other (K).** MJ12bot, DotBot and DataForSeoBot count as Other, the same way as AhrefsBot and SemrushBot. They store `bot_purpose = 'other'` (§3.5), and the backfill writes the same.
> 3. **Old merged labels are Other (L).** The retired labels `OpenAI` and `Meta` count as Other. Their rows mixed purposes, so no named group may hold them.
> 4. **Small sample (M).** A breakdown needs 20 views, for now (`SMALL_SAMPLE_VIEWS`, §5.3).
> 5. **Secondary suppression (N).** A vendor table hides at least 2 cells, and the hidden cells sum to at least 5, the floor itself (`MIN_HIDDEN_CELLS`, `MIN_HIDDEN_SUM = SMALL_GROUP_FLOOR`). The 2026-12-15 default was a sum of 10. §2.4 says what the rule guarantees.
> 6. **Vendor wording for a hidden cell (O).** "Hidden for privacy". The operator's own wording stays pending (`performance-floor-wording.ts`).
> 7. **Degraded days (I).** They stay in the totals, show as gaps in the chart, and carry the `series_spans_degraded_days` note.
> 8. **A shared product (R).** A product with a `product_vendors` row for two vendors is in both vendors' reports.
> 9. **Suggestion thresholds (S).** 5 views for each rule, for now. The click threshold for `missing_docs_link` and the pick order stay pending.
> 10. **Partly measured (T).** Vendors see the `window_partly_measured` warning.
> 11. **Other for vendors (U).** A vendor sees Other as one total. The list inside it stays operator-only.
> 12. **Comparing ranges (V).** Comparing two date ranges can isolate a small group. Accepted as a limit, recorded in §2.4.
> 13. **No activity (Z).** A row has no activity when it has no views by people and no clicks. Crawls do not make a row active.
> 14. **The composition panel (H).** The operator-only composition read and its panel on the admin Insights tab are kept (§4.4).
> 15. **Rows not on the public site (P, Q).** The Products and Integrations tables list only what the public site shows. Each table gets a control, "Show N not on the public site", only when at least one such row had views in the period. Clicks alone never list a row (§3.8). It is off by default. Turned on, those rows join the same table, sorted and paged with the rest, each marked "Not on the public site". Operator mode also shows why: retired, vetoed, or product hidden. The CSV includes them only when asked, marked per row. §4.4 has the build. The reason is a fourth operator difference beside the three of point 9 of the 2026-12-15 block, and the admin tab's opening note lists it.
> 16. **The vendor-mode boundary for those rows (P, Q).** A vendor sees only rows that are off the site by its own doing or that are its own record: an integration it retired, a pair it alone vetoed, its own hidden product. It never sees another vendor's hidden product, a pair hidden because of the other side, or another party's reason. Those rows are left out of the vendor's count N as well. The vendor's marker carries no reason.
> 17. **Small things.** A plain dropdown for up to 10 products, a searchable picker above that. The chart uses the same colours on both hosts. Filters resetting to 30 days on returning to the tab is accepted.
> 18. **Copy.** The country table's count column says Views. Sources count arrivals, and their column says Arrivals. A withheld table gives one message per cause: too few views, or withheld to protect small groups. The second never claims 20 or more views would fix it. "Views" is used throughout, "arrivals" only for sources, and never "visits". Search data reads stale after 8 days (`SEARCH_CONSOLE_STALE_DAYS`, §5.3).
>
> **Rulings recorded 2026-12-23 (AECI-940, the search section).** Chris made both before the build. They were not written here.
>
> - **Search phrases are operator only for now (X).** The top search phrases are stored, and only the admin Insights tab shows them. This overrides §2.4, which reads as if a vendor sees them. No phrase is in a vendor payload or a vendor CSV, and the schema refuses one. It is a fifth operator difference, beside the three of point 9 of the 2026-12-15 block and the fourth of point 15.
> - **Every page Google reports is stored (Y).** A `www.` URL that names no product, vendor or pair keeps its row with empty entity columns (§3.6). The report reads only rows that name the vendor's own pages.
>
> **OPEN, for the handoff.** Point 10 of the 2026-12-15 block allows one chart in the vendor portal. The search section draws a second one, Google's daily figures. The admin tab is outside that limit (`DESIGN.md` "Data visualization"). Before the vendor mount ships, Chris rules: allow the second chart, or give the vendor the figures and the table without it.

Defaults taken without objection: report days are **UTC**, labelled on the page; nav label **Performance**; route `/vendor/:vendorSlug/performance`. The labels are provisional since 2026-12-15 (amendment point 12).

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
| A | §2.3, §3.5 | AECI-2544 (SEO project) | The unbuilt half of AECI-762: AI-referred visits, the operator view of AI crawler trends, and the doc on reading them. Added 2026-12-15 |
| **B — Search-console channel** | §6 | **AECI-931** | Per-URL search data for the vendor's pages |
| B | §6.4 | AECI-949 | Operator: Google service account (shared with AECI-820) + Bing API key; blocks 936 and 938 |
| B | §6.1 | AECI-936 | Per-URL storage + Google Search Analytics per-page pull (extends AECI-820) |
| B | §6.2 | AECI-937 | Weekly URL Inspection of every catalog page, paying vendors' pages first (ruling W, 2026-12-15) |
| B | §6.3 | AECI-938 | Bing Webmaster Tools pull |
| **C — The Performance page** | §4, §5, §7 | **AECI-932** | The vendor-facing surface. Blocked by A. |
| C | §5.4 | AECI-939 | Wireframes via Mobbin (blocks the page build) |
| C | §4 | AECI-940 | The shared reader, caveat codes and CSV. Since 2026-12-10 it builds the admin read first: `GET /api/admin/vendors/:id/performance` + `/export` (§4.3). `GET /api/vendor/performance` waits for the handoff |
| C | §5 | AECI-941 | The page as one shared component: sections, states, fixtures. Since 2026-12-10 it mounts first as the admin Insights tab (§5.1). The vendor route, nav entry and overview Views tile (§5.6) wait for the handoff |
| C | §7 | AECI-942 | Public disclosures: privacy policy sentence + `/methodology` update. Ships with the handoff, not with the admin tab |
| C | §1.2, §4.3, §5.1, §5.6 | AECI-2499 | The handoff: vendor endpoint, route, nav, overview tile and plan text. Added 2026-12-15 |

**Build order.** Amended 2026-12-10 (§1.1): operator first, then the handoff.

```
A: 929 → 933 ∥ 934 ∥ 935      (762 runs on its own epic; C reads its output when present)
B: 820 (existing) ∥ 949 (operator credentials) → 936 → 937 ∥ 938
C: 939 (wireframes) → 940 (shared reader + admin read) → 941 (shared component, admin Insights tab)
   → handoff (AECI-2499): vendor endpoint + vendor route, nav and Views tile + 942 (disclosures) + plan text, one release
C is blocked by A. C may ship before B; the search-console section then renders its "not yet connected" state (§5.3).
```

**The handoff** is the release that first shows the page to a vendor. It ships together: the vendor endpoint and its `analytics.view` gate (§4.3), the vendor route and nav entry (§5.1), the overview Views tile (§5.6), the AECI-942 disclosures (§7), the plan rung with its price and agreement text, the plans comparison rows (§5.2 docs hook), the help page, and the final "No entitlement" wording (§5.3). **AECI-2499** holds the handoff (filed after 2026-12-10, named here 2026-12-15).

### 1.3 Explicitly not in this contract

Comparative figures (decision 3), emailed reports (decision 6), enquiries or any outcome layer (§8), on-site listing impressions in browse and search results (§8), per-vendor history beyond the 400-day `page_views` retention (§3.7), and any capability that touches ranking. Since AECI-1228 that older history survives in the permanent R2 archive (ADR 0050), but the page never reads it. It is read ad hoc, by an operator, with DuckDB.

Monthly usage totals drawn from readers' saved software lists will show on this page, behind the same `analytics.view`. Their contract is `docs/MY_STACK_SPEC.md` §10, not this spec. They are not part of the operator-first build (2026-12-10, §1.1 amendment point 5).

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

**As built, the window filter (AECI-940, 2026-12-15).** `automationClassFilterForWindow(db, fromDay, toDay)` returns the predicate, each classified day's version, the window's unclassified days (days with no views are listed too, so the reader keeps the days it counted for `days_unclassified`), the seam through `versionSeamFor`, and the latest version for `measurement.classifier_version`. `automationClassFilterForDay` is a wrapper over it. Each day's versions come from the classification-day ledger (`DATABASE_SCHEMA.md` §9.7a), with a scan fallback for a classified day the ledger does not hold yet. The reader that uses it is built (§4.4, "As built, the reader").

Rows from 2026-09-07 to 2026-09-12 are degraded (AECI-868) and carry the corresponding caveat when the range includes them.

### 2.3 Counting rules

1. **A view is one `page_views` row** for the vendor's entity that passes `HUMAN`, excludes operator rows (`is_operator`, via `NOT_INTERNAL`) and owner-visit rows (`NOT_OWNER_VISIT`, §3.3), and is not classed as automation (§2.2). The class test drops a row with a `page_view_classifications` row in `identified_automation` or `suspected_automation` on its day's latest classifier version. `unresolved` rows count. A day with no classification rows yet (before the first nightly run, or yesterday until the 00:45 UTC `traffic-classify` run classifies it) counts unfiltered, and the `days_unclassified` note says so (§4.4). Rows from before migration `0068` are NULL and count. Arrival and SPA rows both count; the AECI-743 dedupe key already prevents the double-fire. *Ruled 2026-12-16 (Chris): in-app navigation counts toward product and profile views. Until AECI-940's ingest change only pair pages met this rule, because ingest named no product or vendor on an SPA row. From that deploy it does, and SPA rows before it are filled only by the backfill in `scripts/ops/2026-12-spa-entity-backfill/`. The report dates the seam with `in_app_navigation_counted_from` (§4.4, "As built, the reader").* A DNT/GPC row (`privacy_signal = true`, AECI-1386) has no dedupe key, so a rare double-fire of one counts twice. It also adds no distinct visitor, because it stores no UA hash or ASN.
2. **A crawl is one `page_views` row with `is_bot = 1`** for the vendor's entity, grouped by purpose: **search indexing**, **AI training**, **on-demand assistant fetch**, **AI search indexing**, **other** (ruled 2026-12-16, §1.1). The stored purpose is `page_views.bot_purpose` (`index`, `training`, `assistant_fetch`, `preview`, `other`), stored at ingest since AECI-762 (§3.5). SEO-tool crawlers are not search indexing, and a read-time allow-list decides which crawlers a group names (§3.5). A row with a NULL `bot_purpose` and `is_bot = 1` has no knowable purpose: it predates migration `0159` and carries a label that mixed purposes. The page counts those rows under Other (ruled 2026-12-16, §1.1). A crawl is a request. The page states that it is not indexing, not model inclusion, and not a citation.
3. **On-demand assistant fetches** (`ChatGPT-User`, `Perplexity-User`, `Claude-User`) are reported on their own line: each one means a person asked an assistant a question and the assistant fetched the vendor's page. They are the nearest observable thing to an AI-answer referral. The line reads `bot_purpose = 'assistant_fetch'`. `Claude-User` has its own label from the AECI-1626 deploy forward. `ChatGPT-User`, `Perplexity-User`, `MistralAI-User` and `DuckAssistBot` have their own labels, and every row its purpose, from the AECI-762 deploy forward (classifier `tc-2026.12.1`). Before that, `ChatGPT-User` rows sit under `OpenAI` and `Perplexity-User` rows under `PerplexityBot`, mixed with index crawls, and cannot be split. Since AECI-1301 (migration `0072`, 2026-10-13) each row also stores Cloudflare's `cf_verified_bot_category`, and the report-only traffic classifier maps `AI Assistant` to `purpose_assistant_retrieval` (AECI-872). No vendor-facing count reads it yet, rows before 2026-10-13 have none, and the `cf_verified_bot` boolean is always null (AECI-1348). The verified record is Cloudflare's, kept 90 days since the 2026-10-04 Enterprise move (31 before). The edge request log keeps it for 400 days (ADR 0045, epic AECI-1196): Logpush writes every request, `VerifiedBotCategory` included, to R2 bucket `aeci-edge-log-prod-us` from 2026-10-22, when AECI-1447 started the jobs. The first full day is 2026-10-23. No reader or daily rollup exists yet; that is deferred to a later epic. Days before the first Logpush day are in the manual backfill from 2026-08-31 (AI-assistant fetches, all requests for 31 days, Web Analytics for 184 days), under `graphql-backfill/` in the same bucket. AECI-1448 copied it there and closed the gap with a final pull on 2026-10-24. The pull scripts and column docs are in `scripts/ops/2026-10-ai-assistant-fetch-history/` and `scripts/ops/2026-10-traffic-history/`.
4. **Crawl history for AI crawlers starts 2026-09-09** (AECI-800). The zone-level allow posture in `waf-rate-limits.md` §3b is a measurement dependency; when it changes, the crawl panel changes with no error. The DQ check in §3.5 exists for that, and **AECI-948** (due 2026-09-16) is the operator re-check after the toggle deprecates.
5. **A pair view counts once for each endpoint product**, and **once in the vendor's total** even when the vendor owns both endpoints. Both URL orientations are one pair.
6. **Outbound credit follows destination ownership** (§3.2). A click to the other endpoint's website or to a connector's listing is not a visit delivered to this vendor. Pair-page interest and clicks delivered to the vendor are separate measures.
7. **Unknown is a state, not zero.** Unavailable source, outage, no eligible activity, and degraded telemetry are different states and each has a caveat code (§4.4) and a rendering (§5.3). Missing days are gaps in the chart, never zeroes.
8. **Previous period** is the same-length window immediately before, in absolute counts beside the change. A zero previous period shows counts only, never a percentage.
9. **Pre-claim history is shown** (decision 8), labelled "before you claimed this listing" from the claim's approval date. The page must not present post-claim growth as caused by claiming.
10. **Definition changes are dated** in the definitions block. No growth is computed across a classifier version boundary. The seam is the one `versionSeamFor` in `admin-classification.ts` reports for the operator surfaces (D19(c)).

### 2.4 Privacy

Aggregate only. No individual browsing trail, no visitor-attributed search text, no inferred company identity, no contact details, no per-visitor row. The one text this report carries is the search-console **per-URL query aggregate** (§6.1) — Google's and Bing's own already-aggregated top queries for a page, never joined to a visitor, a session, or a `page_views` row. It is operator only for now (ruling X, §1.1). Country and referrer-source breakdowns apply a small-group floor (a cell with fewer than 5 rows renders as "Hidden for privacy", see "As built, the hidden cells" below), and the floor also applies to the CSV export so a filter cannot reconstruct a suppressed cell. The privacy policy sentence in §7.1 ships in the same release that first shows the page to a vendor (the handoff, §1.2).

**The operator view (amended 2026-12-10).** The admin Insights tab (§5.1) does not apply the floor. In the referrer-source and country breakdowns it shows the exact count, and it marks every cell a vendor would see as "fewer than 5". The marker tells the operator what the vendor will not see. The admin CSV carries the exact counts with the same marker. The vendor page and the vendor CSV keep the floor unchanged. The floor is a rule about what reaches a vendor. The operator already reads exact country and source counts through `GET /api/admin/traffic/breakdown` (`ADMIN_PANEL_SPEC.md` §6).

**No totals beside floored cells (amended 2026-12-15, §1.1).** The country breakdown is in scope and takes the same floor as referrer sources. In the vendor view and the vendor CSV, neither table carries a total row or a total figure. With a total, a single "fewer than 5" cell could be recovered by subtracting the other cells from it. The admin view shows exact numbers, marks each cell a vendor would see as "fewer than 5", and may show totals.

**As built, the hidden cells (AECI-941, 2026-12-15).** The rulings above say "fewer than 5". The vendor page does not show those words. A cell under the floor and a cell hidden beside it to protect one (`complementary`, §4.4) both read "Hidden for privacy", listed last, with no count. That way a vendor cannot tell which hidden cell was the small one. The vendor CSV marks both `hidden`. The operator marker quotes what the vendor sees, "Vendor sees: Hidden for privacy", beside the exact count. A reason follows it: "Under 5" for a floored cell, "Protects a cell under 5" for a complementary one. "Hidden for privacy" is ruled (2026-12-16, §1.1 point O). A withheld table says why, one message per cause (ruled 2026-12-16): too few views in the period, or withheld to protect small groups. The operator marker is "Vendor sees: Too few views to break down" or "Vendor sees: Withheld to protect small groups". The admin CSV keeps the exact count with `below_floor` or `complementary`. **PENDING RULING 2026-12-15:** the operator wording is held in one block, `apps/web/src/app/performance/performance-floor-wording.ts`.

**A headline figure as a total (raised 2026-12-15, closed by rule N on 2026-12-16).** A total elsewhere on the vendor page can play the same role. With no product picked, the countries table sums to profile plus product plus pair views (§4.4). So a vendor knows the sum of the hidden country cells. Secondary suppression answers it: the smallest shown cells join the floored ones until at least 2 cells are hidden and they sum to at least 5, the floor (`planSuppression`, ruled 2026-12-16). If that hides every cell, the table is withheld.

**What rule N guarantees, and what it does not.** A vendor may know, at worst, the hidden cells' number `k`, their sum `S`, that each counts at least 1 and at most the smallest shown cell, and that one counts fewer than 5. A hidden count is pinned to one value in one case only: `S = k`, so every hidden cell is 1. Five cells of 1 beside one large cell meet it. The same case existed under the earlier sum of 10, at ten cells of 1. When `S` is just above `k`, a cell narrows to a few small values, such as 1 or 2. In every case the vendor learns no more than that the cell is below 5, which "fewer than 5" already discloses. No hidden count of 5 or more is ever pinned. The brute-force test in `packages/shared/src/api/vendor-performance.spec.ts` checks this over every table of up to six small cells. Under the sum of 10 it asserted that no cell was ever pinned. That was never true in general, and its four-cell range did not reach the all-ones case.

**Accepted limit: comparing ranges (V, ruled 2026-12-16).** A vendor can read two windows that differ by a day, or a product filter and none, and compare the cells. A small group can sometimes be isolated that way. Chris accepted this limit. No rule here closes it, and no build should claim it does.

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
- **The vendor-total rule is not built.** No reader groups `page_views` by vendor yet. Rule 5 in §2 ("once in the vendor's total even when the vendor owns both endpoints") belongs to AECI-941, which builds that read. Counting `productAttributedViews` rows per vendor would count such a pair twice. *Built 2026-12-15 by AECI-940:* `lib/vendor-performance.ts` counts each pair row once in the vendor total, from a `UNION` of the entity seeks, and once per owned endpoint in the Products table (§4.4, "As built, the reader").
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
- An SPA hop stored no entity id, so the flag also matches the `/products/:slug` or `/vendors/:slug` slug in the path (Chris, 2026-10-12). Since AECI-940 (ruled 2026-12-16) ingest stores the SPA hop's `product_id` or `vendor_id`, resolved by the same slug, so the flag gives the same answer through the id. The slug branch stays for a row whose id did not resolve.
- The read side is `NOT_OWNER_VISIT` in `lib/page-view-predicates.ts`, NULL-safe. It is deliberately not part of `NOT_INTERNAL`, so platform figures are unchanged. The reader built under AECI-940 must AND it with `NOT_INTERNAL` and the §2.2 class filter.
- Rows from before `0068` are `NULL`, count as not owner, and are never backfilled. A pilot vendor's earliest self-visits therefore stay in its counts.
- The page-side disclosure that signed-out self-visits cannot be excluded is not part of AECI-934. It ships with the page under AECI-941.

### 3.4 Consented pair-page view event — AECI-935

**Shipped.** `integration_viewed` had no emitter and its catalogue row cited a file that no longer existed. It is re-homed: emit from the pair page with `product_a_id`, `product_b_id` (canonical order) and `source`. The ids use the AECI-933 `pairKey` order (product ids, not slugs), so views and clicks join on one key. The `ANALYTICS.md` §4 row was fixed in the same change (§7 checklist item 4). It exists so the outbound funnel on pair pages has a denominator in the same consented slice as its clicks; it is never a total.

### 3.5 Crawler purpose split — AECI-762 (existing)

Not re-parented. What this spec needs from it: a `bot_purpose` value beside `bot_name` (index / training / assistant-fetch / preview / other), `Claude-User` and `Claude-SearchBot` matched, `perplexity-user` and `chatgpt-user` separated from their index crawlers, and a DQ check that AI-crawler rows have not dropped to zero for three consecutive days (the §2.3(4) dependency). A comment recording these asks is on the issue.

**As built (AECI-762, 2026-12-10, classifier `tc-2026.12.1`).** The measurement part is built. The operator reports AECI-762 also asks for are not (see the issue).

- Column `page_views.bot_purpose`, migration `0159`, a plain `ADD` with no CHECK and no index. Values `index`, `training`, `assistant_fetch`, `preview`, `other`. NULL when `is_bot = 0`. Ingest sets it from the label with `botPurposeOf` in `lib/bot-classification.ts`. It is not a classifier input.
- One label, one purpose. `ChatGPT-User (OpenAI)` and `OAI-SearchBot (OpenAI)` replace `OpenAI`. `Perplexity-User` leaves `PerplexityBot`. `Claude-SearchBot (Anthropic)` is new. `Claude-User (Anthropic)` already had its own label (AECI-1626). Four more splits rode along, because each merged label hid an AI purpose: `MistralAI-User`, `DuckAssistBot`, `CCBot (Common Crawl)`, and `Meta` into `Meta-ExternalAgent (Meta)` and `Facebook (link preview)`. `BOT_TRAFFIC_CLASSIFICATION.md` §2.2 lists them.
- A purpose comes from the label alone. The Cloudflare category stays in its own column, `cf_verified_bot_category`. A reader that wants the edge's check can prefer it, as the traffic classifier does. That reader must not take the category `Search Engine Optimization` as search indexing, or the next bullet's ruling is undone.
- SEO-tool crawlers are not search indexing (Chris, 2026-12-15). `AhrefsBot` and `SemrushBot` store `other`. A vendor must not see them counted beside Google. The traffic classifier still maps them to `purpose_indexing`, and that difference is deliberate (`BOT_TRAFFIC_CLASSIFICATION.md` §2.2). `MJ12bot`, `DotBot` and `DataForSeoBot` store `other` too (ruled 2026-12-16). The traffic classifier still maps them to `purpose_indexing`, the same deliberate difference.
- What a vendor sees per group is a separate read-time allow-list (ruled 2026-12-15, the AI groups ruled 2026-12-16). Search indexing names Google and Bing only. Every label the list does not name shows as Other. So the stored `bot_purpose` stays finer than the display: a stored `index` row from `Applebot` still shows under Other.
- Rows written before `0159`: `scripts/ops/2026-12-page-view-bot-purpose-backfill/` sets `bot_purpose` from the stored label, except for six labels that mixed purposes (`LEGACY_MERGED_LABELS`), which stay NULL. Rule 2 says how the page shows them: under Other (ruled 2026-12-16). The script has not run on any deployed tier.
- The DQ check is `ai_crawler_rows_absent`, severity `warn`. It fails when no `is_bot = 1` row with a label in `AI_CRAWLER_LABELS` was written in the last three closed UTC days on a tier that has recorded one before. It counts by label, retired labels included, so it reads history without the backfill.
- `page_view_product_daily` does not carry the column. Its only bot dimension is `human`, and adding a purpose would multiply its cells for one panel. Crawls by purpose stay a raw read over `page_views`, like the other §3.7 live reads. The R2 archive copies it without a change, because the writer reads `SELECT *`. The raw envelope carries it as `derived.bot_purpose`.

### 3.6 Search-console per-URL storage — AECI-936

`search_console_daily` (`DATABASE_SCHEMA.md` §9, new subsection): `day`, `engine` (`google` | `bing`), `host`, `url`, `product_id` / `vendor_id` / pair columns resolved from the URL at write time (nullable, existence-checked), `impressions`, `clicks`, `ctr`, `position`, `fetched_at`. Primary key `(day, engine, host, url)`. Every row carries its host filter (the AECI-820 rule). Index-status reads (§6.2) land in `search_console_url_status`: `url`, `engine`, `verdict`, `last_crawled_at`, `canonical_url`, `checked_at`. Neither table joins `metrics_daily`, which stays platform-wide.

**As built, the schema and resolver (AECI-936 PR 1, migration `0161`, 2026-12-15).** Four tables, not two (`DATABASE_SCHEMA.md` §9.20 to §9.23). AECI-936 PR 2 added a fifth, the window ledger `search_console_window_pulls` (§9.24, migration `0162`). The Google pull writes four of the five (§6.1). AECI-937 writes Google's rows of `search_console_url_status` (§6.2). Bing's wait for AECI-938.

- `search_console_daily` is as above, plus `period_days`. Bing's per-page figure may cover a week, and its shape is not verified (§6.3). A Bing row can state the span it covers. NULL means one day.
- `search_console_url_status` adds `host`, `coverage_state`, `discovered_at`, `http_status` and the four entity columns. It keeps the latest state only, an unruled default.
- `search_console_query_windows` is new. §6.1 pulls a per-page query aggregate, and `search_console_daily` has no column for it. One row per URL and 28-day window: the distinct-query count, the clicks and impressions summed over named queries, and the engine's top ten strings as JSON. Operator-only, an unruled default.
- `search_console_pulls` is new. It is a ledger of which engine, host and day was pulled. Rule 7 in §2.3 needs it: without it a day with no rows could mean zero impressions or no pull. The backfill uses it as its cursor.
- Entity columns are resolved by `apps/api/src/lib/search-console-url-entity.ts`. Unlike `page_views` ingest it follows `slug_redirects`, because engines keep reporting an old URL after a rename. Only `www.aecintegrations.com` resolves. Every other `www.` URL is kept with NULL entity columns, an unruled default. "Existence-checked" means a slug with no live row and no redirect stores NULL.
- Every entity FK is `ON DELETE SET NULL`. A retraction detaches the entity and keeps the row, because these tables are the only copy.

### 3.7 Retention and rollups

`page_views` retention is 400 days (`PAGE_VIEWS_RETENTION_DAYS`) and the page aggregates live over `page_views_product_idx` and the §3.1 pair index, the same pattern as the admin panel. **No per-vendor rollup table in this contract.** Re-open trigger: the first vendor anniversary, or a request for a comparison older than 400 days. Either is answered first by reading the archive. Since AECI-1228 the 03:00 retention job copies every `page_views` day to the R2 bucket `aeci-page-views-archive-production` before the prune deletes it, and keeps the copy indefinitely (`ADMIN_PANEL_SPEC.md` §7.4 rule 5, ADR 0050). History older than 400 days is read from there with DuckDB (`ANALYTICS.md` §11c). No live request reads the archive, so building a rollup is a separate decision. `search_console_daily` is retained indefinitely (it is small and is the only copy). So are the three tables built beside it (§3.6).

**Amended 2026-12-06 (AECI-2262).** That separate decision is made. Chris ruled on 2026-11-29 that AECI-2262 is it. A per-product daily rollup now exists: `page_view_product_daily` (`DATABASE_SCHEMA.md` §9.18). It is not per vendor. It is keyed by day, attributed product, `human`, `owner_visit` and the traffic class at the day's build version, and it holds only `NOT_INTERNAL` rows. The pair fan-out is §3.1's: a pair view counts once for each endpoint product. It is pruned at 400 days with the raw rows. The first readers are the home "Most viewed" and trending keys. This report does not read it yet. When AECI-940 builds `GET /api/vendor/performance`, it should read closed days from the rollup and today raw, like `countProductViewsSince`. Its §2.3 rule 1 population (`owner_visit = 0`, automation classes out) is a filter on stored columns, but that reader does not offer it yet. Three things the report needs are still live reads over the window: distinct visitors, and the ASN and country breakdowns (Chris, 2026-11-29). §2.3 rule 5, "once in the vendor's total", still cannot be summed from per-product rows when one vendor owns both endpoints. The vendor total stays a raw read until a pair dimension is added.


### 3.8 Outbound clicks in D1 — AECI-940

Outbound clicks are the consented PostHog event `external_link_clicked` with the five properties of §3.2.
PostHog is the record, and ADR 0024 keeps every PostHog key out of the Workers, so a Worker cannot ask it.
This section records how the report gets the numbers. The text below is **as built**. §3.2 still governs
what a click means and which bucket it falls in.

**As built (AECI-940, 2026-12-16).**

- **A runner copies daily totals.** `.github/workflows/outbound-clicks-export.yml` runs at 02:20 UTC and holds
  a read-only PostHog personal API key as a GitHub secret. `apps/api/scripts/outbound-clicks-export.ts`
  runs one HogQL query per chunk of up to 31 UTC days against the production project (354071). The query
  groups inside PostHog by day, source page, owner, origin and purpose, so only totals leave it: no person,
  session, IP address or event row. It posts each day to `POST /api/internal/outbound-clicks/day`
  (`API_CONTRACTS.md` §6.12b). Each run re-pulls the trailing 7 complete UTC days, because late events land
  for a day or two. The Worker replaces the day. The one-time history backfill starts on 2026-10-10, the day
  clicks first carried their owner (AECI-933). Events before it carry no owner and are never read.
- **What a total counts.** Event `external_link_clicked`, `$host` = `www.aecintegrations.com`, PostHog's own bot
  verdict (`$virt_traffic_type = 'Regular'`) and PostHog's internal-user filter. The count covers visitors who
  accepted analytics only, so it is an undercount by design. It is not filtered by our own traffic classes.
  Vendor staff clicking their own links are **not** removed: PostHog has no owner-visit flag, unlike
  `page_views.owner_visit` (§3.3). **A click is never divided by views.** The two have different populations
  (§2.1 "never totals").
- **Click totals can be inflated by a third party.** The PostHog project key is public, so anyone can send
  `external_link_clicked` with any properties. Click totals come from analytics the browser reports. Views are
  counted by our servers and cannot be inflated that way. The report says so in operator mode: the click definition on
  the Performance page adds "Click totals come from analytics the browser reports, so a third party can inflate them.
  Views are counted by our servers and cannot be inflated that way." The vendor-facing wording is **not shipped**. It
  is a handoff item for AECI-2499, with the other vendor wording.
- **The query bounds forged events.** The HogQL query normalises inside PostHog. A group whose type, id, owner,
  origin or purpose is malformed collapses into one null bucket per day, and that bucket counts as `unattributed`.
  The runner then caps each day at `OUTBOUND_CLICKS_MAX_ROWS_PER_DAY` (5,000) rows. It keeps the largest rows, folds the
  rest into `unattributed` and posts the day with `truncated: true`. A one-day answer that hits HogQL's 50,000 row
  limit does not fail the run. Its `unattributed` count comes from a per-day total query, it is marked truncated, a
  `::warning::` is logged, and every other day still posts.
- **A guard stops a silent zero.** A second query, with the filters removed, counts the chunk's raw clicks. If
  PostHog holds at least 20 and the filtered query kept none, the run fails red and posts nothing for that
  chunk. A filter has stopped matching.
- **Storage.** `outbound_click_daily` and the day ledger `outbound_click_pulls` (`DATABASE_SCHEMA.md` §9.25 and
  §9.26, migration `0163`). Retention is 730 days, the privacy policy's two years for product analytics
  events. The prune of rows past 730 days stays on the post, an **open ruling for Chris** (ADR 0022, "prune location"). Both tables are exempt from `audit_log` (ADR 0022, 2026-12-16 amendment), and the vendor handoff
  (AECI-2499) re-runs that test.
- **A day not stored is unavailable, never zero** (§2.3 rule 7). A stored day with no clicks is a real zero. The
  ledger row tells them apart.
- **The reader** is `readClickFacts` in `apps/api/src/lib/vendor-performance.ts` over `lib/outbound-clicks.ts`.
  `measurement.outbound_clicks` is `available` when at least one day of the current window is stored, else
  `not_collected`. The new required field `measurement.outbound_clicks_from` is the oldest stored day over all
  time, or null. The page shows it in its facts list as "Clicks collected from <date>".
  - **Totals** count the stored days of the window only. `previous` is given only when **both** windows are fully
    stored, every day with a ledger row. Otherwise it is null, because a partly stored current window set against a
    whole previous one would read as a fall. The `outbound_clicks_partial` note says why the comparison is missing.
    The series is null on a day not stored.
  - **Rows that do not resolve are dropped.** At write time the Worker drops any row whose source id (product,
    vendor, or either pair side) or non-empty owner id is not in the catalog, and adds its clicks to the ledger's
    `unresolved`. A forged or stale id is never stored as a click. A row that resolved when written keeps its row if
    the catalog row is deleted later, with the entity column set to NULL.
  - **Clicks never create a row.** On the Integrations table a click only adds to a pair row the views rules already
    list (a live edge, or views or crawls). A pair that is not on the public site is not listed because it has clicks.
    The clicks come from browser-reported analytics with client-set ids, so they cannot decide what the report lists.
  - **Delivered clicks** are the §3.2 rule: `owner_vendor_id` is the vendor V. **Product rows** carry the delivered
    clicks from the product's own page. **Pair rows** carry the three §3.2 buckets: `to_you` (delivered),
    `shared` (`link_origin = 'aeci'` and the owner is not V) and `elsewhere`.
  - **A window with a truncated day** gets the `outbound_clicks_truncated` note (§4.4), with the number of days the
    export cut at the row cap. Click figures on those days are a floor.
  - **A window only partly stored** gets the `outbound_clicks_partial` note (§4.4). A click read that throws
    fails its own section, `clicks`, with a `partial_failure` note.
  - **`missing_docs_link`** (§5.2 item 6) fires on at least `SUGGEST_MIN_MECHANISM_CLICKS` delivered clicks over
    the stored days, or on at least `SUGGEST_MIN_MECHANISM_VIEWS` views on the window days not stored (all the
    views while clicks are not collected).
  - **The CSV** gains an `about` row `outbound_clicks_from`. The `outbound_clicks` definition says clicks are
    counted for visitors who accepted analytics, so the real number is higher. A day not stored is blank with
    the marker `not_collected`.
- **Vendor mode has no small-number floor for clicks.** Listing counts, like views, have none. The §2.4 floor
  covers the country and referrer breakdowns only, and clicks add no breakdown. A pair row with 1 click is
  shown. AECI-2499 re-runs this at the handoff. **A default, pending Chris's ruling.**
- **The scope of "delivered", a default, pending Chris's ruling.** The report counts delivered clicks from its own
  pages: the vendor's profile when no product is picked, its products' pages, and pair pages with an endpoint it
  owns. It does not count clicks on the vendor's links that sit on **other** vendors' pages, such as a
  third-party pair page that links to V's docs. §3.2 allows both readings. Counting the second needs a read by
  `owner_vendor_id`, which has no index.
- **Alerts.** Liveness entry `outbound-clicks-export` on `aeci.outbound_clicks.ingest`. Two `error`
  data-quality checks, `outbound_clicks_stale` and `outbound_clicks_gaps`. On an empty ledger (a fresh install)
  `outbound_clicks_stale` returns no finding, only the note "No day stored yet". The liveness entry's `activeFrom`
  (2026-12-23T00:00:00Z) covers a job that never ran. Triage and first-time setup are in
  `docs/runbooks/alerts.md`.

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
  search: { google: {...} | { unavailable: reason }, bing: {...} | { unavailable: reason } }   // §6, §4.4 "As built, the search section"
  suggestions: [{ kind, entity, href }]                // ≤ 3, §5.2 item 6
  notes: VendorNote[]                                  // §4.4
}
```

Every number is a count of rows after the §2 rules. `distinct visitors` does not exist on this contract. `measurement.classifier_version` is the latest classifier version in the window, or null when no day in it is classified; when the window spans a version change, the `classification_version_seam` note carries both versions and the change date (§2.3 rule 10).

**Amended 2026-12-15 (§1.1).** The payload above returns every product and every pair in one unpaged response. That no longer holds. The semantics change as follows. Exact shapes are AECI-940's, recorded in `API_CONTRACTS.md`.

- **`products` and `pairs` are paged lists.** Each takes a sort key (one of the table's columns, or name), a direction, and a page position. The page shows 10 rows first, then 25 more per step. The house convention is `PageQuerySchema` (page and perPage, `API_CONTRACTS.md` §2). A first page of 10 followed by steps of 25 does not map onto fixed pages. AECI-940 picks offset and limit, or a fixed page size the page trims, and records why. A keyset cursor is the audit-log exception (ADR 0046) and needs its own reason.
- **Sort is server-side, over the whole list.** A name sort uses `textAsc` / `textDesc` with the `id ASC` tiebreaker (`API_CONTRACTS.md` §3.2). Every sort ends on a stable tiebreaker, so "Show 25 more" never repeats or skips a row.
- **Each list returns its total count** of rows with activity, and separately the **count of rows with no activity** in the period. The page heading reads "10 of 100" from the total. The folded line reads from the zero-activity count. Rows with no activity are left out of the paged list by default. A request parameter returns them.
- **A name search parameter** narrows each list on the server. The page shows the box once a table has more than 10 rows.
- **`product` narrows every section** except `totals.profile_views` and the profile-view series, which come back marked not applicable while a product is picked (§1.1 amendment point 2). `pairs` narrows to pairs that include the product.
- **`countries`** is a new breakdown beside `sources`, with the §2.4 floor. Neither `sources` nor `countries` carries a total in the vendor payload (§2.4).
- **`crawls` groups by the display allow-list** (§1.1 amendment point 5). The vendor payload names only allow-listed crawlers. Everything else is one Other count, with no `bot_name` per crawler.
- **The admin payload adds `other_crawlers`**: each crawler inside Other with its count. It is absent from the vendor payload and the vendor CSV.
- **Totals, the series and the CSV cover every row.** Paging, search and the zero-activity fold change only what the two tables list.

### 4.2 `GET /api/vendor/performance/export`

Same query, `Content-Type: text/csv`, one row per day per metric, plus a header block carrying `window`, `measurement`, and the note codes, so the file is self-describing. The small-group floor applies. The print-friendly monthly report is the page's own print stylesheet over the same payload; there is no server-rendered PDF.

**Amended 2026-12-15 (§1.1).** The CSV is never paged. It carries every product and every pair, including those with no activity. The vendor CSV carries the country breakdown with the floor and no total row for sources or countries. The admin CSV carries exact counts with the floor marker, may carry those totals, and adds the "What is in Other" rows.

### 4.3 Authorization and gating

- `requireVendor()` then `requireCapability(c, 'analytics.view')`, in that order. The vendor id comes from the session and never from the request. All seats (decision 5): no owner check.
- A connector-only vendor holds no `vendor_entitlements` row (`STAGE_2_SPEC.md` §8.9), and since AECI-1355 no subscription, and therefore never passes the gate; the no-entitlement state (§5.3) must not imply that vendor can buy its way in. A `hybrid` vendor counts as an endpoint and does.
- **No `audit_log` row** (a read). **Never rate-limited** (AECI-773). **Not a `VendorPortalScope`**, not in `GET /api/vendor/updates`, not in `GET /api/vendor/me`; the page fetches on demand and re-fetches on its own filter changes only.
- `requireCapability` is the first consumer of `analytics.view`; no registry edit.

**The admin read (amended 2026-12-10, §1.1).** Built first, under AECI-940. The vendor bullets above wait for the handoff (§1.2).

- `GET /api/admin/vendors/:id/performance` and `GET /api/admin/vendors/:id/performance/export`. Same query and same payload as §4.1 and §4.2. The vendor id comes from the path. An unknown id is 404, like the other `/api/admin/vendors/:id` reads.
- Behind `requireAdmin()` only. No `analytics.view` check: the operator checks the data whatever the vendor's plan. The admin tab therefore never renders the "No entitlement" state.
- A read: **no `audit_log` row**, **never rate-limited**. Rows go in the `ADMIN_PANEL_SPEC.md` §6 endpoint table.
- **One reader.** Both endpoints call one module, which takes the vendor id and a floor mode. The vendor endpoint applies the §2.4 floor. The admin endpoint returns exact counts and marks each cell below the floor. That is the only branch. AECI-940 fixes the field name in `API_CONTRACTS.md`. *Amended 2026-12-15:* the floor mode now decides two things in the data. It decides the floored cells and their totals (§2.4), and whether `other_crawlers` is returned (§4.1). The third ruled difference, plain-text suggestions, is in the admin mount, not the reader. Both endpoints return the same suggestions with their `href`.
- **Open for AECI-940: the D1 read budget.** The weekly D1 query-cost report flags a read that averages over 5,000 rows across at least 5 runs (`OBSERVABILITY.md`, `D1_BUDGET_ALLOWLIST` in `apps/api/src/lib/d1-insights.ts`). Raw `page_views` and `page_view_classifications` reads are allowlisted already. `page_view_product_daily` reads are not. An operator-only tab will rarely reach 5 runs a week. At the handoff the vendor endpoint will. The `page_views` entry's reason also says no public read handler reads it, which a vendor read strains. AECI-940 measures the reader and decides whether it needs its own entry.

### 4.4 Caveat envelope — `VendorNote`

A **vendor-safe subset** of `AdminNoteCodeSchema` (`packages/shared/src/api/admin-panel.ts`), exported from a new `packages/shared/src/api/vendor-performance.ts` with the same `{ code, message }` shape, so the operator console and the vendor page describe the same bias in the same words. Minimum codes, revised 2026-10-23 (AECI-1445):

| Code | When | Admin counterpart |
|---|---|---|
| `classification_is_heuristic` | Unconditional. Views exclude rows classed as automation, and the classes are a heuristic judgement | exists (AECI-1345) |
| `days_unclassified` | Gated: some days with counted views have no stored classes, so their views are not filtered by class. `params.days` carries those days and `params.days_with_views` the days with counted views it is a share of, never the calendar days (AECI-941) | new, the window form of `tables_unclassified` |
| `classification_version_seam` | Gated: the window spans a classifier version change. `params` as on the admin code | exists (AECI-1345) |
| `series_spans_degraded_days` | Gated: some days in the window fail the arrival-telemetry coverage bar the admin code uses, which includes the AECI-868 days (§2.2). `params.degraded_days` carries the count | exists (AECI-869) |
| `search_console_not_connected`, `search_console_stale` | §6. One per engine. Google's fires while no day is stored. Bing's always fires, because no reader exists | new |
| `pair_attribution_starts_at` | The AECI-929 backfill boundary | new |
| `small_group_suppressed` | §2.4 floor applied | new |
| `partial_failure` | A section's source failed | new |
| `in_app_navigation_counted_from` | Gated: the window or its previous period starts before in-app navigation counted toward product and profile views (`params.since`). Ruled 2026-12-16, vendor-visible. It replaced the operator-only `views_exclude_in_app_navigation` | new (AECI-940) |
| `outbound_clicks_partial` | Gated: outbound clicks are collected, but the export has not stored every day of the window, so the click totals cover fewer days than the window. `params.days_collected`, `params.days`, `params.since` (§3.8) | new (AECI-940) |
| `outbound_clicks_truncated` | `warn`, gated: on some stored days of the window the export cut the day at its row cap (or at PostHog's row limit) and folded the rest into `unattributed`, so click figures on those days are a floor. A flood of forged events is the likely cause. `params.days` (§3.8) | new (AECI-940) |
| `referrer_source_is_unverified` | **PROPOSED 2026-12-15, not ruled.** Unconditional with any referrer-source breakdown. Proposed vendor wording: "A visitor's browser reports where it came from. We cannot check that report, so a source shown here is the one the browser claimed." | exists (AECI-624) |

AECI-940 adds every "new" code to `AdminNoteCodeSchema` too, so the vendor set stays a subset and both surfaces use the same words. Codes are additive; removing one is a contract change. The earlier list named `automation_filter_applied`, `arrival_telemetry_degraded` and `classifier_version_changed`. None exists in `AdminNoteCodeSchema`: AECI-1460 retired the first, and the other two were never the admin names. The table above replaces them.

The wireframe pass (AECI-939) found that the vendor set had no code for "a browser's claimed referrer may be wrong". The admin set has one, `referrer_source_is_unverified`. The last row above proposes adding it to the vendor subset. It is not in the minimum set until Chris rules.

**As built, the contract (AECI-940, 2026-12-15).** The shapes are in `packages/shared/src/api/vendor-performance.ts` and `API_CONTRACTS.md` §6.10. The reader and the three admin JSON routes are built (below).

- **Constants.** `packages/shared/src/api/vendor-performance-rules.ts` holds the floor, the small-sample threshold, the suppression thresholds, the search stale days, the table steps, the window limits and the crawl group keys. It is zod-free, so the lazy Performance route can import it.
- **Floor.** A counted source or country cell is `{ key, count, below_floor, complementary }`. The response's `floor_mode` picks vendor or operator (§4.3). The operator gets every cell that way. A vendor gets the cells it sees that way, then each hidden cell as `{ key, count: null }`, last, ordered by key. A hidden cell carries no flag, so a vendor cannot tell a floored cell from a complementary one.
- **Secondary suppression, ruled 2026-12-16 (rule N).** `complementary` marks a cell of 5 or more that a vendor does not see, only to protect the floored ones. The rule is `planSuppression` in the rules module. The smallest shown cells join the floored ones until at least 2 cells are hidden and they sum to at least 5, the floor. If that hides every cell, the table is withheld. §2.4 states what that guarantees. The first rule hid one extra cell beside a lone floored one, and the AECI-940 review showed four tables where a vendor could still work a count out. Under the ruled sum, `{US 100, GB 1, DE 1}` and `{US 100, GB 2, DE 1}` are withheld, `{US 100, FR 5, GB 1}` hides FR and GB, `{US 100, CA 5, FR 5, GB 2}` hides FR and GB, and `{US 40, CA 3, GB 2, IN 1}` shows US and hides the other three. The specs read `MIN_HIDDEN_CELLS` and `MIN_HIDDEN_SUM`, never a literal.
- **Withheld, with a cause (ruled 2026-12-16).** A withheld vendor table carries `cause`: `too_few_views` below `SMALL_SAMPLE_VIEWS`, else `protects_small_groups`. An operator table flagged `small_sample` carries the same value as `withheld_cause`. The page and the CSV give one message per cause.
- **Unknown states.** A day without figures is `{ day, unavailable: true, reason }`. Outbound clicks are `not_collected` while no day of the window is stored in D1 (§3.8), and every click figure is then null. Since 2026-12-16 a window day the export has not stored is null too. Profile views are `{ not_applicable: true }` while a product is picked.
- **Tables.** `offset` and `limit`, the reason recorded in `API_CONTRACTS.md` §3.1. A row has no activity when its view and click counts are all zero (ruled 2026-12-16, Z). Each page carries its `floor_mode` and `unlisted`, the count of rows not on the public site with activity.
- **Crawls.** Grouped by the read-time allow-list `apps/api/src/lib/crawl-display-groups.ts`, keyed on `bot_name`. The AI group lists, the fourth AI search indexing group, and Other for the retired `OpenAI` and `Meta` labels are ruled (2026-12-16, §1.1).
- **Notes.** The six "new" codes above are in `AdminNoteCodeSchema`. `referrer_source_is_unverified` is in `VendorNoteCodeSchema` by default, pending the ruling. The reader adds two more, both in the vendor subset: `window_partly_measured` and `in_app_navigation_counted_from`. The second replaced the operator-only `views_exclude_in_app_navigation` on Chris's ruling of 2026-12-16, so the report has no operator-only code any more and the schema's operator-only check went with it. The admin set no longer holds the old code either. On 2026-12-16 AECI-940 also added `outbound_clicks_truncated` and `outbound_clicks_partial` (§3.8). Both are a `warn` in `VendorNoteCodeSchema` and `AdminNoteCodeSchema`. The first says the export cut some days at its row cap. The second says outbound clicks are collected, but the export has not stored every day of the window.
- **Composition.** An operator-only response that explains the counted views. Kept, ruled 2026-12-16 (below).
- **Settled by the reader.** The D1 read budget (§4.3) and which population each breakdown counts (§2.4). See below.

**As built, the reader (AECI-940, 2026-12-15).** `apps/api/src/lib/vendor-performance.ts`, one module with a floor mode. The admin routes are `apps/api/src/routes/admin-vendor-performance.ts`: the summary, `/products`, `/pairs`, `/export` and `/composition`. The export, the suggestions and the composition are described below the reader. The vendor routes wait for the handoff.

- **Raw `page_views`, three walks.** `page_view_product_daily` cannot tell product views from pair views or count a pair once per vendor, so the reader reads raw rows. Walk 1 counts views over both windows. Walk 2 counts crawls over both windows. Walk 3 groups the current window by source and country. The module docblock carries the row-read arithmetic: about 6V + 2H rows for a summary, where V is the vendor's rows over both windows and H the human part.
- **The read budget.** The existing `"page_views"` entry of `D1_BUDGET_ALLOWLIST` covers these reads, and its reason now names this read. An operator tab rarely reaches five runs a week. The vendor endpoint at the handoff will, so a per-entity rollup (AECI-2499) should land first.
- **The entity rows drive the join.** A `UNION` of four seeks (vendor, product, pair A, pair B indexes) is the outer loop of a `CROSS JOIN` to `page_views` by rowid. An `OR` of the four terms, and an `id IN (... union ...)` filter, both lost to `page_views_bot_idx` once `HUMAN` sat beside them. The spec pins the plan.
- **Ownership, ruled 2026-12-16 (R).** A vendor owns every product with a `product_vendors` row for it, co-owned ones included. One function, `ownedProductsOf`.
- **Measurement.** `started_at` is the oldest day `page_views` holds, the same for every vendor. `earliest_available_day` is the later of it and the retention's oldest day. A day before `earliest_available_day` is `before_measurement`. A later day with no rows is a valid zero. A previous period is compared only when all of it is on or after `earliest_available_day`, else every `previous` is null. A window that starts before that day gets a `window_partly_measured` note with the measured day count. `claimed_at` is `vendors.owned_at`, null once `claim_ended_at` is set. `last_refreshed_at` is the newest `page_views` row. `classifier_version` is the latest version of the window and its previous period, null when no current-window day is classified.
- **Seam and notes.** The seam is read over the window and its previous period together, because the page compares them (§2.3 rule 10). `days_unclassified` counts only days with counted views, over both periods, and says so: "N of the M days with counted views". M is `params.days_with_views` (AECI-941). `pair_attribution_starts_at` fires when the previous window starts before 2026-10-09, the §7.3 placeholder of `ADMIN_PANEL_SPEC.md`, held in one constant (`PAIR_ATTRIBUTION_STARTS_AT`). The AECI-929 backfill has not run on production.
- **Which population each breakdown counts (§2.4).** Countries count every counted view, so with no product picked their sum equals profile plus product plus pair views. Sources count counted arrivals only, leaving out SPA hops, whose same-origin referrer reads as Direct. The countries case is exactly the subtraction §2.4 describes. Secondary suppression closes it (rule N, ruled 2026-12-16).
- **Small sample.** Below `SMALL_SAMPLE_VIEWS` counted views (20, ruled 2026-12-16 for now), a vendor gets each breakdown withheld, cause `too_few_views`. So does a table where the suppression rule would hide every cell, cause `protects_small_groups`. The operator gets the cells, flagged `small_sample: true` with the `withheld_cause`.
- **In-app navigation counts toward products and profiles (ruled 2026-12-16).** Rule 1 of §2.3 says arrival and SPA rows both count. Before AECI-940's ingest change only pair pages honoured it: the browser beacon sends `{ route, navigation: 'spa' }`, and ingest resolved a product or vendor from the path for arrivals only. A local beacon on 2026-12-15 showed an SPA row for `/products/fixture-bidbook` with no `product_id`. Since the change, `resolveEntity` in `page-view-ingest.ts` resolves an SPA view of `/products/<slug>` or `/vendors/<slug>` by the same slug lookup, one memoised read per distinct path per batch. An unknown or retired slug stores NULL, as for an arrival. A taxonomy page reached in-app still stores no term, because the ruling covers product and profile views. The reader needed no change: an SPA product row names its product and no pair, so it counts once. Sources still count arrivals only, because an SPA hop's referrer reads Direct. Countries count every counted view, SPA rows included, as before.
- **The seam.** `SPA_ENTITY_ATTRIBUTION_STARTS_AT` in `vendor-performance.ts` is the first UTC day SPA rows carry their ids on production. It is **2026-12-21**, production's deploy day (`70cc86f0`, 02:50 UTC). That day is partial. `in_app_navigation_counted_from` fires for both floor modes whenever the window's previous period starts before it, with `params.since`, and the composition fires it when its window does. One value serves every tier, so staging and demo name production's day. It is a constant rather than a date read from the data, because the read ("the first SPA row with an id") has no index to serve it, one forged beacon could move it, and the backfill moves it with no record. After the backfill runs on production, the constant moves back to the first day with SPA rows (its README). `POST_LAUNCH_MONITORING.md` §3d records the same change for the admin charts, one row per tier after each deploy.
- **Pairs.** A row per pair with both products known: every live catalog edge of an owned product, plus every pair with views or crawls. `relation.tier` is `delivered` when a live edge exists, else null. `reachable` and `buildable` are not computed yet. A pair view with one side unresolved counts in the totals and the product's pair views, with no pair row. The `name` sort orders by the displayed pair name, the two product names A to Z. A `change` sort puts rows with no previous figure last.
- **Only what the public site shows (ruled 2026-12-16, P and Q).** By default a table lists only what the public site shows. "Live" is the public pair page's test, `liveIntegrationOn` and `liveEvidencedPairOn` in `apps/api/src/lib/live-integration.ts`. An edge fails it when it is retired, vetoed by an endpoint vendor (AECI-2042, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11e), or touches a hidden product as an endpoint or connector (ADR 0052). A pair whose every edge fails it is not listed, even with views. A pair with no edge at all is still listed, as before. A pair with a hidden product is never listed or named. A hidden owned product has no picker entry, and as the `product` filter it is a 404. The views of all of these stay in the headline totals and the series, so the rows can sum to less. The CSV's `unlisted` definition says so. The no-activity counts and the suggestions never list them.
- **The "not on the public site" toggle (ruled 2026-12-16, P and Q).** Each table page carries `unlisted`, the count of rows off the public site that had views in the period. The page shows "Show N not on the public site" above the table only when N is above 0. The table reads accept `unlisted=include`, and those rows then join the active rows, sorted, searched and paged with the rest. The summary's first page never lists them. A row off the site carries `unlisted`. In operator mode it is `{ reasons }`, from `retired`, `vetoed` and `product_hidden`. In vendor mode it is `{}`, and the schema refuses a vendor row with reasons. An unlisted pair has an empty `relation`. The export takes the same parameter and, when asked, writes a `public_site` row marked `not_listed` (operator `not_listed:<reasons>`) before each such row.
- **The vendor-mode boundary (ruled 2026-12-16).** It lives in one function, `vendorMaySeeUnlisted` in the reader. A vendor sees a row only when every cause is its own: an integration it built and retired itself (`retired_by` owner or unset), a veto that is its own with no open veto by anyone else, or a hidden product it owns. Another vendor's hidden product, a retire by the other side and a mixed veto keep the row out of the vendor's rows and its count. The reader reads every flag in the one catalog query, with the ids passed through `json_each`, so the cost does not grow per row. `vendor-performance.spec.ts` covers each state in both modes. A retracted product is deleted (`retract-product.ts`), so it already had no row. `promotion_status` does not decide what the public product page shows, so the reader does not read it. Before this, the reader dropped only retired edges from its catalog read, and a pair with views was listed whatever its state.
- **Failures.** A crawl or breakdown read that throws returns its section as failed with a `partial_failure` note. The schema gained a failed state for `totals.crawls` and `totals.assistant_fetches`, and nullable pair crawl counts, so a crawl failure has an honest shape. The views walk is the report: its failure fails the request.

**As built, the export (AECI-940, 2026-12-15).** `GET /api/admin/vendors/:id/performance/export`, the §4.2 name, with the summary's query. `apps/api/src/lib/vendor-performance-export.ts` calls `readPerformanceReport`, the read behind the summary, and writes its payload and both full tables. So the file's numbers are the page's numbers for the same query.

- **One long table.** Eight columns: `section`, `period`, `day`, `measure`, `key`, `label`, `value`, `marker`. The `about`, `note` and `definition` rows come first: the window, the measurement facts, the scope, every note code with its message, and the counting rules in plain words. Then one `daily` row per day per measure for the window and the previous period, the `total` rows, every `product` and `pair` row with no-activity rows included, the `crawl` groups and their named crawlers, the `source` and `country` cells, and the search rows: `search` (totals, coverage and one row per day), `search_page` (one page's figures, keyed by URL) and, in the operator file only, `search_phrase` (`period` is the 28-day window).
- **Unknown is not zero.** A figure the report does not have is an empty `value` with a `marker`: `before_measurement`, `degraded`, `not_collected`, `not_applicable`, `not_measured`, `failed`, `hidden`, `withheld_small_sample` (too few views) or `withheld_small_groups` (withheld to protect small groups).
- **Floor modes.** The admin file is operator mode: exact counts with `below_floor` or `complementary` markers, the source and country totals, and `other_crawler` rows. The vendor-mode file exists for the handoff (`exportVendorPerformanceCsv` with `mode: 'vendor'`). It writes the vendor payload, so a hidden cell is blank and marked `hidden`, a withheld table is one marker row, and there is no total and no Other row. `vendor-performance-export.spec.ts` replays the four leak cases through it.
- **Safety.** Every cell goes through `toCsv` in `packages/shared/src/csv.ts`: the formula-injection guard, then RFC 4180 quoting with CRLF rows. UTF-8, no byte-order mark. The file name keeps only lowercase letters, digits and dashes. `Cache-Control: private, no-store`.

**As built, the suggestions (AECI-940, 2026-12-15).** `apps/api/src/lib/vendor-performance-suggestions.ts` builds the three rules of §5.2 item 6, and no others. The summary carries them, the same in both floor modes, `href` included. Every threshold is in one block of `vendor-performance-rules.ts`. The view thresholds are ruled 2026-12-16 at 5, for now. The click threshold is still PENDING RULING 2026-12-15.

| Kind | Fires when | Default |
|---|---|---|
| `unconfirmed_flows` | A pair has at least `SUGGEST_MIN_PAIR_VIEWS` counted views, and a live, attestable `integrations` row of it carries a claim with no live attestation by this vendor. The vendor checklist's rule: asserting and denying both answer, and a connector-powered row is left out | 5 views |
| `missing_docs_link` | A live mechanism of the pair has no docs link: an `integrations` row with no `docs_url` and no per-side `docs` link for the vendor's endpoint, or an evidenced pair with no `docs_url`. It fires on `SUGGEST_MIN_MECHANISM_CLICKS` delivered clicks. While clicks are `not_collected`, the pair's counted views stand in, at `SUGGEST_MIN_MECHANISM_VIEWS` | 1 click, or 5 views |
| `empty_usefulness` | An owned product has at least `SUGGEST_MIN_PRODUCT_VIEWS` counted views of its own page, and "How teams use it" is empty or unreadable | 5 views |

At most three, picked by `SUGGESTION_KIND_ORDER`: one of each kind, then a second of each. Within a kind, the largest figure first. Still PENDING RULING 2026-12-15. The `href` is the vendor portal editor: the integration's page under the vendor's product, the product's Integrations list for an evidenced pair, and the Audiences tab for "How teams use it". The paths come from `SUGGESTION_HREFS` in `vendor-performance-rules.ts`, and `vendor-suggestion-hrefs.component.spec.ts` resolves each against the portal's route table (AECI-941). A failed suggestions read leaves the list empty with a `partial_failure` note. The contract gained one optional field, `views` on `missing_docs_link`, so the stand-in figure is cited.

**As built, the search section (AECI-940, 2026-12-23).** `apps/api/src/lib/vendor-performance-search.ts` reads Google's figures. `vendor-performance.ts` places them on the report. Bing has no reader and stays `not_connected`.

- **Figures.** Clicks and impressions are sums. Click rate is summed clicks over summed impressions, null with no impressions. Average position is weighted by impressions, over the rows that have a position. Neither is ever an average of daily averages.
- **Scope.** The vendor's profile, its products and every integration page that names one of them. An integration page of two owned products counts once in the total, and once under each product when that product is picked. A picked product leaves the profile page out.
- **Days.** `search_console_pulls` decides. A stored day with no rows for the vendor is a true zero. A day with no ledger row is unavailable, with a reason: `waiting` (newer than the newest stored day), `missing` (older than it, a real gap) or `before_collection`. `waiting` is normal. Google reports a day 2 to 3 days later, and the pull runs weekly. Rows of a day with no ledger row are never counted, in the totals or in the pages.
- **Day basis.** Google's day is Pacific and the report's is UTC. They are matched by date.
- **Comparison.** `previous` is set only when every day of the window and of the previous window is stored. The default window ends yesterday, so its newest days are normally still waiting and it normally shows no comparison. The page says why. A custom period that ends on or before the newest stored day compares.
- **Pages.** One row per URL Google reported, so a renamed page has a row for each address. Default order is clicks, then impressions. It pages like the other tables: 10, then 25 more, from `GET .../performance/search-pages`. Rows not on the public site follow the P and Q rules above. Their figures stay in the totals.
- **Phrases, operator only (ruling X).** At most 4 of the 28-day windows that overlap the report window, newest first, 10 phrases each. The windows overlap one another, so they are never added together. Google withholds rare phrases, and only the top 10 per page are stored, so a phrase figure is a floor. Vendor mode never runs the read.
- **Small numbers in vendor mode.** Clicks and impressions per page are exact, with no floor. The §2.4 floor covers sources and countries, which describe a group of visitors. A page total describes a page, as a view count does. Google already withholds rare phrases, and a vendor gets none.
- **Stale.** `stale` is true when the newest pull is over 8 days old. The figures stay, with the date of the last pull.
- **Failure.** A failed read gives `{ unavailable: 'failed' }` and a `partial_failure` note for `search`. A failed phrase read costs only the phrases, noted as `search_phrases`.
- **Cost.** Four index seeks from migration `0161`, one per entity column, over the ids in one `json_each` array. The Worker receives one row per day and one per URL. `vendor-performance-search.spec.ts` pins the plans.
- **Not built: index status.** `search_console_url_status` has no writer (§6.2). The contract carries no index field until it does.
- **Not asked for, so unchanged:** the suggestions and the composition do not read search figures.

**As built, the composition (AECI-940, 2026-12-15). Kept, ruled 2026-12-16 (H).** `GET /api/admin/vendors/:id/performance/composition`, operator only, with the summary's query. `apps/api/src/lib/vendor-performance-composition.ts` makes one walk over the same entity rows as the summary, current window only, so the summary's cost does not change.

- **Candidates** are every `HUMAN` row of the vendor's pages in the window. Each takes one **reason**, the first §2.3 rule 1 test it fails, in `COMPOSITION_REASONS` order: internal, owner visit, identified automation, suspected automation, else counted. The reasons sum to the candidates, and `counted` equals the summary's profile, product and pair views.
- Each reason splits into arrivals and in-app hops. The counted rows split by class on their day's latest classifier version: human evidence, unresolved, no class on a classified day, and kept on an unclassified day. The days carry their versions, and the response counts classified and unclassified days. Those two count calendar days of the window. Its `days_unclassified` note counts something else, the days with counted views and no classes, and reads "N of the M days with counted views in this period" (AECI-941). With no day classified, a 30-day window with views on 29 days reads 0 of 30 days classified, and the note 29 of the 29 days with counted views.
- The schema keeps it from a vendor: its `floor_mode` is the literal `operator`, and `VendorPerformanceResponseSchema` refuses a `composition` key in either mode. The route, the module, the schema, `COMPOSITION_REASONS` and the admin panel stay together.
- The admin Insights tab shows it in `apps/web/src/app/admin/vendors/admin-vendor-composition.ts` (AECI-941): an operator-only panel below the report, fetched only when opened, following the page's filters. The shared Performance page does not know it exists. Its notes render through `aec-admin-notes`, the console's one note renderer.

---

## 5. The page — Epic C

### 5.1 Route, nav, fixtures

> **Amended 2026-12-10 (§1.1).** The page is one shared component with two mounts. The admin mount ships first. The vendor mount waits for the handoff (§1.2). The component takes its data source from the mount, so it holds no vendor-portal or admin dependency of its own.

- **Admin mount, first.** An **Insights** tab on `/admin/vendors/:id` (`ADMIN_PANEL_SPEC.md` §5.7), at `?tab=insights`. It reads `GET /api/admin/vendors/:id/performance` (§4.3). It renders the same sections and states as the vendor page, with one difference: the §2.4 marker cells. *Now five, all ruled:* the three below, the reason on a row not on the public site (§1.1, 2026-12-16 point 15), and the top search phrases (ruling X). *Amended 2026-12-15:* three differences, all ruled. The §2.4 marker cells, the "What is in Other" table (§5.2 item 6) and plain-text suggestions (§5.2 item 6). The tab label **Insights** is provisional (§1.1 amendment point 12). It never renders "No entitlement", because the admin read has no capability gate.
- **Vendor mount, at the handoff.** Route `performance` under `VENDOR_SECTION_ROUTES`, one entry in `VENDOR_NAV_ITEMS` labelled **Performance** (the two-file rule). It is vendor-level, not product-level; the product filter lives on the page. *Amended 2026-12-15, provisional:* the nav entry sits after Products, and the page heading is **Performance** on both mounts (§1.1 amendment point 12).
- `/preview/vendor-dashboard/performance` renders the same component against fixtures, and the fixture set includes the zero-activity, no-entitlement, degraded, and search-not-connected states on day one.
  *As built (AECI-941):* the preview is `/preview/performance?mode=operator|vendor&state=…`, a standalone route, because the vendor mount does not exist yet. Its states are listed in `apps/web/src/app/performance/performance-fixtures.ts`. When the vendor route lands at the handoff, it can also render under `/preview/vendor-dashboard/performance`.
- Data loads on demand from §4.1 (or its admin twin), never through `VendorPortalStore`.

### 5.2 Sections, in order

1. **Period and scope.** Default last 30 complete days; 1 / 7 / 90 / custom where history exists. The 1-day window is the last complete UTC day (yesterday, never the last 24 hours), added 2026-09-17 for the overview tile (§5.6). Product filter. Shows timezone (UTC), measurement start date, claim date when present, last refresh, classifier version.
2. **Attention and actions.** Profile views, product views, pair views, outbound clicks, crawls, assistant fetches. Views and actions never share a card. Previous-period absolute counts beside changes. No funnel across unmatched populations.
3. **Activity over time.** One metric at a time with its previous period. No dual axes. Table alternative. Gaps stay gaps.
4. **Product performance.** Sortable table: views, pair views, outbound clicks, change. Row selection narrows the page.
5. **Integration interest.** Same columns as the product table, plus crawls and assistant fetches per pair, both orientations merged. Selecting a pair shows outbound clicks split into "to you" and "elsewhere" with destination ownership. Delivered / reachable / buildable vocabulary retained where it applies.
6. **Crawlers and discovery.** Crawls by purpose with the §2.3(2) disclaimer; referrer sources with the small-group floor; the search-console block (§6) or its not-connected state; at most three suggestions, each an evidence-attached gap (an unconfirmed claim on a viewed pair, a missing docs URL on a clicked mechanism, an empty rich field on a viewed product), linking to the existing editor and promising nothing about traffic or ranking.
7. **Download and definitions.** CSV export; print view; inline definitions naming every rule in §2 in plain words, including the crawl disclaimer and the pre-claim label.

> **Amended 2026-12-15 (§1.1).** Rulings on the sections above.
>
> - **Item 1.** The product filter is a searchable picker over the vendor's own products. A picked product narrows every section except company profile views, which show as not applicable. Whether the shared `<aec-product-combobox>` fits is AECI-941's call: it searches every published product, not one vendor's.
> - **Item 3.** The chart is allowed in the vendor portal. One chart, one metric at a time, with its table alternative (`DESIGN.md` "Data visualization", amended 2026-12-15).
> - **Items 4 and 5.** Each table shows the top 10 rows by the active sort, then "Show 25 more". The heading shows the full count, as in "10 of 100". A search box appears once the table has more than 10 rows. Rows with no activity fold into one line, such as "88 products had no views in this period", with a control to show them. Sort runs on the server over the whole list (§4.1). The headline totals, the chart and the CSV cover every row. This is a ruled departure from the Same-Behavior Rule (`DESIGN.md`).
> - **Item 6, crawls.** Crawl groups name only allow-listed crawlers. Everything else is "Other" (§1.1 amendment point 5). The admin tab adds a "What is in Other" table, each crawler with its count. Vendors never see it.
> - **Item 6, breakdowns.** A country breakdown sits beside referrer sources, under the same floor. In the vendor view neither table shows a total (§2.4).
> - **Item 6, suggestions.** The vendor view links each suggestion to its editor. The admin tab shows the same suggestion as plain text, with no link.
> - **Item 7, outbound clicks.** The definitions name the consent limit on outbound clicks (§2.1). **PROPOSED 2026-12-15, not ruled:** "Outbound clicks are counted only for visitors who accepted analytics, so the real number is higher."

> **Docs hook (2026-10-13).** No public page promises this reporting. The "Coming soon" sections on `/vendor-program` and `/docs/vendors/plans` were removed on 2026-10-13 (Chris) because they said it was "coming to Managed" before its tier was ruled. The PR that first shows the page to a vendor (the handoff, §1.2; amended 2026-12-10) adds the reporting to the comparison table (`apps/web/src/app/docs/docs-plans-comparison.ts`) as `analytics.view` rows and to the Plans page's feature lists, under whichever plan the ruling picks. Until then, no page names a plan for it.

### 5.3 States

| State | Behaviour |
|---|---|
| First use | Measurement start date and when the first complete report will exist. |
| Valid zero | "No recorded activity" with one profile-management action. Never implies an upgrade brings visitors. This is the **normal** launch state (draft finding 2). |
| Small sample | Counts stay; percentages and breakdowns withheld. The threshold is 20 views, ruled 2026-12-16 for now (`SMALL_SAMPLE_VIEWS`). The message names its cause: too few views, or withheld to protect small groups. |
| Loading | Skeletons in the report layout. |
| Failed | The report read failed. One box says "The report did not load." with "Try again". Only a 401 or 403 adds "Your session may have expired.", as on the admin console's other screens. The source rejects with `PerformanceSessionError` for those two. Preview states `failed` and `failed-session` (AECI-941). |
| Partial failure | Available sections stay; stale sections show their timestamp and an inline retry. |
| Degraded telemetry | The interval is marked and the chart does not join across it. The degraded days stay in the totals, and the `series_spans_degraded_days` note says so (ruled 2026-12-16). |
| No entitlement | Explains that Performance is part of Verified; portal and plan panel stay reachable. Connector-only wording per §4.3. Vendor mount only. The final wording waits for the handoff and its plan ruling (amended 2026-12-10). **OPEN (2026-12-15):** "part of Verified" is stale. Performance is the Insights rung since 2026-10-13 (§1.1, decision 2 amendment). No wireframe or build may ship the word "Verified" here. AECI-2499 writes the wording once the rung is ruled. |
| Search not connected / stale | The block explains the console is not connected or the last pull is older than 8 days (`SEARCH_CONSOLE_STALE_DAYS`, ruled 2026-12-16). The page ships in this state if epic AECI-931 is not yet flowing (amended 2026-12-10). Each engine has its own state. |
| Search partly stored | Days Google has not reported yet get a quiet sentence and an outlined gap. A day whose collection did not finish gets a notice and a hatched gap. Neither is a zero (§4.4). |
| Search connected, nothing shown | Every stored day counts zero. The page says Google showed none of these pages in the days collected. |
| Search failed | The block says so. The rest of the report stands, with a `partial_failure` note. |
| Long history | States the earliest available date (400 days). |

### 5.4 Design — wireframes first (decision 9) — AECI-939

Before any component is written: `/impeccable critique` of the existing portal for the baseline, then a Mobbin search for the anchor site of *this* surface (an analytics or performance dashboard inside a B2B product that reads restrained and evidence-first), recorded on AECI-939 under the Anchor-Site Rule. Wireframes for sections 1–7 and every §5.3 state, on desktop and a narrow viewport, reviewed by the operator before AECI-941 starts. Design work then runs the `AGENTS.md` design checklist: build via Impeccable, `npx impeccable detect` against the running route (never a file path), axe locally, light theme only.

> **Anchor site, ruled 2026-12-15: Shopify admin Analytics.** Shopify admin already anchors the vendor portal (`DESIGN.md`, the vendor portal entries). Components for this page come from the same site (the Anchor-Site Rule). AECI-939 records the Mobbin screens on the issue. AECI-941 records them in `DESIGN.md`.

### 5.5 Accessibility and i18n

Every visible string through `i18n` / `$localize`. The chart has a table alternative and never encodes meaning in colour alone (`dataviz` skill). Keyboard-operated filters and sortable headers with visible focus. Long product names wrap. The suggestions list is a list, not a card grid.

### 5.6 Overview tile (added 2026-09-17, AECI-983)

The vendor overview carried a **Views** tile in its glance band (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.10). AECI-983 shipped it as a placeholder with no number and no server read. From 2026-10-08 it said only "Coming soon". **Removed 2026-10-13 (Chris).** The tile and its component (`vendor-views-tile.ts`) are deleted, and the band shows two tiles: In conflict and Suggestions about your listing. A "Coming soon" tile promised a feature whose plan was not yet ruled. AECI-941 builds the tile again when the figure ships, as a third tile in the band, to the rules below. It also updates `docs/vendors/your-dashboard` and adds the performance page `STAGE_2_PRODUCT_DOCS_SPEC.md` §6 defers, in the same PR.

> **Amended 2026-12-10 (§1.1).** The tile, the `docs/vendors/your-dashboard` update and the help page wait for the handoff (§1.2). The admin Insights tab has no tile. The rules below are unchanged.

- **Windows.** 1d = the last complete UTC day. 1w = the last 7 complete UTC days. 1m = the last 30 complete UTC days. The overview defaults to **1w**. The page keeps its own 30-day default (§5.2 item 1).
- **Comparison.** Each window shows the previous same-length window as an absolute count. §2.3 rule 8 is unchanged: never a percentage, and never across a classifier version boundary.
- **Source and gate.** The tile reads the same §4.1 endpoint the page reads, gated by `analytics.view` exactly as the page is. It is a read outside the AECI-516 cursor, like the page, so it is the one tile in the band that does not live-update.
- **Binding.** The tile emits the chosen period, and the overview section fetches on it. The toggle is an `aria-pressed` button set (`DESIGN.md`, Views period toggle).
- **Disclosure.** The tile going live is a vendor-facing count, so it ships in the same release as the AECI-942 privacy sentence, never before it. That release is the handoff (§1.2).

---

## 6. Search-console channel — Epic B

### 6.1 Google per-URL pull — AECI-936

Extends AECI-820's weekly pull. Same service account, same host-filter rule. Search Analytics with `page` dimension for every catalogue URL (`/vendors/:slug`, `/products/:slug`, pair pages), writing `search_console_daily` (§3.6). The `query` dimension is pulled **per page in aggregate** and stored only as counts of distinct queries plus the top ten query strings per page, which is what Google already exposes and never joins a visitor. `searchAppearance` per page is stored where present. Fail-open, `discardResponseBody` on every unread body, no unbounded fan-out (AECI-666).

**As built (AECI-936 PR 2, 2026-12-15).** A new job, `search-console-pages` (`apps/api/src/lib/search-console-pages.ts`), not an extension of the `search-ingest` code. The Sunday 22:00 UTC `search-ingest` tick enqueues both jobs in one `sendBatch` on the reconcile queue. No new cron.

- **One call per Pacific day**, `dimensions: ['page']`, the `www.` filter, `dataState: 'final'`, `rowLimit` 25,000, paged by `startRow` only when a page comes back full. Rows are kept for every `www.` URL Google reports, with NULL entity columns where none applies. The resolver runs once per day.
- **Weekly:** the newest 14 complete days, ending three Pacific days back, `source = 'weekly'`. A pull replaces the day: its old rows and ledger row are deleted in the first batch, so a late final replaces the earlier figure and a URL Google dropped is gone. A `date` call first tells which days are final. An empty answer for a day after the newest final day writes nothing.
- **Backfill:** every day since **2026-07-05** with no ledger row, oldest first, 28 days per chained Queue message, `source = 'backfill'`. 2026-07-05 is the launch day (ADR 0019). A day older than 470 days is never asked for, so a day Google no longer holds is never recorded as zero. The ledger is the state: a message needs no cursor to resume. The cursor only moves past days that failed earlier in the same run.
- **Query windows:** 28 days, ending every 7 days, one `page` + `query` call each, into `search_console_query_windows`. The weekly run re-pulls the two that end in its range. The backfill pulls up to four windows with no window-ledger row (`search_console_window_pulls`) per message. A window is replaced whole, and its ledger row comes last, so a window whose write stopped part-way is pulled again. An answer with no named query ledgers `rows = 0`.
- **Not pulled: `searchAppearance`.** Google cannot group it with `page`, so it needs its own calls per appearance type. A follow-up.
- **Rule 7 (§2.3).** A failed call writes no ledger row, so the day stays a gap. A day's ledger row is the last statement of its last batch, so a ledger row means every row of the day is in.
- **§4.4 notes.** `readSearchConsoleFreshness(db, engine)` returns the newest ledger `fetched_at` and the note: `search_console_not_connected` with no ledger row, `search_console_stale` when the newest pull is more than `SEARCH_CONSOLE_STALE_DAYS` (8, ruled 2026-12-16) days old. The reader is AECI-940's.
- **Limits.** Three Google calls in flight, one token exchange per message, at most 73 Google requests and about 250 D1 calls per message. A message stops starting days at 200,000 Google rows, and stops starting days and windows after 5 minutes (`SCP_TIME_BUDGET_MS`), so a slow Google cannot hold the shared reconcile queue past the 15-minute consumer cap. The rest goes to the next chained message. A 429 or a refused key ends the chain until the next Sunday.
- **Re-run and alerts (AECI-936, Chris's ruling of 2026-12-16).** Delete-and-replace stands on two conditions: a hole can be fixed with one action, and no failure is silent. `ops:search-console-repull` sends one message with a day range, a window range or `--all`, and the consumer runs it as `phase: 'repull'` through this same code, `source = 'repull'`, chained the same way. `GET /api/admin/seo/search-console-pulls` lists every day and window with its ledger state and the holes, and Panel 4 of `/admin/seo` shows them (`ADMIN_PANEL_SPEC.md` §5.24.7a). Any run short of clean records `job_runs` `failed`, so the `cron-job-failed-alert` email goes out the same day with the days, windows and command. An empty answer for a final day or window that holds rows keeps the old rows and reports `emptied`. Three `error` data-quality checks back this up: `search_console_pull_missed`, `search_console_stale` and `search_console_gaps`. Runbook: `docs/runbooks/alerts.md` "Re-pull Search Console days or windows".

### 6.2 URL Inspection — AECI-937

Weekly, **every catalog page, paying vendors' pages first**, writing `search_console_url_status`. Chris ruled this on 2026-12-15 (ruling W). It replaces the earlier "paying vendors' URLs only". The budget is a constant in code with its reasoning. The sweep is never used to sample an indexed count (the AECI-820 rule). If the budget is reached the job stops and warns; that alone never fails the cron.

**As built (AECI-937, 2026-12-23).** The `search-console-urls` job, `apps/api/src/lib/search-console-urls.ts`. The Sunday 22:00 UTC `search-ingest` tick enqueues it third, in the same `sendBatch`, on the reconcile queue. No new cron. Migration `0164` adds the request ledger `google_inspection_usage` and the column `last_failed_at`.

- **Quota.** Google allows 2,000 inspections a day and 600 a minute per property ([usage limits](https://developers.google.com/webmaster-tools/limits), read 2026-12-23). The method needs the `webmasters.readonly` scope, which the AECI-1236 key already has.
- **Budget: 300 requests in any 20 hours** (`apps/api/src/lib/google-inspection-budget.ts`). That is 2,000, less the 1,500 the daily `gsc-inspect` may use, less 200 kept for a person in Search Console. Google does not say whether the Search Console screen shares the API quota, so the reserve assumes it does. The scheduled sweep and `--all` may use 270. The other 30 are kept for `--urls` and `--vendor`, so failed pages can be asked again the same day. Both jobs reserve each request, retries included, in `google_inspection_usage` before they send it, and together they stop at 1,800. If the ledger cannot be written, nothing is sent. The window is 20 hours so that a daily schedule would get its full budget every day. The pace is 120 a minute.
- **Order.** Pages of vendors with a live license come first: their profile, products and pair pages. Complimentary licenses count. Then pages never inspected, then the oldest inspection. A third of each run is kept for other pages while any are due, so one large vendor cannot starve the rest. A page inspected in the last five days is not due. Pages whose last check failed go to the end, the longest wait first, at most ten a run while other pages are due. So pages that always fail are still asked and reported, and never hold up the rest.
- **Resume.** The stored `checked_at` and `last_failed_at` are the only state. The next run starts with the pages this one did not reach.
- **How long a sweep takes.** Longer than pages divided by the budget. Licensed pages come due again every run and take up to 180 of the 270 slots, so the other pages share what is left. `GET /api/admin/seo/url-inspections` gives the production figure as `full_sweep_runs`. The table is for 8,500 pages, an upper bound from the catalog size in `MY_STACK_SPEC.md`, with no failed call. The spec checks each figure against the plan itself. The cadence is weekly because this section says so. It is one constant, `USI_CADENCE_DAYS`, beside the cron.

  | Licensed pages | Weekly, in weeks | Daily, in days |
  |---|---|---|
  | 0 | 32 | 32 |
  | 50 | 39 | 33 |
  | 100 | 50 | 34 |
  | 200 | 93 | 36 |
  | 500 | 89 | 44 |

- **Stored:** `verdict`, `coverage_state`, `last_crawled_at`, `canonical_url` (Google's choice), the entity columns and `checked_at`. Latest answer only, no history. A field Google omits is NULL. **Not stored:** the declared canonical, `robotsTxtState`, `indexingState`, `pageFetchState` and `crawledAs`. There is no column for them and nothing here asks for them.
- **A failed inspection keeps the old answer.** The row keeps its values and its `checked_at`, and only `last_failed_at` is set. A page never answered gets a row with no verdict, which every reader treats as not inspected. An answer with no verdict counts as a failure.
- **Stops.** A quota refusal (429, or a 403 with a quota reason), a refused key, or a slice of calls that all fail when the home page fails too. Nothing is retried until the next run.
- **Re-run and alerts.** `ops:search-console-reinspect` takes `--urls`, `--vendor`, `--all` or `--sweep`. `--older-than` lets repeated `--vendor` and `--all` runs carry on one pass and end clean. A run sends one `cron-job-failed-alert` email when it ends, the same day, if a page failed or it was stopped. The email names the pages, the budget left and the command. Two cases are quiet, with a warning log only: our own budget ended a `sweep` or `--all` run, and Google's quota ended one that had answers when the run before did not end so. Google words a blocked project like a spent quota, so a quota stop with no answer, or two in a row, does email. Two `error` data-quality checks back it up: `search_console_urls_missed` and `search_console_urls_stalled`. Runbook: `docs/runbooks/alerts.md` "Re-inspect pages in Google".
- **Read hook.** `readGoogleIndexStatus(db, paths)` in `apps/api/src/lib/google-index-status.ts` returns each page's stored answer with its `checked_at`, or `{ unavailable: 'not_inspected' }`. The report does not call it yet.
- **Untested live.** No call to Google has been made with this code. The tests use the documented response shapes. The runbook lists what to check on the first production run.
- **Before a vendor sees this (AECI-2499).** The [Google APIs terms](https://developers.google.com/terms) §5(e) forbid permanent copies of API content, and public display to third parties, unless the content owner or the law permits it. Whether that covers our own property's data is not settled here. It needs a ruling before the handoff.

### 6.3 Bing Webmaster Tools — AECI-938

Key-based API. Per-URL page stats and per-URL query stats into `search_console_daily` with `engine = 'bing'`; per-URL info (last crawled, discovered) into `search_console_url_status`. **Method names are verified against the Bing Webmaster API reference in the issue before any code**, because this spec's list came from memory. Bing's index feeds DuckDuckGo, Yahoo, Copilot, and ChatGPT search, which is why it is in scope; every Bing figure is labelled Bing's.

**Bing's per-page shape is unverified (noted 2026-12-15, AECI-936).** `GetPageStats` is documented as "top pages, updated weekly" with no stated window. Nobody has captured a real per-page response. Whether a row is one day or one week is unknown, and so are Bing's quotas and history depth. `search_console_daily.period_days` lets a Bing row state its span. AECI-938 captures one real response before it writes any row.

### 6.4 Credentials

The operator provisions the GSC service account (shared with AECI-820) and the Bing API key, per the per-env secret convention in `environments.md` — tracked as **AECI-949**, which blocks AECI-936 and AECI-938. Absent credentials → the block renders "not connected" (§5.3); nothing errors.

> **Status 2026-12-10 (Chris, verified against the deployed production API Worker).** AECI-949 is mostly satisfied.
>
> - `GSC_SA_KEY_JSON` is a secret on `aeci-api-production`. It is the AECI-1236 key, scope `webmasters.readonly`. The daily `gsc-inspect` run and the AECI-820 weekly `search-ingest` run already use it (`environments.md`, secrets table). AECI-936 is not blocked on Google credentials.
> - `BWT_API_KEY` is a secret on `aeci-api-production`. It is the AECI-821 key.
> - `BWT_SITE_URL` is still unset in `apps/api/wrangler.jsonc`. Until it is set, the Bing lane skips with `no_site_url` (`environments.md`, "Bing Webmaster Tools ingest per tier", step 6). AECI-938 needs it.
> - **Update 2026-12-16 (AECI-936).** Chris read the site from BWT as `https://www.aecintegrations.com/`. It is now set in the production block, so the AECI-821 site-level Bing lane runs from the next promote. The per-page Bing pull is still AECI-938's.
> - Both keys are production only. Staging and demo stay "not connected".
>
> AECI-820 and AECI-821 pull **site-level** figures into `metrics_daily`. No per-URL store exists yet: `search_console_daily` and `search_console_url_status` (§3.6) arrive with AECI-936. The page does not wait for them (§1.1 amendment point 6).

---

## 7. Public disclosures — AECI-942

### 7.1 Privacy policy

Add to `apps/web/src/content/legal/privacy-policy.md`, in the sharing section, in sentence case:

> We share aggregate statistics about a listing, such as how many times it was viewed, crawled by search engines, or clicked through, with the vendor that owns that listing. These statistics are counts only. They do not include your name, email address, IP address, browsing history, search terms, or any other information about you as an individual.

Update the "last updated" date. Ships in the same release that first shows the page to a vendor (the handoff, §1.2), never before it. Amended 2026-12-10: it does not ship with the admin Insights tab, because that tab shares nothing with a vendor. The §7.2 sentence follows the same rule.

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
| AECI-940 | `ADMIN_PANEL_SPEC.md` §6 (the two admin endpoint rows move from "not yet shipped" to shipped), `API_CONTRACTS.md` (the admin endpoint and the floor marker), `DATABASE_SCHEMA.md` §9.7 "Read by" list and the `admin-classification.ts` docblock (the window class filter, §2.2), the `AdminNoteCodeSchema` table for the §4.4 codes it adds, `OBSERVABILITY.md` if the reader needs a D1 budget entry (§4.3) The outbound click export (§3.8): `DATABASE_SCHEMA.md` §9.25 and §9.26, `API_CONTRACTS.md` §6.12b, `ANALYTICS.md` §4, `OBSERVABILITY.md` (the heartbeat), `POST_LAUNCH_MONITORING.md`, `waf-rate-limits.md` §6.2, `environments.md` and `CICD_PLAN.md` (the secrets and the workflow), `runbooks/alerts.md`, ADR 0022 (2026-12-16 amendment) |
| AECI-941 | `ADMIN_PANEL_SPEC.md` §5.7 (the Insights tab, as built), `DESIGN.md` (the surface entry and its anchor site), `docs/design/LESSONS.md` |
| AECI-2499, the handoff (§1.2) | `STAGE_2_VENDOR_PORTAL_SPEC.md` §6 (an as-built subsection), `API_CONTRACTS.md` §6.14 (the vendor endpoint), `AUTH_AND_RLS.md` §4 (the capability consumer), the help pages (§5.6), `ROADMAP.md` §1.4 and §4.4 |
| AECI-942 | `privacy-policy.md`, `/methodology` content, `STAGE_2_5_SPEC.md` §7.1. Ships with the handoff |
| all | this document's as-built subsections; `AGENTS.md` source-of-truth row if the description changes |

## 10. Cross-references

- `docs/design/vendor-performance-direction.md` — the discovery draft and the 2026-09-14 verification findings this contract rests on.
- `STAGE_2_5_SPEC.md` §10 — the admission paragraph.
- `STAGE_3_SPEC.md` §4 — the two deferrals recorded there.
- `ADMIN_PANEL_SPEC.md` §7.3, §13 — `page_views` ingest and its decisions.
- `STAGE_2_PAID_TIERS_SPEC.md` §3.1–§3.3 — the capability registry and where `hasCapability` may be consulted.
- `STAGE_2_REALTIME_SPEC.md` §2.2 — the cursor invariant this page stays outside.
