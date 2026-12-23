# Vendor plan data-readiness audit

- **Updated 2026-10-28 (AECI-1522):** the plan and billing findings now describe the audited commit
  and say what replaced it. The snapshot date stays 2026-09-30. Current truth is
  `docs/VENDOR_SIGNUP_PROCESS.md`.
- **Commit reviewed:** `2380b3675dfa79e8151117ce7428066ffcd3bc8c` (equal to `origin/main`)
- **Date:** 2026-09-30. **Revised 2026-10-01** to fold in a separate Cloudflare traffic
  investigation (see "Cloudflare edge data" below).
- **Production at audit time:** `d269cf71`, deployed 2026-09-25 02:15 UTC (from `GET /_version`).
  Production is 12 commits behind `main`. That includes the AECI-1147 epic (`1ddfefbc`).
- **Method:** read-only. Code and specs on `main`. Linear issues read over GraphQL. PostHog project
  354071 (production) queried with HogQL for 2026-07-02 to 2026-09-30. Nothing was changed anywhere.
- **Status words:** _specified_ = in a spec, no code. _merged_ = in code on `main`. _deployed_ = in
  the production SHA. _observed_ = seen in production data. _edge-observed_ = seen in Cloudflare's
  own request logs for September 2026.

### Cloudflare edge data (added 2026-10-01)

A separate session on 2026-10-01 pulled Cloudflare's analytics for the `www` zone. This audit did
not re-run those pulls. Its figures are quoted from that session's handoff. Four facts change this
report:

- **Cloudflare is the only consent-independent, user-agent-level record we have.** `page_views`
  keeps only a user-agent hash and only successful renders. Since AECI-1386 a DNT/GPC visit keeps
  not even the hash: its row is an anonymous counter (`privacy_signal = true`). PostHog custom events cover about 1 in 8
  visitors. Cloudflare's per-request dataset has path, user agent, verified-bot flag, referrer and
  query string for every request. Cloudflare Web Analytics page loads are already on our pages, keep
  paths for 184 days, and need no consent. They are a candidate source for Insights view counts.
  They have a gap from 2026-10-04 to 2026-10-14, because the setting did not follow the zone move (AECI-1307).
  The gap dates are in `scripts/ops/2026-10-traffic-history/README.md`.
- **That record expires.** Per-request detail was kept 31 days on Pro. The zone moved to
  Enterprise on 2026-10-04, and the new zone keeps 90 days (firewall events 31). Verified
  2026-10-13 (AECI-1302). Logpush runs on any plan, is about 1 to 2 GB a month for us, and
  captures only from the day it starts. *2026-10-22:* the edge request log is decided (ADR 0045):
  both datasets to R2 bucket `aeci-edge-log-prod-us`, kept 400 days. AECI-1447 started the jobs on 2026-10-22.
- **The days before Logpush are backed up.** Thirty-one days of hourly requests, daily rollups since
  2026-04-08 and six months of Web Analytics page loads are in R2 bucket `aeci-edge-log-prod-us` on
  The WBS Project account, under `graphql-backfill/`. Three pulls: 2026-10-01, a 2026-10-13 refresh
  across the zone move (query string and network lost for 2026-10-01 to 2026-10-04), and a final pull
  on 2026-10-24 that overlaps the first Logpush day by about 43 hours (AECI-1448). It is the only copy
  of the days before 2026-10-22, kept 400 days from upload. The pull scripts and row counts are in
  `scripts/ops/2026-10-traffic-history/` and `scripts/ops/2026-10-ai-assistant-fetch-history/`.
- **AI assistants are a real, measurable audience.** September had about 790 verified on-demand
  assistant fetches and 51 ChatGPT-referred visits. Our own data shows almost none of it (items 13
  and 11d).

### Decisions and issues filed (added 2026-10-01)

Chris reviewed this report on 2026-10-01. These rulings supersede the matching findings below.

- **Free plan is a deliberate state of the existing portal.** Plans and checklists live at the
  product level. Epic AECI-1212.
- **Company details are editable on every plan.** So are product description, website, logo and
  categories, the four `listing_tier` ranking inputs. Section 5 coupling 1 is resolved by this.
- **Data-flow confirmation stays a Managed feature.** Free vendors cannot create vendor agreement.
  Section 5 coupling 2 stands as a deliberate positioning choice. *Reversed 2026-11-24 (ruling 5
  on epic AECI-2035, AECI-2038): confirming is on every plan, so coupling 2 is resolved.*
- **"Looked and changed nothing" counts as a pilot step.** The "Looks right" action records it
  (AECI-1216). A Free product's checklist is finishable without data flows.
- **Nothing beyond Managed is shown in the portal yet.**

| Report item or gap | Filed as |
| ------------------ | -------- |
| Item 2, G10 first-response time | AECI-1195 (Stage 2.5) |
| Item 6 vendor replies to reviews | Epic AECI-1173 |
| Item 7, G9 search-engine submission log | Epic AECI-1182 |
| Item 8, G8 change receipts and override reasons | Epic AECI-1190 |
| Item 9, G7 notification control and send records | Epic AECI-1197 |
| Items 24 and 3/5, G3 Free plan, checklists, "Looks right" | Epic AECI-1212 |
| Item 25, G2 usage tracking | Epic AECI-1207 |
| G0 permanent Cloudflare request log | Epic AECI-1196, ADR 0045 |

This is a point-in-time report for a commercial decision. It is not a spec. It does not govern any
code. The drafted plan model (Free, Managed, Insights, Enhanced, per product) is not approved.

Plans are per product now (AECI-1355, AECI-1356). Plan resolution reads `licenses`, not
`vendor_entitlements`. The session carries `licensedProductIds`, `requireProductCapability` gates one
product's writes, and the 11:00 expiry job audits `license.expiry_warned`. The findings below
describe the audited commit. Items 5, 18 and 21, the `product_plans` option in S2 and the
"vendor-wide gate" risk are the ones this changed. Current truth is `docs/VENDOR_SIGNUP_PROCESS.md`
§3 step 6 and `docs/STAGE_2_PAID_TIERS_SPEC.md` §7.5.

## 1. Answer first

The application can support the **seat-only and Managed edit features** today. It cannot yet
support **per-product plans, billing, Insights reporting, Enhanced content or leads**.

- **Edit history is good.** Every vendor edit, claim, contest and attestation writes an
  `audit_log` row with actor, time, and before/after state in the same batch as the change.
- **At the audit, plans were per vendor, with one paid tier.** `vendor_entitlements` was unique on
  `vendor_id`. The only paid tier is `verified`, and it holds all eight capabilities, including
  `analytics.view`. (Ten since AECI-1214, which also gave `unclaimed` the three Free capabilities.)
  The audit found no billing identity, no discount field and no automatic lapse. All three exist
  now: a Managed plan is a product holding a live subscription, `billing_accounts` holds the Stripe
  customer, discounts are Stripe coupons, and the 11:00 job lapses passed terms (AECI-1404).
- **Insights has no data path.** `integration_viewed` did not fire from 2026-07-02 until AECI-935 re-homed it on the pair page. No event
  carries a vendor id. The vendor self-visit flag shipped on 2026-10-12 (AECI-934), forward only: rows from before migration `0068` are NULL. The performance endpoint is not built.
- **Production analytics are thin.** About 90% of `product_viewed` events are the operator. Only
  about 12% of other browsers fall inside the consented slice. No vendor has ever been seen in
  PostHog.
- **The pilot can be measured only partly.** Three of the five review steps leave a trace. A
  vendor who looks and changes nothing leaves none. Return visits are not recorded.
- **The best traffic record is Cloudflare's, and it expires.** It sees AI-assistant fetches and
  ChatGPT referrals that `page_views` and PostHog miss. Nothing stores it past 90 days (31 before the
  2026-10-04 Enterprise move). Logpush (AECI-1196, ADR 0045) should start before the pilot.
- **Enhanced and leads are greenfield.** There is no media, testimonial, question or lead model.
- **No ranking leak was found.** No sort key or Algolia ranking setting reads plan state. There are
  four indirect couplings to rule on (section 5).

## 2. Feature table

Tiers: **F** = Free listing and seat, **M** = Managed, **I** = Insights, **E** = Enhanced,
**B** = billing and entitlements, **P** = pilot measurement, **R** = referral and compatibility.

| #   | Tier | Data needed                                                                    | Status                                              | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                          | Gap                                                                                                                                                                                                                                                                                 |
| --- | ---- | ------------------------------------------------------------------------------ | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | F    | Claim, link and contest with no plan. Who did it, when                         | Captured (merged, deployed)                         | Audit actions `integration.claimed`, `integration.link_set`, `integration.contest.submitted`, `integration.created`. Routes `vendor-integration-claims.ts`, `vendor-integration-links.ts`, `vendor-contests.ts`                                                                                                                                                                                                                    | Claim, edit, retire and restore on a **connector-powered** integration needed a plan from AECI-1089 until ruling 14 (2026-11-09, AECI-1663). They need only a seat now. The help pages say so. Marketing copy must match. Audit rows do not record the plan held at the time                                      |
| 2   | F    | Inbound correction with timestamp, requester, plan, first response             | Partial                                             | `vendor_requests` (`kind='correction'`, `created_at`, `resolved_at`, `status`, `linear_issue_id`). Linear webhook syncs status (`routes/webhooks.ts:68-75`)                                                                                                                                                                                                                                                                        | Public form, email only. No seat or plan on the row. No first-response time. A 14-day vs 48-hour target cannot be measured                                                                                                                                                         |
| 3   | M    | Per-field before/after, actor, time, product id. Product-scoped access         | History captured. Product scope missing             | `vendor.updated`, `product.updated`, `integration.updated` audit rows with `before_state`/`after_state` (`routes/vendor.ts:835-1060`, `vendor-integration-edits.ts:252-273`)                                                                                                                                                                                                                                                      | History is JSON in `audit_log`, not a field table. Seats and plans are vendor-wide. Any co-owner in `product_vendors` can edit a product                                                                                                                                             |
| 4   | M    | Attestation history and actor per integration and product                      | Captured                                            | `claims`, `attestations` (`asserted`, `attested_by_vendor_id`, `retracted_at`). Audit `attestation.created`, `attestation.retracted`, `claim.created`                                                                                                                                                                                                                                                                              | Person is only on the audit row. Product id is not in audit metadata and must be derived. Orientation swaps (AECI-920) make that ambiguous                                                                                                                                          |
| 5   | M    | Which actions are plan-gated and how                                           | Captured                                            | `requireCapability()` (`lib/authz.ts:485`) for profile, product, taxonomy, usefulness, attestation and version writes. `hasActiveEntitlement()` since AECI-1186 for a vendor write's IndexNow and Google worklist buffering (it gated connector-powered owner writes until AECI-1663). `canViewVersionDiff()` for public version-diff depth                                                                                                                                                                                           | Every gate reads one vendor-wide tier. `analytics.view` and `profile.rich_fields` have no consumer                                                                                                                                                                                  |
| 6   | F    | Vendor reply to a review, with author and moderation state                     | Built 2026-10-02 on the AECI-1173 epic branch. `STAGE_2_VENDOR_PORTAL_SPEC.md` §11c. Tier was M until 2026-11-03: AECI-1590 opened replies to every claimed tier| `reviews` table has moderation fields (`schema.ts:1146-1210`). No reply column, table, route or spec                                                                                                                                                                                                                                                                                                                              | New table, capability, moderation queue and public render                                                                                                                                                                                                                           |
| 7   | M    | URLs changed by an edit, and a submission log                                  | Built 2026-10-05 (AECI-1182)                        | `afterVendorWrite()` derives URLs per edit (`routes/vendor-recrawl.ts`) into `indexnow_queue`, Managed vendors only (AECI-1186). The drain logs every URL it sends in `recrawl_submissions` (outcome, status, `batch_id`). `recrawl_queue_causes` and `recrawl_submission_causes` name the edit (audit id, vendor, product). Read by `GET /api/vendor/recrawl-submissions` and `GET /api/admin/reindex/submissions` | ~~Drain deletes sent rows. No per-URL log.~~ Fixed by AECI-1182. The portal Changes page shows it per edit (AECI-1160, 2026-10-05). A submission queued before AECI-1184 shipped has no cause row. AECI-1160 ruled IndexNow is a Managed benefit                                                                                                                              |
| 8   | M    | Per-vendor receipt of edits and admin overrides, with reason                   | Partial                                             | Reason required on admin retire/restore and protest decisions. Optional on entitlement changes, claim decisions. As built 2026-10-02 (AECI-1191): now required on admin logo overwrite, seat revoke and a contest accept that changes a vendor-held value                                                                                                                                                                                                                                                                                                  | ~~No reason on admin logo overwrite or seat revoke.~~ Fixed by AECI-1191. Admin rows do not carry `vendorId` consistently. ~~Retire reason stays internal.~~ AECI-1159 (scope 1159a, built 2026-10-04 on the branch, not merged) shows the reason to the owner and tells the vendor about the four overrides. No receipt view                                                                                                                         |
| 9   | M    | Alerts sent, delivery, portal read, action that followed                       | Partial. Built and wired in all envs                | Daily sweep `0 10 * * *` in staging, demo and production crons. `notification.sent` audit rows (`lib/attestation-notify.ts:162-189`). Portal feed `GET /api/vendor/notifications`                                                                                                                                                                                                                                                 | Resend message id not stored. No bounce or delivery webhook. No read state in the portal. No link from a notification to a later action. "Led to action" is only a time-window join                                                                                                 |
| 10  | M    | Request arrival and first AECi response                                        | Partial                                             | `created_at` on requests and contests. `in_review` transition when Linear moves to Started                                                                                                                                                                                                                                                                                                                                        | "Started" is not a reply. Replies go by email outside the app. No `first_response_at`                                                                                                                                                                                               |
| 11a | I    | Product views with product id and vendor id                                    | Partial                                             | PostHog `product_viewed {product_id, source}`: 306 in 90 days, 90% operator (observed). D1 `page_views.product_id` on SSR arrivals only                                                                                                                                                                                                                                                                                           | No vendor id. SPA hops leave D1 `product_id` NULL. Pre-2026-09-24 operator traffic is not tagged `is_internal`                                                                                                                                                                      |
| 11b | I    | Pair views, one per pair, both orientations merged                             | Partial (AECI-935)                                  | AECI-935 emits `integration_viewed` from the pair page with canonical `product_a_id`/`product_b_id`, so both orientations merge. Consented slice only. Before it, `integrationViewed()` had no caller since `ebb12474` (AECI-294)                                                                                                                                                                                                                      | No pair key on any `page_views` row. `integration_viewed` carries the pair ids, but only in the consented slice. The `page_views` pair key (AECI-929) is not built. The new AECI-1147 detail page is portal-only and emits nothing                                                                                                                          |
| 11c | I    | Outbound clicks with link purpose and connector                                | Built 2026-10-09 (AECI-933)                         | `external_link_clicked {destination, source}`: 36 in 90 days (observed), before AECI-933. `source` is `product_detail`, `pair_detail`, `vendor_detail`, `vendor_detail_social`. AECI-933 adds `owner_vendor_id`, `link_origin`, `source_entity_type`, `source_entity_id` (canonical `a:b` pair key) and `link_purpose` (`VENDOR_PERFORMANCE_SPEC.md` §3.2)                                                                       | No connector id on the event. A curated link owned by a connector carries that connector's vendor as `owner_vendor_id`. Clicks before the ship date stay unattributed                                                                                                               |
| 11d | I    | Exclude bots, internal and vendor self-visits. Consent coverage                | Partial                                             | D1 `page_views.is_bot`, `client_verdict`, `is_operator`, `is_owner_visit` (from 2026-10-12). PostHog `is_internal` since 2026-09-24. Consent: about 12% of non-operator browser starts are in a consented session (observed, 48 of 386)                                                                                                                                                                                                                                | Vendor self-visits are flagged forward only since 2026-10-12 (`page_views.is_owner_visit`, AECI-934, shipped). Older rows are NULL and cannot be backfilled. Signed-out self-visits stay unknowable. Every custom event is consent-only, so PostHog sees about 1 in 8 visitors. **Defect, fixed forward by AECI-1626:** `bot-classification.ts` had no `Claude-User` rule, so its variants without "bot" in the user agent were stored as human. Rows before that deploy keep the old value. `cf_asn` has been null since 2026-09-07 (AECI-868), so nothing else catches them. Cloudflare's verified-bot flag is not stored. 403s and 404s never reach `page_views`                                                                                                                                  |
| 11e | I    | Vendor sees only own products, only on Insights or Enhanced                    | Missing                                             | `analytics.view` declared with no consumer. Gate reads one tier per vendor (`lib/authz.ts:276-311`)                                                                                                                                                                                                                                                                                                                               | No endpoint. No per-product gate. `VENDOR_PERFORMANCE_SPEC.md` puts Performance in Verified, not Insights                                                                                                                                                                          |
| 11f | I    | Spec vs build                                                                  | Specified, not built                                | `VENDOR_PERFORMANCE_SPEC.md` Epics A to C (AECI-930 family). The Views placeholder tile was removed on 2026-10-13; AECI-941 rebuilds it                                                                                                                                                                                                                                                                         | Whole reporting stack                                                                                                                                                                                                                                                               |
| 12  | I    | GSC and Bing impressions, clicks, index status per page                        | Missing (manual only)                               | GSC and Bing properties exist and are read by hand. `gsc_recrawl_queue` is a manual worklist. URLs map to entities by slug rule (`lib/public-urls.ts`, `slug_redirects`)                                                                                                                                                                                                                                                           | No API credential or stored data. AECI-949, 936, 937 specified. GSC keeps about 16 months, Bing about 6                                                                                                                                                                              |
| 13  | I    | Referrer, including AI services                                                | Partial                                             | D1 `page_views.referrer` (host) and `referrer_source`. PostHog `app_started` carried `$referring_domain` for every visitor until AECI-2568 retired it on 2026-12-17. Since then PostHog has a referrer for consented visitors only, so D1 is the only every-visitor source. About 5 AI referrals in 90 days (observed). Cloudflare, September only (edge-observed): 51 visits with `utm_source=chatgpt.com`, of which only 2 sent a ChatGPT referrer. About 790 verified assistant fetches: ChatGPT-User 713, Claude-User 35, Claude desktop apps 23, DuckAssistBot 20. A further 930 spoofed assistant requests, all 403 or 404                                                                                                                                                                                                                                                               | AI hosts are labelled at read time since AECI-2544. `utm_source` is dropped from D1, and ChatGPT arrives mostly via `utm_source=chatgpt.com`. So both our stores undercount ChatGPT referrals about tenfold. Assistant fetches are not split from crawlers. `bot_name` merges ChatGPT-User with OAI-SearchBot under `OpenAI` (AECI-762). Only Cloudflare holds the verified per-request record, for 90 days                                                                                                                       |
| 14  | I    | Vendor-scoped API or MCP credentials, product-limited, audited                 | Missing                                             | Every vendor route uses the Supabase session. `aeci-review` MCP runs on one operator bearer (`AECI_MCP_TOKEN`) with production write tools                                                                                                                                                                                                                                                                                          | No vendor credential exists. The MCP token must never go to a vendor. A vendor API needs a new token model routed through the same audit path                                                                                                                                      |
| 15  | E    | Screenshots and video with permission, review state, relevance                 | Missing                                             | R2 is used only for logos (`routes/logos.ts`, `STAGE_2_5_SPEC.md` §11)                                                                                                                                                                                                                                                                                                                                                             | New media table, R2 lifecycle and moderation queue                                                                                                                                                                                                                                  |
| 16  | E    | Testimonials with consent, editorial state, "vendor-supplied" label            | Missing                                             | `reviews` is buyer-authored only                                                                                                                                                                                                                                                                                                                                                                                                  | New table. It must not write to `reviews`, or it would feed `review_count`, a ranking signal                                                                                                                                                                                        |
| 17  | E    | Structured use cases and implementation context                                | Partial                                             | `products.usefulness` JSON of bullet groups by audience and phase, fenced by `usefulness_source` (`STAGE_2_5_SPEC.md` §12)                                                                                                                                                                                                                                                                                                         | No scenario, prerequisites, effort or example fields                                                                                                                                                                                                                                |
| 18 | B | Per-product plan, start, term end, renewal, frequency, status incl. read-only | Built. Per-product subscriptions (E1, E5) | `licenses` and `billing_accounts` (`DATABASE_SCHEMA.md` §8.6b, §8.6c): per subscription `source`, `starts_at`, `ends_at`, `ended_at`, `end_reason`, `reference`, `assigned_product_id`, `release_at_renewal`, `cancel_at_term_end`. At the audit the plan lived in `vendor_entitlements` (unique `vendor_id`, `tier`, `status`, `period_start`/`period_end`, free-text `amount`, `terms`, `payer`, `invoice_ref`). Migration 0082 dropped that table | The audit found no `product_id`, renewal date, frequency or auto-renew, and a lapsed term kept paid access. Subscriptions fix this: a plan is per product, and the 11:00 job lapses a passed non-Stripe term (AECI-1404). A renewal moves `ends_at`. The interval lives on the Stripe subscription |
| 19  | B    | Paid-product count, plan per product, stable quote order                       | Missing                                             | Products per vendor countable via `product_vendors`                                                                                                                                                                                                                                                                                                                                                                               | No per-product plan, so no paid count. No defined quote order                                                                                                                                                                                                                       |
| 20 | B | Discount, reason, expiry | Replaced by Stripe coupons (decision 8) | Free text only in `amount`, `terms`, `notes`. From 2026-10-08 to 2026-10-17 an admin could show one vendor a different Managed price or a promotion message (`vendor_plan_pricing`, `STAGE_2_PAID_TIERS_SPEC.md` §13.13). That override is retired and its table was dropped by migration 0081 (AECI-1357, 2026-10-17). It was display only: it recorded no discount and nothing computes one | The founding 20% cannot be computed, reported or expired |
| 21 | B | Pilot: comp Managed 10-14, warning 11-14, read-only 12-14, seat kept, logged | Built as per-vendor subscriptions | Pilot vendors get complimentary subscriptions with an end date and no card, granted per vendor (`VENDOR_SIGNUP_PROCESS.md` §1, §3 step 5). The 11:00 UTC job sends the 30-day notice (`license.expiry_warned`) and lapses the subscription on its own end date (AECI-1356, AECI-1404). A lapse keeps seats | None open. The audit-time plan (comp Managed 10-14, warning 11-14, read-only 12-14) had a shared end date. AECI-1325 removed it on 2026-10-14, and there is no shared date. An admin grant requires `ends_at`. Hand-back is the loss of the edit right only, and content stays frozen (decision 14) |
| 22 | B | Stripe customer id, invoice status, paid-outside-Stripe, billing identity | Built (E9, ADR 0047) | `billing_accounts.stripe_customer_id` and `billing_email`. `licenses.stripe_subscription_id`, `source` and `reference`. Stripe Checkout, the webhook and the daily reconcile own paid subscriptions (by card) (`VENDOR_SIGNUP_PROCESS.md` §5, E9). Production checkout is off until switch-on. At the audit only free text `payer` and `invoice_ref` existed | No invoice mirror table, address or tax id column. The company's legal name lives on `vendors.legal_name` (AECI-1625, 2026-11-06), a company fact outside the erasure register. Stripe holds the tax id, and the invoice source is a subscription field. New PII must join the erasure register (`docs/AUTH_AND_RLS.md` §8) |
| 23  | B    | Pure connector vendor vs connector vendor that manages owned integrations      | Partial, derivable                                  | `products.product_role`, `integrations.built_by_vendor_id` and `claimed_at`, `connector_catalogs.managed_by`. `STAGE_2_SPEC.md` §8.10(1)                                                                                                                                                                                                                                                                                          | The test turns on intent ("wants to manage"). No column records it. The provision-seat route computes `is_pure_connector_vendor` into audit metadata only                                                                                                                             |
| 24  | P    | Five review steps per pilot vendor                                             | Partial (3 of 5)                                    | Steps 4 and 5 captured (`integration.claimed`, owner contests, `attestations`, `claim.created`). Steps 1 and 2 captured only when the vendor edits (`vendor.updated`, `product.updated`, `last_reviewed_at`)                                                                                                                                                                                                                        | Edit schemas reject an empty save. There is no "confirm, nothing to change" action. Step 3 "integrations checked" leaves no trace                                                                                                                                                   |
| 25  | P    | Vendor sessions, unprompted returns, second team member                        | Partial                                             | Second member captured (`vendor_seat_invites`, `vendor_seat.*` audit). PostHog `identify` and `groupVendor` exist in code for consented users. Zero `/vendor` visits and zero `$groupidentify` observed in 90 days                                                                                                                                                                                                                  | No D1 login or visit log. Supabase `last_sign_in_at` is one overwritten value. Consent hides most users from PostHog. Nothing ties a return to a notification                                                                                                                        |
| 26  | R    | Pair-level views, clicks, questions per period, vs previous period             | Missing                                             | Only `page_views.concrete_path` and consented `$pageview` paths name the pair. Cloudflare saw 142 assistant fetches of pair pages in September (edge-observed)                                                                                                                                                                                                                                                                                                                                                     | Rebuildable from paths within the 400-day `page_views` retention. Assistant interest per pair exists only in Cloudflare logs, which expire. Clicks have no pair key. Questions have no table                                                                                                                                                                  |
| 27  | R    | Demand for pairs with no page                                                  | Missing                                             | `search_performed` has query, counts and `results_bucket` in code (since 2026-08-28). Only 5 events ever observed, none since 2026-09-01, none carrying the new fields. Autocomplete tracked since AECI-717 as `autocomplete_searched`, without query text. Empty pair URLs render 200 + `noindex` and still write a route-only `page_views` row                                                                                                                                      | No "request this pair" capture. AECI-343 (per-pair missing-integration CTA) is backlog. The new search payload has not been seen in production yet                                                                                                                                   |
| 28  | R    | Structured two-product question, triage, routing, separate vendor-contact consent | Missing (not specified)                          | `vendor_requests` is claim/correction on a product or vendor only. `/contact` is a `mailto:` link. Contests' `routed_to` / `owner_vendor_id` is a pattern to copy                                                                                                                                                                                                                                                                  | New `compatibility_questions` table with consent columns. Sketch in section 7                                                                                                                                                                                                       |
| 29  | R    | Lead to vendor link, qualification, invoicing in arrears                       | Missing (not specified)                             | Nothing                                                                                                                                                                                                                                                                                                                                                                                                                           | New `leads` table plus the billing tables from section 4                                                                                                                                                                                                                            |

> **Item 9, updated 2026-10-01 (epic AECI-1197, ADR 0038).** The audit row above describes `main`
> at `2380b367`. Epic AECI-1197 changes three of its facts. Each email send now writes a
> `notification_sends` row with the Resend message id (AECI-1202). The `?n=` link and portal open
> or click recording are AECI-1209, not built. Since AECI-1222 (2026-10-02) a Resend delivery webhook records delivered, delayed, bounced and complained events per send in `notification_delivery_events`. Opens and clicks are deliberately not recorded. The vendor nudge is one daily digest per
> seat, and a `notification.sent` row is written whether or not a seat was emailed, with
> `metadata.emailedSeats` (AECI-1204). Staging and demo no longer email vendors at all. Demo
> sends only to `thewbsproject.com` and `aecintegrations.com` (AECI-1198), and staging delivers
> every email to `support@aecintegrations.com` instead (2026-10-09). The
> `attestation-notify.ts` line range in the row is out of date.

## 3. Gaps to close before the pilot starts on 2026-10-14

These gaps were cheap, and every day without them was history we could not rebuild. The 2026-10-14
date has passed. The table says where each gap went: built, filed under the issue shown, or an operator
step (G12). Ordered by how much each lost per day. G0 comes first because it covers every visitor, not only the consented slice.

| #   | Gap                                                                                                                  | Why now                                                                                          | Size         | Issue                          |
| --- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------ | ------------------------------ |
| G0  | **Done 2026-10-22 (AECI-1447).** Start Logpush of zone `http_requests` and `firewall_events` to R2 bucket `aeci-edge-log-prod-us` on The WBS Project account (account decided 2026-10-13, AECI-1300; store decided 2026-10-22, ADR 0045). AECI-1447 started the jobs on 2026-10-22. AECI-1448 closed the gap to that day on 2026-10-24 with a final GraphQL pull, and copied every pull into `graphql-backfill/` in the same bucket. No re-pull is due | Cloudflare's per-request record is the only consent-independent source for assistant fetches and AI referrals. Each lapsed day is gone | Small to start, medium for the store | AECI-1196 (epic), AECI-1447, AECI-1448 |
| G1  | Flag a vendor's own visits on `page_views` (`is_owner_visit`)                                                        | Shipped 2026-10-12, forward only: pilot vendors' views before migration `0068` stay counted and cannot be backfilled | Small to medium | AECI-934 (shipped)              |
| G2  | Once-a-day vendor portal visit row in D1 (user, vendor, day, utm)                                                    | Only way to count return visits for vendors who decline analytics                                | Small        | New                            |
| G3  | "Confirm, nothing to change" action on vendor, product and integration, with an audit row and `last_reviewed_at`    | Pilot steps 1 to 3 are invisible when the data was already right                                 | Small        | New                            |
| G4  | Restore a pair view event with a canonical pair key and both product ids                                             | Dead for three months. It is the denominator for pair clicks                                     | Small        | AECI-935 (exists)              |
| G5  | Add link purpose, owner vendor, pair key and connector id to `external_link_clicked`                                | Every click before this ships stays unattributed                                                 | Small        | AECI-933 (built 2026-10-09)    |
| G6  | Store `utm_source` on `page_views` arrivals. Split `ChatGPT-User` and `Perplexity-User` from crawlers. Label AI referrer hosts | `utm_source` and the raw user agent are dropped today and cannot be recovered. `Claude-User` got its own label in AECI-1626. The crawler split is built (AECI-762, 2026-12-10): `ChatGPT-User` and `Perplexity-User` have their own labels and `page_views.bot_purpose` from that deploy forward. AI referrer hosts are labelled at read time (AECI-2544, 2026-12-23). `utm_source` is still open | Small        | AECI-762 (exists) plus new     |
| G7  | Store the Resend message id on each notification. Put a notification id in email links. Record portal open or click | Needed to measure "notification led to an action" in the pilot                                   | Small        | New                            |
| G8  | Put the vendor's plan tier and status, and the product id, on every vendor audit row                                 | Makes "actions on Managed vs after lapse" and per-product receipts queryable without joins       | Small        | New                            |
| G9  | Keep a per-URL IndexNow submission log linked to the causing audit row                                               | The drain deletes URLs. Managed's SEO benefit cannot be evidenced later                          | Small        | Related AECI-944, AECI-1160    |
| G10 | Add `first_response_at` to `vendor_requests` and AECi-routed contests                                                | The free vs Managed support target cannot be measured without it                                 | Small        | New                            |
| G11 | Record each 2026-11-14 warning send as a dated audit row per vendor, and make `period_end` required on pilot grants  | AECI-1157 asks for delivery evidence. A null end never warns                                     | Small        | AECI-1157 (exists)             |
| G12 | Promote production to at least `2380b367`                                                                            | Pilot vendors would otherwise see the pre-AECI-1147 integration panel                            | Operator     | n/a                            |

> **G2 and G3, updated 2026-10-02.** **G2 is superseded by AECI-1208.** The shipped design is
> wider than the gap: `user_activity_daily` keeps one row per signed-in user per UTC day for
> every role, not vendors only, with first and last seen, the surfaces used, and the arrival
> `utm_source`, `utm_campaign` and `n` (`DATABASE_SCHEMA.md` §9.11). Admin rows let reports
> filter operator traffic out. **G3 is closed by AECI-1216**, which shipped "Looks right" on the
> vendor profile, each product, and each product's integrations, stamping `last_reviewed_at`
> with an audit row.
>
> **The per-vendor daily snapshot now exists (AECI-1210).** `vendor_activity_daily` keeps one
> row per activated vendor per UTC day: seats, live invites, active users over 1, 7 and 30 days,
> the plan, open contests owned and filed, live attestations, and products total and confirmed
> (`DATABASE_SCHEMA.md` §9.12). These stock numbers overwrite themselves, so a trend starts on
> the first 00:30 UTC run after deploy and cannot be backfilled.

> **G7, updated 2026-10-02.** The Resend message id is stored by AECI-1202
> (`notification_sends.provider_message_id`). The notification id in email links is AECI-1209:
> every site link in a transactional email carries `utm_source=email`,
> `utm_campaign=<template id>` and `n=<notification_sends.id>`, and a signed-in landing records
> them on `user_activity_daily` (`docs/email.md` §Link tagging). Still open: the cron digests and
> the Supabase sign-in email are not tagged, by decision, and a signed-out click that never signs
> in records nothing. Portal opens are counted by `user_activity_daily` surfaces. A per-link
> click record does not exist.

Also worth doing before the pilot, but not history-critical:

- Tag the operator's pre-2026-09-24 PostHog identity as internal, or exclude it at query time.
  Otherwise any historic baseline is 90% operator.
- Confirm `search_performed` fires with the full payload on the current build. The 5 observed rows
  report `results_count` of 175 or 247 regardless of query.

## 4. Schema changes for per-product entitlements and mixed plans

Subscriptions replaced the proposed `product_plans` table (S2, AECI-1350, `DATABASE_SCHEMA.md` §8.6c). S6 exists as
`billing_accounts`. S7 `invoices` is not built, because the invoice source is a subscription field. S5
`plan_discounts` is replaced by Stripe coupons (decision 8). The discounts themselves are
`docs/PRICING_RULES.md` §3, and there is no volume discount. S1 is not built: the tier ladder is still
`unclaimed` and `verified`. The table below is the audit-time proposal.

**Hazard first.** A drizzle-kit table recreate on D1 fires `ON DELETE CASCADE` two levels deep
(`docs/migrations.md` §0). `vendor_entitlements` cascades from `vendors` today, so a
future `vendors` recreate would delete every plan row. New billing tables must not cascade from
`vendors` or `products`. Promote retraction hard-deletes products, and billing history must survive
that. Keep enums in code, as `tier` already is.

| #   | Change                                                                                                                                                                                                                                                                                                                             | Size   |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| S1  | Tier ladder in `packages/shared/src/entitlements.ts`: `unclaimed`, `managed`, `insights`, `enhanced`. Capability subsets per tier. Move `analytics.view` out of Managed. Map existing `verified` rows to `managed`                                                                                                                 | Small  |
| S2  | New `product_plans` table: `vendor_id`, `product_id`, `tier`, `status`, `period_start`, `period_end`, `renews_at`, `billing_frequency`, `auto_renew`, `commitment_months`, `ended_at`, `expiry_notice_sent_at`. Partial unique index for one live plan per product. Session carries a product-to-tier map. `requireCapability` becomes product-scoped, after `requireOwnedProduct` | Large  |
| S3  | Label mirror: `vendors.verified` becomes "any active product plan", written in the same batch                                                                                                                                                                                                                                      | Medium |
| S4  | Lifecycle: either a `read_only` status, or an auto-lapse cron writing `expired` at `period_end` with its own audit action. The second reverses the "warn, never lapse" rule in `STAGE_2_PAID_TIERS_SPEC.md` §7.3. *Done on subscriptions 2026-10-19 (AECI-1404): the 11:00 job ends passed terms as `lapsed`, §7.6.* | Medium |
| S5  | `plan_discounts`: kind (volume, founding, manual), percent, reason, start, end, approver. Volume position computed at quote time                                                                                                                                                                                                    | Small  |
| S6  | `billing_accounts`, one per vendor (the legal name is on `vendors.legal_name`, AECI-1625): country, address, tax id, billing contact, `stripe_customer_id`, payment method (Stripe or wire). PII, so add it to the erasure register                                                                                                                                             | Medium |
| S7  | `invoices` mirror: Stripe invoice id or Mercury reference, status, amount, period, `paid_at`, `paid_outside_stripe`. Fed by a Stripe webhook                                                                                                                                                                                     | Medium |
| S8  | Connector billing class: a derived query over `product_role`, ownership and plan rows. Optionally a stored exemption reason on `billing_accounts`                                                                                                                                                                                    | Small  |
| S9  | Audit `product_plan.*` rows on every plan write and scheduled transition                                                                                                                                                                                                                                                            | Small  |

Order: S1, then S2 with S3, then S4. S5 to S9 are independent. S2 touches about 25 readers of
`vendor_entitlements`. The main ones are `lib/authz.ts`, `lib/integration-entitlement.ts`,
`lib/integration-contests.ts`, `lib/vendor-entitlement.ts`, `lib/entitlement-expiry.ts`,
`lib/data-quality.ts`, `routes/admin-entitlements.ts`, `routes/admin-claims.ts`,
`routes/vendor-updates.ts` and the portal plan panel. *(`routes/admin-entitlements.ts` was retired 2026-10-17 by AECI-1375. `lib/vendor-entitlement.ts` was deleted 2026-10-17 by AECI-1358.)*

Also: every approved claim opens a `verified` entitlement today (`routes/admin-claims.ts:178,526`,
confirmed in AECI-1103). Under a free-seat model that hands out paid capability. Claim approval needs
a "seat, no plan" option.

## 5. Plan-state leaks and cross-vendor exposure

**Ranking and placement.** No sort key, Algolia ranking setting or record builder reads plan state.
Algolia `customRanking` is `listing_tier, review_count` for products (`packages/shared/src/algolia.ts:408`).
The `entitlement` and `term` sorts are admin-only. The firewall test in `entitlements.spec.ts` holds.

Four indirect couplings need a ruling:

1. **Paid vendors can raise their own ranking input.** `listing_tier` ranks on description,
   website, logo and categories. Only plan holders can edit those themselves today. A free vendor
   must file a correction and wait. **Resolved 2026-10-01 by AECI-1212, built in AECI-1214:** these
   four fields become editable on every plan. Spec: `STAGE_2_PAID_TIERS_SPEC.md` §13.4.
2. **Only paid vendors can create vendor agreement.** Attestation needs `attestation.author`. The
   public pair page shows whether both vendors agree. So the "both vendors agree" trust state is
   reachable only by paying vendors. **Ruled 2026-10-01 in AECI-1212:** this stays a Managed
   feature. Spec: `STAGE_2_PAID_TIERS_SPEC.md` §13.1. **Resolved 2026-11-24 by AECI-2038 (ruling 5
   on epic AECI-2035):** Free holds `attestation.author`, so any claimed vendor can confirm.
3. **Public version-diff depth depends on payment.** It opens when either endpoint vendor holds a
   plan (`lib/pair-version-diff.ts:76-114`). It is disclosed on `/methodology`. Per-product plans
   must re-key it to the endpoint product.
4. **The paid flag is named `verified`.** `vendors.verified` mirrors an active plan. The public label
   now reads "Active on AEC Integrations", but the column, the API field, the tier id and the public
   `GET /api/vendors?verified=` filter still say `verified`. Anyone can list paying vendors with it.
   _Amended 2026-10-09 (AECI-1264): the public label is removed, so no page shows it. The column,
   the API field, the tier id and the `?verified=` filter are unchanged, so this finding stands._
   _Closed 2026-10-12 (AECI-1266): the public API field and the `?verified=` filter are gone.
   `verified` is dropped from `VendorLink`, the public vendor shapes and the Algolia vendor record.
   The claim CTA no longer changes wording by plan. No public field or filter lists paying vendors
   now. Finding 3's version-diff depth is the one deliberate public effect left, and it is disclosed. The column and the tier id keep the name, but both are internal._

A minor one: `sort=updated` on public lists orders by `updated_at`, and paid saves bump it.

Cloudflare data does not change this picture. It records requests, not plans, and nothing in it
feeds ranking.

**Cross-vendor data.** No leak was found. Every `/api/vendor/*` handler scopes by the session's
`vendor_id`. The notification feed filters by the caller's id. Per-product plans open three risks:

- **Co-owned products.** `requireOwnedProduct` accepts any `product_vendors` link. A plan keyed on
  `product_id` alone would let a co-owner ride on another vendor's plan. Resolved by AECI-1355: a
  subscription sits on one vendor's billing account, and the product is Managed only for that vendor
  (§8 question 4).
- **Insights scope.** With a vendor-wide gate, Insights on one product would expose every product's
  stats. The gate must filter server-side to products on Insights or Enhanced.
- **Assistant fetches on shared pages.** A vendor-facing line such as "ChatGPT fetched your product
  page 12 times" is safe for a product page. On a pair page the same fetch belongs to both vendors.
  Apply the same scoping rule as pair views.
- **Competitor clicks.** The spec's `outbound_clicks_elsewhere` field would show vendor A how many
  clicks went to vendor B from their shared pair page. That is competitor data.

## 6. Proposed issues

Issues marked "filed" were created on 2026-10-01. The rest are still proposals.

| #   | Title                                                                        | Repo | Tier   | Size     |
| --- | ---------------------------------------------------------------------------- | ---- | ------ | -------- |
| 1   | Vendor portal daily visit log in D1 (G2)                                     (filed AECI-1208) | app  | P      | Small    |
| 2   | "Confirm, nothing to change" on vendor, product, integration (G3)            (filed AECI-1216) | app  | P      | Small    |
| 3   | Store `utm_source` and label AI referrer hosts on `page_views` (G6)          | app  | I      | Small    |
| 4   | Notification delivery and click attribution: Resend id, `?n=` link, open (G7) (filed AECI-1202, AECI-1209) | app  | M      | Small    |
| 5   | Plan tier, status and product id on vendor audit rows (G8)                   (filed AECI-1192, AECI-1193) | app  | M      | Small    |
| 6   | Per-URL recrawl submission log (G9)                                          (filed AECI-1183, AECI-1184) | app  | M      | Small    |
| 7   | `first_response_at` on requests and AECi-routed contests (G10)               (filed AECI-1195) | app  | F/M    | Small    |
| 8   | Pilot grant requires `period_end`, and the warning send is audited per vendor (G11) | app | B | Small |
| 9   | Reasons required on admin logo overwrite, seat revoke and contest accept     (filed AECI-1191, built 2026-10-02) | app  | M      | Small    |
| 10  | Claim approval can grant a seat with no plan                                 (filed AECI-1215) | app  | B      | Small    |
| 11  | Tier ladder: Managed, Insights, Enhanced capability subsets (S1)             | app  | B      | Small    |
| 12  | `product_plans` table and per-product capability gate (S2, S3)               | app  | B      | Large    |
| 13  | Plan lifecycle: read-only state or auto-lapse, with audit (S4), done as the lapse (AECI-1404) | app  | B      | Medium   |
| 14  | `billing_accounts`, `invoices`, `plan_discounts` (S5 to S7). `billing_accounts` is built. `invoices` is not, and the invoice source is a subscription field. `plan_discounts` is replaced by Stripe coupons (decision 8) | app  | B      | Medium   |
| 15  | Enhanced: media table, testimonials table, structured use cases              | app  | E      | Large    |
| 16  | Vendor replies to reviews                                                    (filed AECI-1173) | app  | F      | Medium   |
| 17  | Compatibility questions and leads (section 7)                                | app  | R      | Large    |
| 18  | Rename the `verified` plan flag and tier id                                  | app  | B      | Medium   |
| 19  | Spec update: move Performance from Verified to Insights in `VENDOR_PERFORMANCE_SPEC.md` | app | I | Small |
| 20  | ADR and build: Logpush to R2 (G0). *Ruled 2026-10-21, ADR 0045:* plain gzip NDJSON in R2, no Iceberg table, no daily D1 rollup. The rollup, join and consent design (`docs/design/edge-log-and-page-views.md`) are deferred to a later epic | app | I | Medium |
| 21  | Vendor-facing assistant-fetch line on Performance, fed by a reader of the edge log (`VENDOR_PERFORMANCE_SPEC.md` §2.3 item 3). The rollup it needs is deferred (ADR 0045) | app | I | Medium |

Existing issues that already cover gaps: AECI-1196 (G0, ADR 0045), AECI-934 (G1), AECI-935 (G4), AECI-933 (G5), AECI-762
(G6), AECI-944 and AECI-1160 (G9), AECI-1157 (G11), AECI-343 (item 27), AECI-717 (autocomplete, built),
AECI-949 and AECI-936/937 (item 12), AECI-1159 (override reason to vendor; scope 1159a built 2026-10-04 on its branch, not merged), AECI-868 (blocks any
per-request bot score). None of the others is started. The §2.3 item 3 pointer in
`VENDOR_PERFORMANCE_SPEC.md` exists only on the unmerged Cloudflare branch.

## 7. Compatibility questions and leads: minimal model

This is the April 2027 target. It shares nothing with `vendor_requests`, because a buyer question
carries personal data and a consent obligation.

- `compatibility_questions`: `product_a_id`, `product_b_id` (canonical order), `source`,
  `question_body`, `use_case`, asker name, email, company and role,
  `consent_vendor_contact` with timestamp and consent text version, `status`
  (received, awaiting_response, answered, closed), `routed_to_vendor_id`, `routed_to_kind`
  (endpoint A, endpoint B, connector owner, AECi), `first_response_at`, `answered_at`, `closed_at`.
- `leads`: one row per vendor a question is shared with, only when consent is true.
  `qualification_status`, `qualified_at`, `qualified_by`, vendor-reported outcome, fee amount,
  billing period, invoice reference.
- Audit actions `compatibility_question.*` and `lead.*`. A portal read scoped by the session vendor.
  A retention rule and erasure coverage. A privacy policy change.

## 8. Open questions that block a decision

1. **Answered 2026-10-01: yes.** "Looks right" records it (AECI-1216).
2. **Answered: yes, a plan lapses on its own.** A pilot is a complimentary subscription with an end
   date, set per vendor, with no shared 2026-12-14 end. The 11:00 job ends it on that date
   (AECI-1404, `STAGE_2_PAID_TIERS_SPEC.md` §7.6). The 2026-10-14 answer, warn and never lapse
   (AECI-1325), was reversed on 2026-10-19.
3. **Answered 2026-10-01.** Attestation stays a Managed feature. The four `listing_tier` fields
   become editable on every plan.
4. **Answered 2026-10-14 (AECI-1355): a co-owned product is Managed only for the vendor whose
   billing account holds its subscription.** Only owner seats buy (decisions 5 and 10). Company-profile
   editing is free on every plan.
5. **May a vendor see clicks that went to another vendor from a shared pair page?**
6. **May we log vendor portal visits in D1 without analytics consent?** It is a first-party
   service log. The privacy policy may need a sentence.
7. **Answered 2026-10-13: The WBS Project** (AECI-1300). The zone and its Logpush job live there
   since AECI-1161, and the AEC Integrations account is deleted 30 days after the cutover. ADR 0045
   records it (2026-10-22). The store uses neither Pipelines nor the R2 Data Catalog.

## Summary

- At the audit, seat-only and Managed edit features were ready. Per-product plans and billing are
  now built. Insights, Enhanced and leads are not.
- The audit listed thirteen cheap gaps (G0 to G12) to start before 2026-10-14. §3 shows where each
  went.
- Cloudflare Logpush came first (AECI-1196, ADR 0045). AECI-1447 started the jobs on 2026-10-22. It is the
  only consent-independent record of AI-assistant traffic, and Cloudflare's own copy expires after 90 days.
- Per-product plans were built as subscriptions on a billing account, not as a `product_plans` table.
  Billing is built (E9), with production checkout off until switch-on.
- No ranking leak exists. Of four indirect couplings, one is resolved and one is ruled deliberate.
- At the audit, production was 12 commits behind `main`. That gap has since closed.
- Five of seven open questions are answered (1, 2, 3, 4 and 7). Questions 5 and 6 stay open.
  Question 2, automatic plan lapse, is built (AECI-1404).
- Seven epics and one issue were filed on 2026-10-01 (see the table near the top).
