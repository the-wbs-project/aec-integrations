import { z } from 'zod';

import {
  LinkRefSchema,
  PageQuerySchema,
  paginatedResponseSchema,
  SortOrderSchema,
  type SortOrder,
} from './common';
import { FoundViaSchema, StoredFoundViaSchema } from './found-via';

/**
 * Admin panel read contracts (AECI-574 / Phase 8.3 P1.1, extended by AECI-577 /
 * P1.3, AECI-579 / P1.5, AECI-580 / P1.6, AECI-586 / P5.1, and AECI-859 / P5.2)
 * — the endpoints the rest of the operator console renders from. Source of
 * truth: `docs/ADMIN_PANEL_SPEC.md` §6, `docs/API_CONTRACTS.md` §6.10.
 *
 *   GET /api/admin/overview           — the §5.1 bundle in one round trip
 *   GET /api/admin/metrics/timeseries — a single metric, day-bucketed
 *   GET /api/admin/traffic/breakdown  — grouped counts over a window
 *   GET /api/admin/page-views         — the §5.2 Activity feed, row by row
 *   GET /api/admin/catalog/coverage   — the §5.5 gap lists, funnel, and taxonomy usage
 *   GET /api/admin/system             — the §5.6 bundle (AECI-580)
 *   GET /api/admin/audience           — the §5.4 bundle: subscribers, churn, UTM, geo (AECI-586)
 *   GET /api/admin/feedback           — the feedback inbox, paginated (AECI-586)
 *   GET /api/admin/subscribers        — the mailing-list roster, row by row (AECI-859)
 *
 * All are `GET`, admin-gated (`requireAdmin()`), and **read-only**: no
 * `audit_log` row, no `Cache-Tag`, no edge caching (§6 conventions, §9.2-9.3).
 *
 * ─── Two shapes carry the design ─────────────────────────────────────────────
 *
 * **1. The honesty envelope (§1.1).** Every response carries its UTC {@link
 * AdminWindow} and an array of {@link AdminNote}s naming the biases that apply to
 * *that* window. The `code` is the contract; `message` is an untranslated
 * operator fallback. The UI renders localized prose keyed off `code` + `params`
 * — which is how "machine-readable notes rather than the UI hardcoding prose"
 * coexists with AGENTS.md's unconditional i18n rule.
 *
 * The bias flags are **derived from the window**, never from a hardcoded
 * calendar date: `bot_classification_incomplete` fires because the window
 * actually contains `is_bot IS NULL` rows, so the note self-retired the day
 * AECI-582 backfilled them (2026-08-13). It stays in the contract because a
 * future ingest gap re-opens the same hole.
 *
 * **2. Both numbers, never one (§13 D10 constraint 2).** Every traffic count is
 * an {@link AdminCount} whose `total` is ALWAYS the **ASN-unfiltered** figure;
 * the `ANALYTICS_INTERNAL_ASNS` read-time filter only ever *adds*
 * `excluding_internal` alongside it. A figure excluding those networks can never
 * masquerade as *the* figure. `excluding_internal` is `null` when the var is
 * unset (the shipped default) — that null is also the UI's signal to hide the
 * toggle.
 *
 * **"Unfiltered" here means "not ASN-filtered", and nothing more** (AECI-752).
 * It is not a claim that no other filter ran. Reading this rule as an
 * unqualified one is how `/admin/overview` once came to print "every figure here
 * is unfiltered" above a number filtered twice (AECI-752).
 *
 * ─── Storage-agnostic by design ──────────────────────────────────────────────
 *
 * `source` is `'live'` today because P1.1 aggregates on every request. P2.1
 * (AECI-581) adds the `metrics_daily` snapshot table and will serve the same
 * contract with `source: 'snapshot'` — an added enum member, not a reshape.
 */

// ─── Honesty envelope ────────────────────────────────────────────────────────

/**
 * The UTC window a response covers. Half-open `[from, to)` — `from` inclusive,
 * `to` exclusive — matching the digest's `gte`/`lt` range (`analytics-digest.ts`
 * `DigestWindow`) so the two can never disagree on a boundary row.
 *
 * `timezone` is a literal, not a variable: UTC is the only window this API
 * speaks (§9.5). The WIB toggle in the UI is presentational.
 */
export const AdminWindowSchema = z.object({
  /** Inclusive start, ISO 8601 UTC. */
  from: z.string().datetime(),
  /** EXCLUSIVE end, ISO 8601 UTC. */
  to: z.string().datetime(),
  timezone: z.literal('UTC'),
  /** Whole UTC days spanned by `[from, to)`. */
  days: z.number().int().positive(),
});
export type AdminWindow = z.infer<typeof AdminWindowSchema>;

/**
 * The machine-readable caveat vocabulary. Adding a code is additive for the API
 * and requires a matching UI string; removing one is a breaking change.
 *
 * | code | means |
 * |---|---|
 * | `partial_day` | the window overlaps the current UTC day, so its last bucket is incomplete |
 * | `bot_classification_incomplete` | N rows in the window have `is_bot IS NULL` and are counted as HUMAN by the digest's `is_bot IS NOT 1` predicate (§3). Dormant since AECI-582 backfilled every row on 2026-08-13 |
 * | `referrer_source_incomplete` | N human rows in the window have `referrer_source IS NULL` — not backfillable, the header was never stored |
 * | `referrer_source_is_unverified` | `Referer` is client-supplied and unverifiable, so a source is what the request CLAIMED. Emitted unconditionally with any source breakdown, and deliberately not gated on detecting a forgery — a forged referrer is indistinguishable from a real one once §9.7 has reduced it to a host, so "none detected" would be a claim the rows cannot support (AECI-624) |
 * | `direct_is_mixed_bucket` | a `Direct` bucket is present; `PageViewTracker` POSTs on every SPA navigation and the same-origin `Referer` classifies as `Direct`, so in-app hops and true direct arrivals are indistinguishable. AECI-585 stores a `navigation` flag at ingest, but no endpoint groups on it yet and rows written before it cannot be separated at all |
 * | `visitor_definition_approximate` | `unique_visitors` is `DISTINCT (user_agent_hash, cf_asn)` — over-counts on browser update, under-counts behind shared NAT (§9.8) |
 * | `arrival_telemetry_unavailable` | fewer than `ARRIVAL_CF_COVERAGE_MIN` of this window's full-document arrivals carry a `cf_asn` (AECI-868/AECI-869), so every network-based exclusion — `DATACENTER_ASNS`, both swarm groupings, the ASN rotator, the §13 D15 operator retro-join — had no input and could not fire. A `warn`, and the strongest one on the screen: it does not qualify the figures, it **invalidates** them against any other day. `params` repeat `arrivals` / `arrivals_with_asn` |
 * | `series_spans_degraded_days` | `params.degraded_days` of the days behind `series_30d` failed that same coverage bar, so the chart mixes measured days with blind ones. Separate from the code above because a healthy reported day can still sit on top of a blind month, and telling that reader "telemetry unavailable for this day" would be false |
 * | `catalog_series_is_additions_only` | a `catalog.*` series counts `*.created` events, never net totals — rows can vanish without per-row audit (§4). `basis=additions` only |
 * | `catalog_series_starts_at` | the window starts before the earliest `audit_log` row, so the leading segment reads zero for want of data, not for want of activity. `basis=additions` only |
 * | `catalog_series_is_surviving_rows` | `basis=net`: the series counts rows PRESENT NOW, bucketed by `created_at`. A row removed later is subtracted from the bucket it was ADDED in, not the bucket it was removed in, so past buckets restate downwards over time. That restatement is what makes the series sum to the live catalog (AECI-686) |
 * | `catalog_claims_recreated_by_promote` | `basis=net` on `catalog.claims_created`: promote REPLACES an integration's claims on every push (delete + re-insert with fresh ids), so `claims.created_at` is the last promote of its integration, not when the claim first appeared. The column is a valid count of live rows and a poor arrival history (AECI-604 is the fix) |
 * | `internal_filter_unavailable` | no ASN exclusion was applied, in any of **three** states: `ANALYTICS_INTERNAL_ASNS` is unset (the shipped default); the var is set but the request did not ask (`lib/admin-analytics.ts`); or the metric has no ASN to filter on, in which case `params.metric` names it (`routes/admin-metrics.ts`). Scoped to the ASN axis only — it is **not** a statement that the figures are otherwise unfiltered (AECI-752). A UI string for this code reports only that no ASN exclusion applied, never which of the three states caused it, because no screen can tell them apart from the code alone |
 * | `internal_filter_applied` | the filter ran; both numbers are present and the excluded ASNs are in `params.asns`. The ASN-inclusive number stays primary (§13 D10 constraint 2), which is a claim about this axis and not about the headline |
 * | `requires_recompute` | an expensive status item was omitted from the default `/overview` or `/system`; re-request with `?recompute=1` |
 * | `algolia_credentials_absent` | `?recompute=1` ran but `ALGOLIA_APP_ID`/`ALGOLIA_ADMIN_KEY` are unset, so drift could not be measured |
 * | `funnel_is_promoted_cohort_only` | every `products` row reads `promotion_status='promoted'`, so the funnel has exactly one populated stage — the pre-promotion stages live in the review app, not D1 (§13 D6) |
 * | `trade_facet_sparse_by_design` | products carry no `trade` tag and that is not by itself a defect: `TRADES_VOCABULARY.md` §1.1 tags a product only when it has trade-SPECIFIC value, so horizontal platforms correctly carry zero rows |
 * | `api_docs_flag_inconsistent` | **No longer emitted (AECI-534)** — it compared the `has_api_docs` flag with `api_docs_url`, and the flag left the product. Retained because removing a code is a breaking change, and so an older cached response still renders |
 * | `series_partly_reconstructed` | some days in the window come from the P2.1 backfill rather than a same-day snapshot, and are approximate (§4); `params.reconstructed_days` counts them and `params.reconstructed_through` is the last such day |
 * | `cron_liveness_unavailable` | N of the twenty-four crons have no `job_runs` row yet — they have not run since run recording shipped, or were added since. The CI liveness sweep stays the authority for "a job stopped firing" |
 * | `orphan_sweep_not_persisted` | **No longer emitted (AECI-583)** — the sweep's result IS persisted now, in the 09:00 drift run's `job_runs.detail`. Retained because removing a code is a breaking change, and so an older cached response still renders |
 * | `stored_result_unreadable` | a stored `job_runs.detail` could not be parsed, so the item is omitted rather than partially reported. `params.job` names which cron's payload |
 * | `utm_attribution_incomplete` | `params.missing` of `params.total` signups in the window carry no `utm_source` — the unattributed bucket is real signups, not missing rows. The direct analogue of `referrer_source_incomplete`, and like it, derived from the window rather than from a date |
 * | `audience_history_is_current_state` | the subscriber series reads each `mailing_list` row's CURRENT `created_at` / `unsubscribed_at`. A resubscribe **clears** `unsubscribed_at` (`POST /api/subscribe`'s reactivation path), so a subscriber who churned and returned reads as never-churned and their earlier suppressed days are reported as active. This is the one thing the soft delete cannot preserve, and it is the honest counterweight to "churn is exactly computable" |
 * | `connector_evidenced_pairs_empty` | `connector_evidenced_pairs` is the DELIVERED tier for connector edges and AECI-714 created it **empty with nothing writing it** — AECI-721 migrates the ~326 `powered_by` edges in. So the lane renders an empty state, and that is a statement about the migration rather than a measured zero |
 * | `reachable_never_counted` | pair counts on this screen describe how many pair PAGES a vendor publishes, split by `surface`. They are not a reachable-tier count and must never be read as one: `STAGE_1_5_SPEC.md` §13.1/§13.5 are categorical that reachable never counts — not in a heading, not in `integration_count`, not in a facet, not in the home stats |
 * | `publication_gate_inputs_only` | the pairs view shows §13.7's INPUTS, not its verdict. Clause (a) (both sides in our catalog) and the provenance half of (d) are computed; clause (b) (the pair being undelivered) and clause (c) (Addendum A §11.4's "meaningful no" scoring) are **not**, and belong to AECI-716. A row shown here is not thereby publishable |
 * | `classification_unresolved_share` | AECI-1345 (D19 Phase 2). A `warn`, **gated**: emitted only when `unresolved` views exceed `CLASSIFICATION_UNRESOLVED_SHARE_MAX` (50%) of the classified, non-internal views in the window. `params.unresolved` / `params.classified` carry the two counts. It describes a condition that may not hold, so the D15(b) gate-the-caveat rule applies |
 * | `classification_version_seam` | AECI-1345. An `info`, **gated** on `classification.version_seam` being non-null: the window spans a classifier version change, and each day is counted on its own latest version, flagged rather than blended (D19(c)). `params` repeat `from_version`, `to_version`, `changed_on` |
 * | `classification_is_heuristic` | AECI-1345. An `info`, **unconditional** with the classification block: the four classes are a heuristic judgement about requests, and `browser_with_human_evidence` is not "humans". A standing caveat under §13 D15(d) |
 * | `collection_method_seam` | AECI-1346. An `info`, **gated** on a `POST_LAUNCH_MONITORING.md` §3d row for this tier falling inside the 30-day chart window (`COLLECTION_METHOD_CHANGES`). One note per row. `params`: `changed_at` (ISO timestamp), `tier`, `summary`, `comparable` (`'true'` or `'false'`). On a `'false'` row the class `delta_day` values that span it are null. On a `'true'` row the note is informational and the deltas stand |
 * | `tables_unclassified` | AECI-1460. An `info`, **gated**: the reported day has no `page_view_classifications` rows, so `top_products` and `top_sources` are NOT filtered by class. On a classified day they drop views classed `identified_automation` or `suspected_automation` on the day's latest classifier version |
 * | `crawl_coverage_is_gateway_arrivals` | AECI-818. An `info`, unconditional on every search-console read that reports crawl coverage: the count is the SSR gateway's `page_views` arrival rows, so a change to where that row is written would read as a crawl collapse (§5.24.4) |
 * | `crawler_label_unverified` | AECI-818. A `warn`, gated: the crawl window reaches before edge verification started (`params.since`), so rows before that date count on the user-agent label alone |
 * | `crawl_window_clamped` | AECI-818. An `info`, gated: the crawl window was clamped to `CONCRETE_PATH_SINCE` (`params.from`), because older rows carry no concrete path |
 * | `crawler_label_includes_inspection_tool` | AECI-818, made conditional by AECI-2061. An `info` on a crawl figure whose window reaches before Google-InspectionTool got its own label (`INSPECTION_TOOL_SPLIT_SINCE`, every window while that is unset). Rows before it count an operator's live URL test as a Googlebot crawl. `params.since` names the date once recorded |
 * | `public_site_url_unset` | AECI-818. A `warn`: `PUBLIC_SITE_URL` is unset or unparseable, so no public URL can be built and the queue lists no lanes |
 * | `indexed_is_impression_lower_bound` | AECI-823. An `info`, gated on the Google `impressed` stage being present: it counts catalog pages with an impression in 28 days, a lower bound on indexed pages and not Google's index count |
 * | `search_ingest_absent` | AECI-823. An `info`, gated: one engine has no ingested stage in the funnel, whatever the reason, so only its two D1 stages show (`params.engine`) |
 * | `search_window_incomplete` | AECI-823. A `warn`, gated: an engine's 28-date click window holds both daily clicks and impressions rows for fewer dates than it spans, so its click and impression totals cover fewer days (`params.engine`, `days_recorded`, `days`, `from`, `to`) |
 * | `days_unclassified` | AECI-940. An `info`, **gated**: the window form of `tables_unclassified`, for the vendor Performance report (`VENDOR_PERFORMANCE_SPEC.md` §4.4). `params.days` of the window's days with counted views have no stored classes, so their views are not filtered for automation |
 * | `search_console_not_connected` | AECI-940. An `info`, **gated**: per-URL search data for this vendor's pages is not flowing for an engine, so the report's search block shows its "not connected" state. `params.engine` names it (§5.3) |
 * | `search_console_stale` | AECI-940. A `warn`, **gated**: an engine's last per-URL pull is older than `SEARCH_CONSOLE_STALE_DAYS` (8) days. `params.engine`, `params.last_pulled_at` (§5.3) |
 * | `pair_attribution_starts_at` | AECI-940. An `info`, **gated**: the window starts before integration-page views were attributed to their two products (the AECI-929 boundary, `ADMIN_PANEL_SPEC.md` §7.3), so integration-page figures before `params.since` are missing, not zero |
 * | `small_group_suppressed` | AECI-940. An `info`, **gated**: a referrer-source or country table hides a cell from a vendor: a cell below the §2.4 floor of 5, or one hidden beside it (`planSuppression`). The vendor view shows a hidden cell as its key alone. The operator view shows the exact count and marks it |
 * | `partial_failure` | AECI-940. A `warn`, **gated**: one section's source failed and the rest of the report stands. `params.section` names it (`crawls`, `sources`, `countries`, `search`, `suggestions`) |
 * | `window_partly_measured` | AECI-940. A `warn`, **gated**: the window starts before the oldest day `page_views` holds (`params.measured_from`), so its totals cover `params.measured_days` of `params.days` days. The previous period is not compared unless all of it is measured |
 * | `in_app_navigation_counted_from` | AECI-940. An `info`, **gated**: the Performance window or its previous period starts before ingest named the product or vendor on an in-app (SPA) navigation (`SPA_ENTITY_ATTRIBUTION_STARTS_AT`, ruled 2026-12-16). Product and profile views before `params.since` count only visits that opened the page directly. Integration-page views always counted both. Shown to the operator and the vendor. It replaced the operator-only `views_exclude_in_app_navigation` |
 * | `outbound_clicks_truncated` | AECI-940. A `warn`, **gated**: on `params.days` stored days of the window the export cut the day at its row cap or PostHog's row limit and folded the rest into the unattributed count. A flood of forged `external_link_clicked` events is the likely cause. Click totals on those days are a floor |
 * | `outbound_clicks_partial` | AECI-940. A `warn`, **gated**: outbound clicks are collected, but the daily PostHog export has not stored every day of the window, so the click totals cover `params.days_collected` of `params.days` days. `params.since` is the oldest stored day. A previous click figure is compared only when every previous day is stored |
 * | `stub_actions_never_fetched` | `params.never_fetched` of `params.total` stubs on this page carry `actions IS NULL`, which means the per-listing inventory has never been fetched — **not** that the listing has no actions. The inventory is ~73k actions across MindCloud alone and is fetched lazily, so most stubs carry null indefinitely (§9a.3) |
 */
export const AdminNoteCodeSchema = z.enum([
  'partial_day',
  'bot_classification_incomplete',
  'referrer_source_incomplete',
  'referrer_source_is_unverified',
  'direct_is_mixed_bucket',
  'visitor_definition_approximate',
  // AECI-869 — the two telemetry-health codes. `arrival_telemetry_unavailable`
  // is about THIS window; `series_spans_degraded_days` is about the days a chart
  // or a multi-day delta reaches back over. Two codes rather than one, because a
  // healthy day whose 30-day chart contains a blind week needs the second and
  // must not be told the first.
  'arrival_telemetry_unavailable',
  'series_spans_degraded_days',
  // AECI-827 — the same inference's OTHER property: it is not final. An
  // `is_operator = 1` anchor written tomorrow retro-excludes views up to 30 days
  // behind it, so a stored day inside the trailing window can still fall. The
  // 00:15 re-check converges it; this note covers the hours before it runs.
  'series_within_operator_lookback',
  'catalog_series_is_additions_only',
  'catalog_series_starts_at',
  // AECI-686 — the `basis=net` counterparts of the two above.
  'catalog_series_is_surviving_rows',
  'catalog_claims_recreated_by_promote',
  'internal_filter_unavailable',
  'internal_filter_applied',
  'requires_recompute',
  'algolia_credentials_absent',
  'funnel_is_promoted_cohort_only',
  'trade_facet_sparse_by_design',
  'api_docs_flag_inconsistent', // no longer emitted (AECI-534); kept, removal is breaking
  'series_partly_reconstructed',
  'cron_liveness_unavailable',
  'orphan_sweep_not_persisted',
  'stored_result_unreadable',
  // AECI-586 / P5.1 — audience
  'utm_attribution_incomplete',
  'audience_history_is_current_state',
  // AECI-722 — the connector admin surface (`admin-connectors.ts`). Four caveats
  // that are structural rather than windowed: they describe what the connector
  // lane deliberately does NOT model, so none of them retires on its own.
  'connector_evidenced_pairs_empty',
  'reachable_never_counted',
  'publication_gate_inputs_only',
  'stub_actions_never_fetched',
  // AECI-1345 — the D19 Phase 2 classification block (`API_CONTRACTS.md` §6.10).
  'classification_unresolved_share',
  'classification_version_seam',
  'classification_is_heuristic',
  // AECI-1346 — a `POST_LAUNCH_MONITORING.md` §3d collection-method change inside
  // the window. The second seam source, beside the classifier version.
  'collection_method_seam',
  // AECI-1460 — the top products and top sources tables on a day with no stored
  // classes, which therefore print unfiltered.
  'tables_unclassified',
  // AECI-818 — the search console (`admin-seo.ts`, `ADMIN_PANEL_SPEC.md` §5.24.4).
  'crawl_coverage_is_gateway_arrivals',
  'crawler_label_unverified',
  'crawl_window_clamped',
  'crawler_label_includes_inspection_tool',
  'public_site_url_unset',
  // AECI-823 — the search console funnel (`ADMIN_PANEL_SPEC.md` §5.24.7).
  'indexed_is_impression_lower_bound',
  'search_ingest_absent',
  'search_window_incomplete',
  // AECI-940 — the vendor Performance report (`VENDOR_PERFORMANCE_SPEC.md` §4.4). The
  // six codes that spec marks "new". Added here so `VendorNoteCodeSchema` stays a subset
  // of this enum and both surfaces describe a bias in the same words.
  'days_unclassified',
  'search_console_not_connected',
  'search_console_stale',
  'pair_attribution_starts_at',
  'small_group_suppressed',
  'partial_failure',
  // AECI-940 review — a window reaching before the data, and the day in-app (SPA)
  // navigation began to count toward product and profile views (ruled 2026-12-16).
  'window_partly_measured',
  'in_app_navigation_counted_from',
  // AECI-940 — outbound clicks from the daily PostHog export: some window days are not
  // stored, so the click totals cover fewer days than the window.
  'outbound_clicks_partial',
  // AECI-940 — a stored day was cut at the row cap (most likely forged events).
  'outbound_clicks_truncated',
]);
export type AdminNoteCode = z.infer<typeof AdminNoteCodeSchema>;

/**
 * One caveat attached to a response. `code` + `params` are the contract the UI
 * localizes against; `message` is a plain-English operator fallback for curl /
 * logs and is deliberately NOT translated.
 */
export const AdminNoteSchema = z.object({
  code: AdminNoteCodeSchema,
  severity: z.enum(['info', 'warn']),
  message: z.string().min(1),
  params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});
export type AdminNote = z.infer<typeof AdminNoteSchema>;

/**
 * State of the `ANALYTICS_INTERNAL_ASNS` read-time filter (§13 D10). `available`
 * is false when the var is unset — the UI hides the toggle rather than showing a
 * disabled one. `applied` is whether THIS response's `excluding_internal` values
 * were actually computed.
 *
 * **One endpoint reads `applied` differently**, and deliberately:
 * {@link AdminPageViewsResponseSchema} is a row feed, not a count, so there the
 * flag means *"the row list was filtered"*. Its counts are computed both ways
 * unconditionally — see that schema's docblock for why.
 */
export const AdminInternalFilterSchema = z.object({
  available: z.boolean(),
  applied: z.boolean(),
  /** The configured ASNs, empty when unavailable. Surfaced so the UI can label
   *  the toggle "excluding AS23700" without a second config source. */
  asns: z.array(z.number().int().positive()),
});
export type AdminInternalFilter = z.infer<typeof AdminInternalFilterSchema>;

/**
 * A count that always reports the ASN-unfiltered figure first (§13 D10
 * constraint 2). `excluding_internal` is null when the filter is unavailable or
 * does not apply to this metric (catalog/account series have no ASN to filter
 * on).
 *
 * The pair is about `ANALYTICS_INTERNAL_ASNS` ONLY. Other exclusions — the
 * AECI-745 automation filter, the AECI-683 operator-leak match — apply to
 * `total` itself where the field's own docs say so, and are reported through
 * their own notes and fields rather than through `excluding_internal`.
 */
export const AdminCountSchema = z.object({
  /** ALWAYS the ASN-unfiltered figure. Never substitute the ASN-excluded one
   *  here. Says nothing about any other filter — see the schema doc above. */
  total: z.number().int().nonnegative(),
  excluding_internal: z.number().int().nonnegative().nullable(),
});
export type AdminCount = z.infer<typeof AdminCountSchema>;

/**
 * A period-over-period delta with the digest's exact semantics
 * (`analytics-digest.ts` `computeDelta`, which `deltaText` also calls — so the
 * screen and the 05:00 email can never disagree). `pct` is null when `prior` is
 * 0, because a percentage against zero is meaningless; the email omits it in the
 * same case. Structured rather than prose so the UI localizes it (§9.4).
 */
export const AdminDeltaSchema = z.object({
  current: z.number().int(),
  prior: z.number().int(),
  /** `current - prior`. */
  diff: z.number().int(),
  /** Rounded percentage change, or null when `prior === 0`. */
  pct: z.number().nullable(),
});
export type AdminDelta = z.infer<typeof AdminDeltaSchema>;

/**
 * Where the numbers came from.
 *
 * - `live` — aggregated over `page_views` / `audit_log` / `profiles` on this request.
 * - `snapshot` — every day in the window came from `metrics_daily` (P2.1 / §7.1).
 * - `mixed` — some days from the snapshot, the rest aggregated live.
 *
 * `mixed` is not an edge case: the current UTC day is never snapshotted (the
 * cron writes the prior COMPLETE day), so any window reaching today is mixed by
 * construction. This is a provenance axis and is deliberately separate from
 * {@link AdminTimeseriesPointSchema}'s `reconstructed`, which is about
 * exactness — a snapshot row can be either.
 */
export const AdminMetricSourceSchema = z.enum(['live', 'snapshot', 'mixed']);
export type AdminMetricSource = z.infer<typeof AdminMetricSourceSchema>;

// ─── GET /api/admin/overview ─────────────────────────────────────────────────

/**
 * `?day=YYYY-MM-DD` reports that single UTC day; omitted, the endpoint reports
 * the prior COMPLETE UTC day — the same window `dailyWindows()` gives the 05:00
 * digest, which is what makes the parity assertion meaningful by default.
 *
 * `?recompute=1` (§13 D8) runs the two expensive status items — the ten
 * data-quality checks and the Algolia drift count — which the default response
 * omits as `null` + a `requires_recompute` note. It is still a pure read: it
 * writes nothing, sends no email, and carries no `audit_log` obligation.
 */
export const AdminOverviewQuerySchema = z.object({
  day: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
    .optional(),
  recompute: z
    .enum(['0', '1'])
    .default('0')
    .transform((v) => v === '1'),
});
export type AdminOverviewQuery = z.infer<typeof AdminOverviewQuerySchema>;

/** One day in the 30-day human/bot traffic chart. `day` is `YYYY-MM-DD` (UTC). */
export const AdminTrafficPointSchema = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  human: z.number().int().nonnegative(),
  bot: z.number().int().nonnegative(),
  /**
   * This day's full-document arrivals mostly carried no network metadata, so its
   * human/bot split had no ASN to classify on (AECI-869).
   *
   * Derived at read time from the stored `quality.arrival_cf_coverage` ratio
   * against `ARRIVAL_CF_COVERAGE_MIN`, never stored as a boolean: a threshold
   * that moves must re-decide every past day, and a frozen flag could not.
   *
   * **`false` also means "not measured".** A day with no stored coverage row
   * cannot be shown to be degraded, and defaulting to `true` would paint every
   * pre-AECI-869 day on the chart as blind. The `series_spans_degraded_days`
   * note counts the days that ARE flagged, so a reader can tell "none" from
   * "none found".
   */
  degraded: z.boolean(),
});
export type AdminTrafficPoint = z.infer<typeof AdminTrafficPointSchema>;

/** A traffic source (`referrer_source`) and its human view count. `source` is
 *  null for rows captured before the referrer classifier shipped. */
export const AdminSourceCountSchema = z.object({
  source: z.string().nullable(),
  views: z.number().int().nonnegative(),
});
export type AdminSourceCount = z.infer<typeof AdminSourceCountSchema>;

/**
 * A product and its human view count. Deliberately `{ name, slug, views }` and
 * not a `LinkRef`: this is the digest's own `TopProduct` shape passed straight
 * through, and `/products/:slug` is the link target, so an `id` would buy nothing
 * and would mean widening the digest's query for the panel's benefit. The
 * `dimension=product` breakdown, which groups by id anyway, does hydrate a full
 * `LinkRef`.
 */
export const AdminProductViewsSchema = z.object({
  name: z.string().min(1),
  slug: z.string().min(1),
  views: z.number().int().nonnegative(),
});
export type AdminProductViews = z.infer<typeof AdminProductViewsSchema>;

/** Deploy identity — the **API Worker's** own `/api/version` values, read from
 *  the same `COMMIT_SHA` / `DEPLOYED_AT` / `ENV` vars by the same Worker, so this
 *  and `GET /api/version` can never disagree. The SSR Worker's `/_version` is
 *  fetched separately by the UI and compared against this (they exist as two
 *  endpoints precisely so a stale SSR deploy is detectable — AECI-92); nothing
 *  reachable from the API Worker knows the SSR Worker's SHA. */
export const AdminVersionStatusSchema = z.object({
  sha: z.string(),
  deployed_at: z.string(),
  environment: z.string(),
});
export type AdminVersionStatus = z.infer<typeof AdminVersionStatusSchema>;

/** `stats_cache` freshness — the 07:00 home-stats cron's liveness signal.
 *  `computed_at` is null on an empty cache (nothing has run yet). */
export const AdminStatsFreshnessSchema = z.object({
  computed_at: z.string().datetime().nullable(),
  age_hours: z.number().nullable(),
  /** Older than the data-quality suite's 48h threshold. */
  stale: z.boolean(),
});
export type AdminStatsFreshness = z.infer<typeof AdminStatsFreshnessSchema>;

/**
 * `asn_registry` freshness + reach (AECI-624 / §7.6).
 *
 * Two numbers rather than one, because "the refresh ran" and "the annotation is
 * worth anything" are different questions. `entries` is how many networks the
 * registry can speak to at all; `coverage` is the share of the ASNs `page_views`
 * has actually seen that it has a record for — the number that silently decays
 * between Mondays as new networks arrive, and the one that decides whether a
 * given Activity row shows an annotation.
 *
 * `fetched_at` null means the refresh has never landed (a fresh environment).
 * That is distinct from a stale one, and the UI must not render them alike: an
 * empty registry annotates nothing and says so, while a stale one keeps
 * annotating from last-known-good and needs the date shown beside it.
 */
export const AdminAsnRegistryStatusSchema = z.object({
  entries: z.number().int().nonnegative(),
  fetched_at: z.string().datetime().nullable(),
  age_hours: z.number().nullable(),
  /** Older than two refresh intervals (14 days) — one missed Monday is a blip,
   *  two is a broken feed. Null `fetched_at` is NOT stale; it is unpopulated. */
  stale: z.boolean(),
  /** Distinct `page_views.cf_asn` values the registry has a record for, over the
   *  total. Null when there are no ASNs to cover (a fresh `page_views`), because
   *  0/0 is not 0% — it is "not applicable", and rounding it to zero would show a
   *  healthy new environment a broken-looking gauge. */
  coverage: z.number().min(0).max(1).nullable(),
});
export type AdminAsnRegistryStatus = z.infer<typeof AdminAsnRegistryStatusSchema>;

/**
 * Queue depths an operator acts on today — one field per Operations screen, on
 * the same predicates the nav badges use (`apps/api/src/lib/admin-queue-counts.ts`,
 * `ADMIN_PANEL_SPEC.md` §5.0c).
 *
 * `open_requests` is **corrections only** and `open_claims` is its sibling, because
 * the two are one `vendor_requests` table split by `kind` and each links to a
 * different screen. Before AECI-922 this was a single all-kinds count pointing at
 * `/admin/requests`; that screen is corrections-only now, so an all-kinds figure
 * would send the operator to a page showing fewer rows than the number they
 * clicked.
 */
export const AdminModerationDepthSchema = z.object({
  pending_reviews: z.number().int().nonnegative(),
  open_requests: z.number().int().nonnegative(),
  open_claims: z.number().int().nonnegative(),
});
export type AdminModerationDepth = z.infer<typeof AdminModerationDepthSchema>;

/**
 * The copyright restore clock on the §5.1 strip (AECI-1944). Counts of open counter-notices
 * by the clock state that needs the operator, from `readRestoresDue`
 * (`apps/api/src/lib/dmca-notices.ts`), the predicate the `dmca_restore_due` data-quality
 * check reads too. A cheap D1 read, so it is present on every response, recompute or not.
 */
export const AdminCopyrightRestoresSchema = z.object({
  /** Business day 14 has ended with no outcome recorded, forwarded or not. Each row counts
   *  in exactly one of the three fields. */
  overdue: z.number().int().nonnegative(),
  /** Business day 10 has started and day 14 has not ended. */
  window_open: z.number().int().nonnegative(),
  /** Not yet forwarded to the complainant, and business day 14 has not ended. */
  awaiting_forward: z.number().int().nonnegative(),
});
export type AdminCopyrightRestores = z.infer<typeof AdminCopyrightRestoresSchema>;

/** One data-quality check's outcome — the wire form of `DataQualityCheckResult`
 *  (`apps/api/src/lib/data-quality.ts`). `sample` is capped at 10 lines by the
 *  suite itself. */
export const AdminDataQualityCheckSchema = z.object({
  id: z.string(),
  label: z.string(),
  severity: z.enum(['error', 'warn', 'info']),
  count: z.number().int().nonnegative(),
  sample: z.array(z.string()),
  /**
   * AECI-1951: the admin page of each sample line, by index (`/admin/vendors/:id`,
   * `/admin/dmca`, …), or `null` where the record has no admin page. Absent when the
   * check links nothing, and on a result stored before the field existed.
   */
  sample_links: z.array(z.string().nullable()).optional(),
  note: z.string().optional(),
  skipped: z.boolean().optional(),
  error: z.string().optional(),
});
export type AdminDataQualityCheck = z.infer<typeof AdminDataQualityCheckSchema>;

/**
 * The §23.1 data-quality checks. **The roster count is stated only in
 * `ADMIN_PANEL_SPEC.md` §14.1** — this comment used to restate it ("eleven") and was
 * stale within two additions, which is the drift that rule exists to stop.
 * `failing` counts checks with findings OR
 * an error — a skipped check (no creds) is not a failure. `id` is deliberately a
 * plain string rather than an enum: the suite owns the roster, and pinning it here
 * would make every new check a two-package change for no added safety.
 *
 * Since AECI-583 these are served **from storage by default**: the 04:00 cron
 * persists its whole result set in `job_runs.detail` (§7.2), and the default
 * response replays it rather than reporting nothing. `?recompute=1` still runs
 * them live and is the refresh. `source` + `computed_at` exist so the screen can
 * never present a stored result as a fresh one — a status object that cannot say
 * where it came from is precisely what the persistence was added to fix.
 */
export const AdminDataQualityStatusSchema = z.object({
  /** `job_runs` = the stored result of the last scheduled run, byte-identical to
   *  what that run's email reported (both render the same
   *  `DataQualityCheckResult[]`). `live` = run just now for this request. */
  source: z.enum(['job_runs', 'live']),
  /** When the checks actually RAN — the run's `finished_at` for `job_runs`, and
   *  the request time for `live`. Never the response's own `generated_at`: a
   *  stored result shown under the response timestamp claims a freshness it does
   *  not have. Null only when a stored row somehow carries no finish stamp. */
  computed_at: z.string().datetime().nullable(),
  failing: z.number().int().nonnegative(),
  checks: z.array(AdminDataQualityCheckSchema),
});
export type AdminDataQualityStatus = z.infer<typeof AdminDataQualityStatusSchema>;

/** Per-index Algolia drift: `drift = database - algolia` (positive = the index
 *  is missing rows; negative = orphans). */
export const AdminAlgoliaIndexDriftSchema = z.object({
  entity: z.string(),
  index_name: z.string(),
  database: z.number().int().nonnegative(),
  algolia: z.number().int().nonnegative(),
  drift: z.number().int(),
});
export type AdminAlgoliaIndexDrift = z.infer<typeof AdminAlgoliaIndexDriftSchema>;

export const AdminAlgoliaDriftStatusSchema = z.object({
  drifted: z.number().int().nonnegative(),
  indexes: z.array(AdminAlgoliaIndexDriftSchema),
});
export type AdminAlgoliaDriftStatus = z.infer<typeof AdminAlgoliaDriftStatusSchema>;

/**
 * The §5.1 status strip. The first four are cheap D1/env reads and are always
 * present. The last two need the network (a logo probe and three Algolia
 * queries) and are `null` on the default response with a `requires_recompute`
 * note — `?recompute=1` fills them.
 */
export const AdminStatusStripSchema = z.object({
  version: AdminVersionStatusSchema,
  stats_freshness: AdminStatsFreshnessSchema,
  moderation: AdminModerationDepthSchema,
  copyright_restores: AdminCopyrightRestoresSchema,
  data_quality: AdminDataQualityStatusSchema.nullable(),
  algolia_drift: AdminAlgoliaDriftStatusSchema.nullable(),
});
export type AdminStatusStrip = z.infer<typeof AdminStatusStripSchema>;

/**
 * Arrival network-metadata coverage for one window (AECI-869), from the AECI-868
 * tripwire (`apps/api/src/lib/arrival-coverage.ts`).
 *
 * `coverage` is `arrivals_with_asn / arrivals`, and **1 when `arrivals` is 0** —
 * an empty window is not a telemetry defect. `degraded` is the server's own
 * reading of that ratio against `ARRIVAL_CF_COVERAGE_MIN`, returned rather than
 * left to the client so the panel, the email and the data-quality check cannot
 * end up with three thresholds.
 */
export const AdminArrivalTelemetrySchema = z.object({
  /** Full-document (`navigation = 'arrival'`) rows in the window. */
  arrivals: z.number().int().nonnegative(),
  /** How many of those carry a non-null `cf_asn`. */
  arrivals_with_asn: z.number().int().nonnegative(),
  /** The ratio in `[0, 1]`. Deliberately NOT rounded to an integer percentage:
   *  the threshold it is compared against is 0.95. */
  coverage: z.number().min(0).max(1),
  /** `arrivals > 0 && coverage < ARRIVAL_CF_COVERAGE_MIN`. False on an empty
   *  window, by the same rule the nightly check uses. */
  degraded: z.boolean(),
});
export type AdminArrivalTelemetry = z.infer<typeof AdminArrivalTelemetrySchema>;

/**
 * Traffic block. `page_views_bot` / `top_sources` / `top_products` are the
 * digest's own numbers (via `collectAnalyticsMetrics`); the rest are panel-only
 * additions.
 *
 * AECI-1460 removed the residual ("requests of unresolved origin") and every
 * field that existed only to produce or qualify it: `page_views_human`,
 * `page_views_human_raw`, `automation_flagged`, `delta_day`, `delta_7d`, the
 * AECI-683 referrer floor, `operator_leak_excluded` and the AECI-870 browser
 * starts. The classification block leads instead; the operator-leak figure lives
 * on as `classification.internal_excluded.operator_leak_inferred`.
 */
export const AdminOverviewTrafficSchema = z.object({
  page_views_bot: AdminCountSchema,
  /** DISTINCT `(user_agent_hash, cf_asn)` among HUMAN rows in the window (§9.8). */
  unique_visitors: AdminCountSchema,
  /**
   * 30 UTC days ending with the reported day, zero-filled. RAW human and bot
   * counts. The class chart reads each day's `degraded` mark from here
   * (AECI-877), which is why the series survived AECI-1460.
   */
  series_30d: z.array(AdminTrafficPointSchema),
  /**
   * Since AECI-1460, both tables drop views classed `identified_automation` or
   * `suspected_automation` on the day's latest classifier version. On a day with
   * no classes they are unfiltered and the response carries `tables_unclassified`.
   */
  top_sources: z.array(AdminSourceCountSchema),
  top_products: z.array(AdminProductViewsSchema),
  /**
   * Whether this day's network metadata actually arrived (AECI-868 / AECI-869).
   *
   * Not a caveat about a figure — a statement about whether the INPUT to half the
   * figures existed. `page_views.cf_asn` is written only on full-document
   * arrivals, from `request.cf`, and when it is absent every network-based
   * classifier input silently does nothing: a blind day looks like a quiet one.
   * That is the failure this block exists to make visible, and it is why it sits
   * in the §13 D15 measurement envelope rather than beside the status strip.
   */
  arrival_telemetry: AdminArrivalTelemetrySchema,
});
export type AdminOverviewTraffic = z.infer<typeof AdminOverviewTrafficSchema>;

export const AdminOverviewAudienceSchema = z.object({
  /** New `profiles` rows — a profile is created on first sign-in. */
  new_sign_ins: AdminDeltaSchema,
  total_users: z.number().int().nonnegative(),
  /** `mailing_list` rows with `unsubscribed_at IS NULL` (a live snapshot, not
   *  windowed — `unsubscribed_at` is a soft delete, AECI-537). */
  active_subscribers: z.number().int().nonnegative(),
});
export type AdminOverviewAudience = z.infer<typeof AdminOverviewAudienceSchema>;

/** Live catalog totals — a snapshot as of the request, NOT windowed. Counts over
 *  time are §7.1's problem (P2.1); see `catalog_series_is_additions_only`. */
export const AdminOverviewCatalogSchema = z.object({
  products: z.number().int().nonnegative(),
  integrations: z.number().int().nonnegative(),
  vendors: z.number().int().nonnegative(),
  claims: z.number().int().nonnegative(),
  attestations: z.number().int().nonnegative(),
});
export type AdminOverviewCatalog = z.infer<typeof AdminOverviewCatalogSchema>;

// ─── Traffic classification (AECI-1345, D19 Phase 2) ─────────────────────────

/**
 * The four D19(b) reporting classes. Mirrors `TRAFFIC_CLASSES` in
 * `apps/api/src/lib/traffic-classifier.ts`; `admin-overview.spec.ts` pins the two
 * lists equal. `unresolved` is a class, never an absence.
 */
export const AdminTrafficClassSchema = z.enum([
  'identified_automation',
  'suspected_automation',
  'browser_with_human_evidence',
  'unresolved',
]);
export type AdminTrafficClass = z.infer<typeof AdminTrafficClassSchema>;

/** A `YYYY-MM-DD` UTC day. */
const AdminUtcDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * One `POST_LAUNCH_MONITORING.md` §3d collection-method change for this tier
 * (AECI-1346). Read from `COLLECTION_METHOD_CHANGES` in
 * `apps/api/src/lib/collection-method-changes.ts`, which a spec pins to the doc.
 *
 * `arrivals_comparable: false` gets the classifier-seam treatment: deltas across
 * it are null. `true` is informational: the boundary is shown and the deltas stand.
 */
const AdminMethodChangeSchema = z.object({
  summary: z.string().min(1),
  arrivals_comparable: z.boolean(),
});

/**
 * The classification half of `GET /api/admin/overview` (`API_CONTRACTS.md` §6.10).
 * A sibling of `traffic`. Phase 3 (AECI-1346) made the classes the lead figure
 * on the panel and in the 05:00 digest, and Phase 4 (AECI-1460) retired the
 * residual that sat below them, so the classes are the only population figure.
 * Read from `page_view_classifications` (`DATABASE_SCHEMA.md` §9.7).
 */
export const AdminClassificationSummarySchema = z.object({
  /** The latest classifier version in the window. Null = nothing was classified
   *  for this window, which is NOT "no rows". */
  classifier_version: z.string().min(1).nullable(),
  /** Always all four classes, zeros included. Non-internal views only; each day
   *  is counted on its own latest version. `visitors` is §9.8 pairs. */
  counts: z
    .array(
      z.object({
        class: AdminTrafficClassSchema,
        views: z.number().int().nonnegative(),
        visitors: z.number().int().nonnegative(),
        /**
         * Views, this day against the prior day (AECI-1346), with `computeDelta`
         * semantics. Null when the two are not comparable: the prior day was not
         * classified, the two days have different latest versions, or a
         * non-comparable §3d row falls between them. Null is never a zero change.
         */
        delta_day: AdminDeltaSchema.nullable(),
      }),
    )
    .length(4),
  /** Internal traffic, BESIDE the classes and never inside one (D19(b)). Decided
   *  by `NOT_INTERNAL` at read time; nothing internal is stored. */
  internal_excluded: z.object({
    views: z.number().int().nonnegative(),
    /** The D15(b) operator-leak inference: views `OPERATOR_PAIR_MATCH` removed. */
    operator_leak_inferred: z.number().int().nonnegative(),
  }),
  /** Which of D19(a)'s questions the figures answer. Always `requests` today. */
  basis: z.enum(['requests', 'browser_executions']),
  /**
   * Non-null when the window spans a version change (D19(c)): flagged, never
   * blended. `changed_on` is the first day counted on `to_version`.
   *
   * On the overview this is computed over the **30-day chart window** (AECI-1346),
   * because the chart spans it. The counts above stay single-day.
   */
  version_seam: z
    .object({
      from_version: z.string().min(1),
      to_version: z.string().min(1),
      changed_on: AdminUtcDaySchema,
    })
    .nullable(),
  /**
   * §3d collection-method changes for this tier inside the 30-day chart window
   * (AECI-1346), oldest first. Empty on a local run: no tier matches.
   */
  method_seams: z.array(
    AdminMethodChangeSchema.extend({
      changed_at: z.string().datetime(),
    }),
  ),
});
export type AdminClassificationSummary = z.infer<typeof AdminClassificationSummarySchema>;

/**
 * One day of the overview's 30-day class chart (AECI-1346). Zero-filled by day
 * across the window, like `series_30d`.
 *
 * `counts` is **null on a day that was not classified**, never four zeros: the
 * chart draws that day as "Not classified". Each day is counted on its own latest
 * version, so a change in `classifier_version` between two points is a boundary.
 */
export const AdminClassificationPointSchema = z.object({
  day: AdminUtcDaySchema,
  classifier_version: z.string().min(1).nullable(),
  counts: z
    .object({
      identified_automation: z.number().int().nonnegative(),
      suspected_automation: z.number().int().nonnegative(),
      browser_with_human_evidence: z.number().int().nonnegative(),
      unresolved: z.number().int().nonnegative(),
    })
    .nullable(),
  /** The §3d change that falls on this day, or null. The chart draws a boundary
   *  before the day. When two rows share a day, the non-comparable one wins. */
  method_change: AdminMethodChangeSchema.nullable(),
});
export type AdminClassificationPoint = z.infer<typeof AdminClassificationPointSchema>;

/**
 * One row's classification on `GET /api/admin/page-views`, beside `asn_registry`
 * and read the same way: a read-time annotation that never alters `is_bot`.
 * The row field is nullable, and null means "not classified", never "human".
 *
 * `reason_codes` is capped at 16, not §6.10's draft 8: a row can carry more than
 * 8 codes, and a cap that truncated would drop evidence. `traffic-classification-writer.spec.ts`
 * pins the classifier's real maximum under this cap.
 */
export const AdminPageViewClassificationSchema = z.object({
  class: AdminTrafficClassSchema,
  /** Stable machine codes (`REASON_CODES`), never prose and never localized. */
  reason_codes: z.array(z.string().min(1)).max(16),
  classifier_version: z.string().min(1),
  evaluated_at: z.string().datetime(),
  /** The evidence window the judgement rests on. Wider than the row's own day. */
  evidence_window: AdminWindowSchema,
  /** False when the row carries an `evidence_*` code (D19(e)). */
  evidence_complete: z.boolean(),
});
export type AdminPageViewClassification = z.infer<typeof AdminPageViewClassificationSchema>;

export const AdminOverviewResponseSchema = z.object({
  window: AdminWindowSchema,
  generated_at: z.string().datetime(),
  source: AdminMetricSourceSchema,
  /** True when `?recompute=1` was passed and the expensive status items ran. */
  recomputed: z.boolean(),
  notes: z.array(AdminNoteSchema),
  internal_filter: AdminInternalFilterSchema,
  traffic: AdminOverviewTrafficSchema,
  /** AECI-1345 — the stored D19 classes for the same window. Additive. */
  classification: AdminClassificationSummarySchema,
  /** AECI-1346 — the four classes per day across the 30-day chart window,
   *  zero-filled by day, with null counts on unclassified days. */
  classification_series_30d: z.array(AdminClassificationPointSchema),
  audience: AdminOverviewAudienceSchema,
  catalog: AdminOverviewCatalogSchema,
  status: AdminStatusStripSchema,
});
export type AdminOverviewResponse = z.infer<typeof AdminOverviewResponseSchema>;

// ─── GET /api/admin/metrics/timeseries ───────────────────────────────────────

/**
 * The metric vocabulary, using §7.1's `namespace.metric` convention so P2.1's
 * `metrics_daily` keys are these strings verbatim.
 *
 * A `catalog.*` key names a SERIES, not a source: {@link AdminMetricBasisSchema}
 * picks which of the two readings of "how many were added" the response carries.
 * The key stays `*_created` under both because it is `metrics_daily.metric`
 * verbatim (§7.1) and renaming it would orphan every stored row.
 */
export const ADMIN_METRIC_KEYS = [
  /**
   * The **RAW** human count — `NOT_INTERNAL` + `HUMAN`, nothing subtracted.
   *
   * The overview's identically-named field, which AECI-745 redefined to the
   * post-automation count, was removed by AECI-1460. The frozen filtered series
   * is the separate key below.
   */
  'traffic.page_views_human',
  /**
   * Human page views less the views the swarm detector attributed to automated
   * clients — the stored series of the residual `/admin/overview` once led with
   * (AECI-745). **Frozen by AECI-1460** ({@link FROZEN_METRIC_KEYS}): nothing
   * writes it any more, and the stored rows are read as history.
   *
   * **Served from `metrics_daily` ONLY.** Every other key here falls back to a
   * live per-day aggregation for days the snapshot has not captured; this one
   * cannot, because "live" means running the detector once per day in the window
   * — roughly seven D1 reads per day, so ~210 for a 30-day chart. Days with no
   * stored row are therefore a GAP, not a zero and not a recompute, and
   * `series_partly_reconstructed` / `catalog_series_starts_at` style notes say
   * where the series begins. It has no backfill either (`NOT_BACKFILLABLE` in
   * `metrics-backfill.ts`), so a stored row is the only record of its day.
   *
   * For the same reason `excludeInternal=1` is rejected on this key: the internal
   * filter bypasses the snapshot by design, and there is no live path to fall
   * back to.
   */
  'traffic.page_views_human_after_automation',
  'traffic.page_views_bot',
  /** HUMANS only, and note it does NOT sum: each bucket is its own
   *  `COUNT(DISTINCT …)`, so a visitor active on three days counts three times in
   *  the window total. The window-distinct figure is the overview's
   *  `unique_visitors`, which covers a single day. */
  'traffic.unique_visitors',
  'catalog.products_created',
  'catalog.integrations_created',
  'catalog.vendors_created',
  'catalog.claims_created',
  'accounts.sign_ins_new',
] as const;

export const AdminMetricKeySchema = z.enum(ADMIN_METRIC_KEYS);
export type AdminMetricKey = z.infer<typeof AdminMetricKeySchema>;

/**
 * Metric keys that are still readable but no longer written (AECI-1460).
 *
 * Frozen by AECI-1460, no writer since the cut-over, stored rows are history.
 * `traffic.page_views_human_after_automation` was the residual's stored series.
 * AECI-1460 retired the residual and the `AutomationExclusion` behind it, so the
 * 00:15 snapshot and its re-check stop writing the key from the deploy that ships
 * it. The key stays in {@link ADMIN_METRIC_KEYS} so `GET /api/admin/metrics`
 * keeps serving the stored rows, and it stays snapshot-only and not backfillable.
 *
 * The snapshot types its producers against this list, so giving a frozen key a
 * writer again is a compile error.
 */
export const FROZEN_METRIC_KEYS = [
  'traffic.page_views_human_after_automation',
] as const satisfies readonly AdminMetricKey[];

/** One of {@link FROZEN_METRIC_KEYS}. */
export type FrozenMetricKey = (typeof FROZEN_METRIC_KEYS)[number];

/**
 * The metric keys the 00:15 cron RE-CHECKS on later nights, because their value
 * for a completed day can still change (AECI-827).
 *
 * `NOT_INTERNAL`'s third half is a correlated `EXISTS` anchored on each page
 * view's OWN timestamp with a ±`OPERATOR_PAIR_LOOKBACK_DAYS` window (AECI-683,
 * `ADMIN_PANEL_SPEC.md` §13 D15), so whether a row is the operator's depends on
 * an `is_operator = 1` anchor that may not have been written yet. Every key
 * below reads `page_views` through that predicate. See ADR 0027.
 *
 * ─── Three things this list is NOT, each of which has bitten ────────────────
 *
 * **It is not "the keys that can move retroactively".** `accounts.sign_ins_new`
 * moves too — it buckets `profiles.created_at`, and `routes/account.ts`
 * hard-deletes the row on account deletion, so an August day falls when a
 * November user erases themselves. It is excluded anyway, for a different
 * reason: "3 people signed in on 20 August" is a fact that does not un-happen,
 * so the captured value is the honest record. Only the operator retro-join
 * changes what the MEASUREMENT was rather than what happened. Do not "fix" this
 * list by adding it.
 *
 * **It is not `ADMIN_SNAPSHOT_METRIC_KEYS` minus the stocks.** Re-running the
 * snapshot for an old day would DESTROY data: the eleven stock producers ignore
 * their `day` argument and count `COUNT(*)` as of now, so a re-run for
 * 2026-08-20 stamps today's product total onto that day
 * (`metrics-snapshot.spec.ts` asserts exactly this). The narrowed type below is
 * what makes handing a stock key to the re-check a compile error rather than a
 * comment.
 *
 * **It is not `metricSupportsInternalFilter()`.** That predicate yields the same
 * three keys today and answers a different question — "can this be ASN-filtered?"
 * — so coupling to it would silently change what gets corrected the next time
 * the internal filter moves.
 *
 * `traffic.page_views_human_after_automation` is deliberately absent. It is
 * snapshot-only with no live series (`metricIsSnapshotOnly`), so `metricSeries`
 * THROWS on it, and since AECI-1460 it is frozen ({@link FROZEN_METRIC_KEYS}):
 * the re-check no longer recomputes it, so its stored rows stay as written. A future
 * `traffic.*` key that does have a live series joins this list by construction,
 * which is intended.
 */
export const ADMIN_RETROACTIVE_METRIC_KEYS = ADMIN_METRIC_KEYS.filter(
  (key): key is AdminRetroactiveMetricKey =>
    key.startsWith('traffic.') && key !== 'traffic.page_views_human_after_automation',
);

/** One of {@link ADMIN_RETROACTIVE_METRIC_KEYS}. Written as an explicit
 *  `Exclude<Extract<…>>` rather than inferred from the array, because a bare
 *  `.filter()` collapses the literal union to `AdminMetricKey[]` and the
 *  narrowing above is the whole point. */
export type AdminRetroactiveMetricKey = Exclude<
  Extract<AdminMetricKey, `traffic.${string}`>,
  'traffic.page_views_human_after_automation'
>;

/**
 * Which reading of a `catalog.*` series to serve (AECI-686). **`catalog.*` only** —
 * `basis=net` on any other metric is a 400, because neither `page_views` nor
 * `profiles` has the delete problem this dimension exists to answer.
 *
 * ─── `additions` — creation EVENTS (the original, still the default) ─────────
 *
 * Counts `audit_log` `*.created` rows in the bucket. An event outlives the row it
 * describes, so this over-reports whenever anything is removed: in production
 * 11,827 `claim.created` events back 1,691 live claims, and 1,275
 * `integration.created` events back 944. It is the honest answer to "how much
 * work happened", and it does not reconcile with a live `count(*)`.
 *
 * ─── `net` — rows PRESENT NOW, bucketed by `created_at` ──────────────────────
 *
 * Counts the rows still in the catalog, attributed to the day they arrived. This
 * is the requested net delta: 20 added and 5 removed reads 15.
 *
 * Two properties follow from that and are stated in the response's notes rather
 * than left to inference:
 *
 * **It restates.** A removal is subtracted from the bucket the row was *added*
 * in, not the bucket it was removed in — the only attribution available, because
 * nothing records deletions (there is no `*.deleted` audit action, and every
 * delete path is raw SQL outside the Worker; `lib/retract-product.ts` documents
 * this). So a past bucket falls as its rows die. That is exactly what makes the
 * series sum to the live total, which is the property §5.5 wanted.
 *
 * **It is never snapshotted.** A retroactive value must not be frozen into
 * `metrics_daily`, so `basis=net` bypasses the snapshot entirely and always
 * reports `source: 'live'` with `reconstructed: false` on every point — the rows
 * exist, so nothing is being approximated.
 *
 * `additions` remains the default because it is the shipped behaviour and because
 * churn is real information that `net` cannot show: a month that created and
 * destroyed 300 integrations reads 0 net and 300 additions.
 */
export const AdminMetricBasisSchema = z.enum(['additions', 'net']);
export type AdminMetricBasis = z.infer<typeof AdminMetricBasisSchema>;

/** True for the four keys that accept `basis=net` — the ones backed by a catalog
 *  table with a `created_at` a live row still carries. Exported so the API's
 *  validation and the UI's request-building agree on one predicate. */
export function metricSupportsNetBasis(metric: AdminMetricKey): boolean {
  return metric.startsWith('catalog.');
}

/**
 * The **stock** half of the `metrics_daily` vocabulary (P2.1 / §7.1): an
 * instantaneous count sampled once a day, as against the *flow* keys above,
 * which count events inside a day.
 *
 * These are written by the snapshot cron but are **not readable** through
 * `GET /api/admin/metrics/timeseries` — {@link AdminMetricKeySchema} is
 * deliberately still the endpoint's vocabulary. They are captured from day one
 * anyway because a stock is unrecoverable retroactively: §4 shows the audit log
 * cannot reproduce a past total (827 `integration.created` events back 496 live
 * rows), so any day not sampled is lost permanently.
 *
 * **The three `audience.*` keys are the exception that proves the rule, and
 * AECI-586 deliberately did NOT read them.** An earlier draft of this comment
 * said §5.4 (Audience) would. It does not, because `mailing_list` is the one
 * source here that *can* be reconstructed exactly: `unsubscribed_at` is a soft
 * delete (AECI-537), so no row is ever removed and
 * `created_at <= D AND (unsubscribed_at IS NULL OR unsubscribed_at > D)` gives
 * the active count on any past day. Serving §5.4 from the snapshot instead would
 * have cost history (stocks are never backfilled, so these series begin at the
 * first cron run on 2026-08-13) and risked a worse error: the timeseries
 * endpoint **zero-fills**, and a zero-filled stock reports an uncaptured day as
 * *zero subscribers* rather than as unknown. `GET /api/admin/audience` therefore
 * derives its own series live, and these rows remain the durable record — the
 * only place a pre-resubscribe state survives, since a reactivation erases
 * `unsubscribed_at` from the row itself. §5.5 (Catalog "counts over time")
 * remains the screen that will read the `catalog.*` stocks.
 *
 * The key names state their own filter — `*_promoted` where the table carries a
 * `promotion_status` gate, `*_total` where it does not. `queue.requests_open` is
 * every open `vendor_requests` row, **both kinds** — deliberately unchanged by
 * AECI-922, which split the overview's `open_requests` into corrections and
 * `open_claims` ({@link AdminModerationDepthSchema}). This key is a stored daily
 * series and re-defining its predicate would silently re-base every row already
 * written, so the two are no longer the same figure: this one is the whole
 * request backlog, the overview's pair is one number per operator screen.
 */
export const ADMIN_SNAPSHOT_STOCK_METRIC_KEYS = [
  'catalog.products_promoted',
  'catalog.vendors_promoted',
  'catalog.integrations_total',
  'catalog.claims_total',
  /** `approved` only — the canonical `COUNTED_REVIEW_STATUS`, matching the public
   *  review APIs and `products.review_count`. */
  'catalog.reviews_approved',
  'accounts.profiles_total',
  /** `unsubscribed_at IS NULL`. Paired with the key below, churn is exact. */
  'audience.subscribers_active',
  'audience.subscribers_unsubscribed',
  'audience.feedback_total',
  'queue.reviews_pending',
  'queue.requests_open',
  // AECI-818 — the search console stocks (`ADMIN_PANEL_SPEC.md` §5.24.8). The crawl
  // keys use a `SEO_CRAWL_LOOKBACK_DAYS` window ending at the end of the filed day.
  'seo.catalog_urls',
  'seo.crawled_urls_google',
  'seo.crawled_urls_bing',
  'seo.uncrawled_urls_google',
  'seo.uncrawled_urls_bing',
  'seo.pairs_without_reviews',
  /** `gsc_recrawl_queue` rows: the same number as `pending_reindex` on `/summary`. */
  'queue.reindex_pending',
  /** `gsc_recrawl_queue` rows with `priority <= 2`. Written on every run, 0
   *  included, so a reader can tell "no tier-1 or tier-2 row" from "the age was
   *  not recorded" (AECI-816). Read with the age through `reindexAgeOnDay`. */
  'queue.reindex_tier12_pending',
  /** Days, REAL. NO row on a day with no tier-1 or tier-2 row, because 0 would
   *  mean "a row queued just now". */
  'queue.reindex_oldest_tier12_age_days',
] as const;

/**
 * Every metric the P2.1 snapshot cron writes to `metrics_daily`, flows first.
 *
 * Built by spreading {@link ADMIN_METRIC_KEYS} rather than re-listing it, so the
 * endpoint's vocabulary is a **structural** subset of the snapshot's — a key
 * added to the endpoint that the cron does not write is impossible by
 * construction, rather than caught by a reviewer.
 */
/**
 * The **data-quality** half of the `metrics_daily` vocabulary (AECI-869): a
 * per-day measurement of whether the day's own telemetry arrived, as against the
 * flows (events inside a day) and the stocks (an instantaneous sample).
 *
 * ─── Why this is a third list and not a `traffic.*` key ─────────────────────
 *
 * Four properties of {@link ADMIN_METRIC_KEYS} are wrong for it, and every one of
 * them is derived from the `traffic.` prefix rather than declared:
 *
 * 1. **It is a RATIO, not a count.** `snapshotSeries` rounds a stored value to an
 *    integer for the wire, which would turn 0.94 into 1 — i.e. turn a failing day
 *    into a passing one. `metrics_daily.value` is REAL precisely so a ratio can
 *    live there; the *endpoint* is what cannot carry one.
 * 2. **It is not retroactive.** {@link ADMIN_RETROACTIVE_METRIC_KEYS} is every
 *    `traffic.*` key with a live series, because all of them read `page_views`
 *    through the operator retro-join and can therefore still move. `cf_asn` on a
 *    written row never changes, so a nightly re-check of this key would be pure
 *    cost with no possible correction.
 * 3. **It cannot be ASN-filtered.** `metricSupportsInternalFilter` admits every
 *    `traffic.*` key; excluding internal networks from a measurement OF network
 *    metadata is incoherent.
 * 4. **Nothing charts it.** It is read as a per-day predicate — "was this day
 *    blind?" — by the digest and `/admin/overview`, not plotted as a series.
 *
 * So it is written by the snapshot, backfilled by `ops:backfill-metrics-daily`,
 * and absent from `AdminMetricKeySchema`, which stays the *endpoint's*
 * vocabulary. Read it through `readArrivalCoverageSnapshots`
 * (`apps/api/src/lib/admin-analytics.ts`).
 *
 * **Stored as the ratio, never as a boolean.** `ARRIVAL_CF_COVERAGE_MIN` is a
 * documented launch tunable (`POST_LAUNCH_MONITORING.md` §3), and a stored
 * `degraded` flag would freeze today's threshold into a permanent record that a
 * later tuning could not re-decide. The reader compares; the row remembers.
 */
export const ADMIN_SNAPSHOT_QUALITY_METRIC_KEYS = [
  /** Share of the day's full-document arrivals carrying a `cf_asn`, in `[0, 1]`.
   *  `1` on a day with no arrivals — an empty day is not a defect (AECI-868). */
  'quality.arrival_cf_coverage',
] as const;

/**
 * {@link ADMIN_SNAPSHOT_QUALITY_METRIC_KEYS}'s one member, named.
 *
 * Three call sites need this exact string — the snapshot producer, the
 * `ops:backfill-metrics-daily` SQL builder, and `readDegradedArrivalDays` — and it
 * is `metrics_daily.metric` verbatim, so a typo in any one of them would write or
 * read a key nothing else touches and fail by returning nothing rather than by
 * erroring. A const makes that a compile error.
 */
export const ARRIVAL_COVERAGE_METRIC = ADMIN_SNAPSHOT_QUALITY_METRIC_KEYS[0];

export const ADMIN_SNAPSHOT_METRIC_KEYS = [
  ...ADMIN_METRIC_KEYS,
  ...ADMIN_SNAPSHOT_STOCK_METRIC_KEYS,
  ...ADMIN_SNAPSHOT_QUALITY_METRIC_KEYS,
] as const;

export const AdminSnapshotMetricKeySchema = z.enum(ADMIN_SNAPSHOT_METRIC_KEYS);
export type AdminSnapshotMetricKey = (typeof ADMIN_SNAPSHOT_METRIC_KEYS)[number];

/**
 * The Google half of the search ingest vocabulary (AECI-820, `ADMIN_PANEL_SPEC.md`
 * §5.24.8 and §5.24.10). Written weekly by `lib/search-ingest.ts`, never by the
 * snapshot.
 *
 * ─── Why these are not snapshot keys ────────────────────────────────────────
 *
 * They live outside {@link ADMIN_SNAPSHOT_METRIC_KEYS} on purpose. The 00:15
 * snapshot iterates that list, so a key in it would be produced or zero-filled
 * every night from D1, which holds none of this data. The 03:00 prune counts only
 * that list as proof a day was captured, so a row here can never clear a day for
 * the `page_views` prune (`findSnapshotGap`).
 *
 * ─── Every key names its scope ──────────────────────────────────────────────
 *
 * The middle segment names the host filter and how Google aggregated the figure,
 * because both change the number:
 *
 * - `www_page`: filtered to `https://www.aecintegrations.com/` by a `page`
 *   filter. Google then aggregates by page, so two of our results on one results
 *   page count as two impressions. This is what Panel 3 plots.
 * - `property`: the whole `sc-domain:aecintegrations.com` property, unfiltered and
 *   aggregated by property. It spans `www.`, the apex and `demo.`. It is the scope
 *   the AECI-799 baseline used, so it exists for that comparison.
 * - `www_sitemap`: the `https://www.aecintegrations.com/sitemap.xml` entry of the
 *   Sitemaps API.
 *
 * ─── The `day` column holds a PACIFIC date for these keys ───────────────────
 *
 * Google reports Search Analytics by Pacific Time day, and Google's day boundary
 * cannot be re-cut. So a row here is filed under Google's Pacific date, while
 * `metrics_daily.day` is a UTC date for every other key. A reader comparing an
 * ingest day with a snapshot day is up to eight hours out. The sitemap keys are
 * the exception: they are a sample taken at the run, filed under the run's UTC day.
 *
 * ─── The indexed count is a proxy ───────────────────────────────────────────
 *
 * No Google API returns the Page indexing report's total. The Sitemaps API's
 * `contents[].indexed` is deprecated, and URL Inspection is per URL with its daily
 * quota already spent by `gsc-inspect`. So the indexed figure is a lower bound:
 * pages with at least one impression in 28 days. The weekly manual read of the
 * Page indexing report stays (`POST_LAUNCH_MONITORING.md` §2a).
 *
 * CTR is never stored. A reader divides summed clicks by summed impressions.
 */
export const SEARCH_INGEST_GOOGLE_METRIC_KEYS = [
  /** Flow. Clicks on that Pacific day. */
  'search.google.www_page.clicks',
  /** Flow. Impressions on that Pacific day. */
  'search.google.www_page.impressions',
  /** Impression-weighted average position for that day. No row on a day with no
   *  impressions. A window re-weights by each day's impressions. */
  'search.google.www_page.position_avg',
  'search.google.property.clicks',
  'search.google.property.impressions',
  'search.google.property.position_avg',
  /** Distinct `www.` pages with at least one impression in the 28 Pacific days
   *  ending on `day`. The indexed proxy, a lower bound. */
  'search.google.www_page.pages_with_impressions_28d',
  /** The same, restricted to the catalog sitemap URLs. Panel 3's stage 3
   *  numerator. */
  'search.google.www_page.catalog_pages_with_impressions_28d',
  /** Distinct queries in the 28 days ending on `day`. A lower bound: Google drops
   *  rare and anonymized queries. */
  'search.google.www_page.queries_28d',
  /** URLs Google counted in the sitemap at its last read, all content types. */
  'search.google.www_sitemap.urls_submitted',
  /** Errors Google reported for the sitemap at its last read. */
  'search.google.www_sitemap.errors',
  /** Warnings Google reported for the sitemap at its last read. */
  'search.google.www_sitemap.warnings',
  /** Days from Google's last download of the sitemap to the run, REAL. No row when
   *  Google reports no download. The date itself is in the run's `job_runs.detail`. */
  'search.google.www_sitemap.download_age_days',
] as const;
export type SearchIngestGoogleMetricKey = (typeof SEARCH_INGEST_GOOGLE_METRIC_KEYS)[number];

/**
 * The Bing half of the search ingest vocabulary (AECI-821, `ADMIN_PANEL_SPEC.md`
 * §5.24.8 and §5.24.10). Written weekly by `lib/search-ingest-bing.ts`, never by the
 * snapshot, for the reasons the Google list gives.
 *
 * `www` is the scope. Bing registers sites per host, and the lane runs only when
 * the registered `BWT_SITE_URL` is the `www.aecintegrations.com` site, so every
 * figure here is that host's. Bing reports no aggregation choice, so the scope has
 * no second half.
 *
 * Every daily key is filed under the Pacific date of Bing's `Date` field, as the
 * Google keys are. The two `sitemap_*` keys are a sample taken at the run, filed
 * under the run's UTC day.
 *
 * Never sum a Bing key with a Google key. They are different indexes, and the
 * Google indexed figure is a proxy.
 */
export const SEARCH_INGEST_BING_METRIC_KEYS = [
  /** Flow. Clicks on that Pacific day, from `GetRankAndTrafficStats`. Every
   *  vertical, including Chat, since 2023-03-24. */
  'search.bing.www.clicks',
  /** Flow. Impressions on that Pacific day, from `GetRankAndTrafficStats`. */
  'search.bing.www.impressions',
  /** Bing's own index figure for that day, `InIndex` from `GetCrawlStats`, as
   *  reported by Bing. Microsoft does not define it, so it is never called a true
   *  count, and it is never compared like for like with the Google proxy. */
  'search.bing.www.in_index',
  /** Pages Bing crawled that day, `CrawledPages` from `GetCrawlStats`. */
  'search.bing.www.crawled_pages',
  /** Crawl errors Bing recorded that day, `CrawlErrors` from `GetCrawlStats`. */
  'search.bing.www.crawl_errors',
  /** URLs Bing counted in `https://www.aecintegrations.com/sitemap.xml`, `UrlCount`
   *  from `GetFeeds`. A sample at the run. */
  'search.bing.www.sitemap_urls',
  /** Days from Bing's last crawl of that sitemap to the run, REAL. No row when Bing
   *  reports no crawl. The date itself is in the run's `job_runs.detail`. */
  'search.bing.www.sitemap_crawl_age_days',
] as const;
export type SearchIngestBingMetricKey = (typeof SEARCH_INGEST_BING_METRIC_KEYS)[number];

/** Every key the search ingest writes: Google's, then Bing's. Readers keep one list. */
export const SEARCH_INGEST_METRIC_KEYS = [
  ...SEARCH_INGEST_GOOGLE_METRIC_KEYS,
  ...SEARCH_INGEST_BING_METRIC_KEYS,
] as const;
export type SearchIngestMetricKey = (typeof SEARCH_INGEST_METRIC_KEYS)[number];

/**
 * Provenance of one `metrics_daily` row (§7.1, as shipped).
 *
 * §7.1 sketched four columns and proposed marking a backfilled row through its
 * `computed_at`; that heuristic mislabels a legitimate late re-run of a *missed*
 * day, whose sources are still intact, as approximate. A stored column says it
 * outright and yields one precedence rule the cron and the backfill both obey:
 * **a `measured` write always wins; a `reconstructed` write applies only when
 * the existing row is absent or itself `reconstructed`.** That is what makes the
 * backfill re-runnable without ever corrupting a real snapshot.
 */
export const ADMIN_SNAPSHOT_SOURCES = ['measured', 'reconstructed'] as const;
export const AdminSnapshotSourceSchema = z.enum(ADMIN_SNAPSHOT_SOURCES);
export type AdminSnapshotSource = (typeof ADMIN_SNAPSHOT_SOURCES)[number];

/**
 * §7.4 / §13 **D5** retention windows, in days — the source literals the
 * pruning cron (AECI-584) enforces and the read side caps against.
 *
 * 400 rather than 180 for `page_views` because storage was never the binding
 * constraint (280 MB vs 125 MB against D1's 10 GB limit); **irreversibility**
 * is. The database restore reaches back only days (D1 Time Travel kept ~30, PlanetScale
 * point-in-time restore keeps 2, ADR 0065 §4.2), so a prune is permanent, and 400 days is the first window that keeps year-over-year comparison
 * possible with ~5 weeks of overlap. `job_runs` is operational, not historical.
 *
 * `metrics_daily` deliberately has NO entry: its retention is indefinite, it is
 * the long memory that survives the `page_views` prune, and the absence of a
 * constant is the point — there is no window for the cron to read.
 */
export const PAGE_VIEWS_RETENTION_DAYS = 400;
/**
 * Age in days at which the 03:00 retention job copies a `page_views` day to the
 * permanent R2 archive (AECI-1228, ADR 0050). A day is archived once it is this many
 * days old. 371 is `BACKFILL_MAX_AGE_DAYS + 1` (`apps/api/src/lib/traffic-classification-writer.ts`):
 * past that age no backfill reclassifies the day, so the archive matches D1 at prune
 * time. That leaves 29 nights to recover from a failed copy before the 400-day prune
 * needs the day. A spec in `page-views-archive.spec.ts` holds the two in step.
 */
export const PAGE_VIEWS_ARCHIVE_AGE_DAYS = 371;
export const JOB_RUNS_RETENTION_DAYS = 90;
/**
 * The email send ledger (AECI-1202). 400 to match `page_views`: "what did we send this
 * person last year" is the support question, and it needs the same year-over-year reach.
 * The rows are small and the volume is tens a day.
 */
export const NOTIFICATION_SENDS_RETENTION_DAYS = 400;
/**
 * The per-user daily activity log (AECI-1208, `user_activity_daily`). 400 to match
 * `page_views`: about 13 months, which is what the privacy policy promises. Erasure
 * deletes a user's rows sooner.
 */
export const USER_ACTIVITY_RETENTION_DAYS = 400;
/**
 * The Resend delivery events (AECI-1222). The ledger's rule: they describe the sends in
 * `notification_sends`, so they keep the same 400 days.
 */
export const NOTIFICATION_DELIVERY_EVENTS_RETENTION_DAYS = 400;
/**
 * The ownership sync delivery ledger (AECI-1418, `ownership_sync_deliveries`). The
 * ledger rule: 400 days, so "what did we last tell the review app about this vendor"
 * reaches back a year. Tens of rows a month.
 */
export const OWNERSHIP_SYNC_DELIVERIES_RETENTION_DAYS = 400;

/**
 * Floor for the `PAGE_VIEWS_RETENTION_DAYS` / `JOB_RUNS_RETENTION_DAYS` /
 * `NOTIFICATION_SENDS_RETENTION_DAYS` / `NOTIFICATION_DELIVERY_EVENTS_RETENTION_DAYS` /
 * `USER_ACTIVITY_RETENTION_DAYS` / `OWNERSHIP_SYNC_DELIVERIES_RETENTION_DAYS` env overrides (`apps/api/src/env.ts`).
 * An override below this floor is ignored, not clamped — a typo'd `4` should fall back
 * to the reviewed default, not quietly become the shortest legal window.
 *
 * Why 30 on Postgres (AECI-2635, ADR 0065 §4.2). The floor was set to D1 Time Travel's
 * 30-day horizon. PlanetScale's point-in-time restore reaches back only 2 days, so the
 * backup no longer explains the number. It stays at 30 anyway. Its job is the typo
 * guard, and lowering it toward 2 would let a typo'd `4` delete a year of rows at the
 * next 03:00 run with no restore that could bring them back. Every window a valid
 * override can set is already past the 2-day horizon, so matching the backup would
 * protect nothing and weaken the guard. ADR 0065 lists this floor among the
 * references the flip re-points. It does not ask for a new value.
 */
export const MIN_RETENTION_DAYS = 30;

/** Longest window the API will aggregate, tied to §7.4's `page_views`
 *  retention: asking for more than is retained can only mislead. Derived rather
 *  than a second `400`, so shortening the retention window moves the query cap
 *  with it. (An `env` override does NOT move this — it is resolved at build
 *  time; a shortened window just makes the cap wider than what is retained,
 *  which returns empty tails rather than wrong numbers.) */
export const ADMIN_METRICS_MAX_DAYS = PAGE_VIEWS_RETENTION_DAYS;

const utcDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');

/**
 * `from` / `to` are UTC calendar dates and are **both inclusive** — `from=to`
 * is a valid single-day range. The response's `window.to` reports the resulting
 * exclusive instant so the boundary is never ambiguous.
 *
 * `interval` has one value today. `metrics_daily` (P2.1) stores per-day rows, so
 * week/month roll-ups are a later additive extension, not a reshape.
 *
 * `basis` defaults to `additions`, which is the pre-AECI-686 behaviour — an
 * omitted param must not change an existing caller's numbers.
 */
export const AdminTimeseriesQuerySchema = z.object({
  metric: AdminMetricKeySchema,
  from: utcDate,
  to: utcDate,
  interval: z.enum(['day']).default('day'),
  basis: AdminMetricBasisSchema.default('additions'),
  exclude_internal: z
    .enum(['0', '1'])
    .default('0')
    .transform((v) => v === '1'),
});
export type AdminTimeseriesQuery = z.infer<typeof AdminTimeseriesQuerySchema>;

/**
 * One bucket. `value_excluding_internal` is null unless the metric is
 * `traffic.*` AND the filter was applied.
 *
 * `reconstructed` is **per point, not per response**, because a window can span
 * the snapshot boundary and a response-level flag could not say which days it
 * applied to. True means the value came from P2.1's backfill of a day that
 * predates the snapshot cron and could only be approximated (§4: 827
 * `integration.created` events back 496 live rows). False means it was measured
 * — either snapshotted on the day, or aggregated live from rows that still
 * exist. Blending the two without saying so is what §1.1 forbids.
 *
 * Always false under `basis=net`, which reads the surviving rows themselves and
 * so has nothing to approximate.
 */
export const AdminTimeseriesPointSchema = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  value: z.number().nonnegative(),
  value_excluding_internal: z.number().nonnegative().nullable(),
  reconstructed: z.boolean(),
});
export type AdminTimeseriesPoint = z.infer<typeof AdminTimeseriesPointSchema>;

/**
 * How the ASN registry reads a network (AECI-624 / §7.6). **Our** coarse bucket,
 * derived from the upstream's own word — which travels beside it as `info_type`,
 * so a reader can see the claim and our reading of it separately.
 *
 * | value | means |
 * |---|---|
 * | `eyeball` | a network real people browse from — consumer ISPs, but also corporate, university, non-profit and government networks. Corroborates `is_bot: false` |
 * | `transit` | a tier-1 / wholesale carrier. Carries everyone, so it corroborates nothing either way — deliberately NOT folded into `eyeball`, because "we can't tell" and "it's a person" are different answers |
 * | `non_eyeball` | registered as something no residential subscriber sits behind: content/CDN, network services, route servers. **A suspicion, not a verdict** — Google and Netflix are `Content` too, so it means "not an eyeball network", never "hosting" |
 * | `unclassified` | the registry has a record but no usable type. Says nothing |
 *
 * The absence of an annotation entirely (`asn_registry: null`) is a *fifth*
 * state and a distinct one: the registry has never heard of this ASN. Roughly a
 * quarter of production traffic sits in `unclassified` + no-record combined, so
 * neither may be rendered as if it were a finding.
 */
export const AdminAsnNetworkClassSchema = z.enum([
  'eyeball',
  'transit',
  'non_eyeball',
  'unclassified',
]);
export type AdminAsnNetworkClass = z.infer<typeof AdminAsnNetworkClassSchema>;

/**
 * What the ASN registry says about one network — a **read-time annotation**, never
 * a stored verdict.
 *
 * This exists because `is_bot` cannot answer the question. That column is decided
 * once at ingest from a hand-curated list (`lib/bot-classification.ts`) whose
 * membership rule is deliberately strict, and the raw User-Agent is discarded
 * after hashing, so every revision of that list costs a one-way backfill. On
 * 2026-08-13 a five-request burst from three continents with rotating forged
 * referrers put three rows in the human bucket because one exit ASN
 * (FDCservers.net) is not on the list. Rather than widen the list — measured
 * against production, the free external lists are *narrower* than ours and would
 * have missed that ASN too — the panel annotates.
 *
 * So an annotation never contradicts `is_bot`; it stands beside it. `fetched_at`
 * travels on every one because an annotation from a registry that stopped
 * refreshing must be readable as stale rather than silently trusted (§9.8's
 * obligation to state a number's bias next to it, applied to a label).
 */
export const AdminAsnAnnotationSchema = z.object({
  asn: z.number().int().positive(),
  /** The upstream's verbatim classification (PeeringDB `info_type`, e.g.
   *  `"Content"`). Null when the record exists but carries no type. */
  info_type: z.string().nullable(),
  as_name: z.string().nullable(),
  network_class: AdminAsnNetworkClassSchema,
  /** Which feed this came from (`"peeringdb"`). */
  source: z.string().min(1),
  fetched_at: z.string().datetime(),
});
export type AdminAsnAnnotation = z.infer<typeof AdminAsnAnnotationSchema>;

/** Every day in the window appears in `points`, zero-filled — a chart should
 *  never have to infer a gap. */
export const AdminTimeseriesResponseSchema = z.object({
  metric: AdminMetricKeySchema,
  interval: z.enum(['day']),
  /** Echoed so a caller can never mistake which reading it received — the two
   *  differ by an order of magnitude on `catalog.claims_created`. */
  basis: AdminMetricBasisSchema,
  window: AdminWindowSchema,
  generated_at: z.string().datetime(),
  source: AdminMetricSourceSchema,
  notes: z.array(AdminNoteSchema),
  internal_filter: AdminInternalFilterSchema,
  points: z.array(AdminTimeseriesPointSchema),
  total: AdminCountSchema,
});
export type AdminTimeseriesResponse = z.infer<typeof AdminTimeseriesResponseSchema>;

// ─── GET /api/admin/traffic/breakdown ────────────────────────────────────────

export const AdminBreakdownDimensionSchema = z.enum([
  'source',
  'country',
  'path',
  'product',
  'bot',
  /** Group by `cf_asn` (AECI-624). The aggregate counterpart to the Activity
   *  feed's per-row ASN annotation: it answers "which networks is my traffic
   *  actually coming from", which is the question `dimension=country` only
   *  approximates. Each group carries its `asn_registry` annotation. */
  'asn',
]);
export type AdminBreakdownDimension = z.infer<typeof AdminBreakdownDimensionSchema>;

/**
 * Which population to group. Default `human` matches §5.2's filter default.
 * `dimension=bot` forces `bot` regardless — grouping human rows by `bot_name`
 * would return one empty bucket.
 */
export const AdminTrafficPopulationSchema = z.enum(['human', 'bot', 'all']);
export type AdminTrafficPopulation = z.infer<typeof AdminTrafficPopulationSchema>;

/** Extends `PageQuerySchema` so the list shape matches `/api/admin/requests`
 *  (§6). Pagination is over GROUPS, not rows. */
export const AdminTrafficBreakdownQuerySchema = PageQuerySchema.extend({
  dimension: AdminBreakdownDimensionSchema,
  from: utcDate,
  to: utcDate,
  traffic: AdminTrafficPopulationSchema.default('human'),
  exclude_internal: z
    .enum(['0', '1'])
    .default('0')
    .transform((v) => v === '1'),
});
export type AdminTrafficBreakdownQuery = z.infer<typeof AdminTrafficBreakdownQuerySchema>;

/**
 * One group. `key` is the raw grouped column value and is **null for the
 * unattributed bucket** (a NULL `referrer_source` / `cf_country`), which is
 * surfaced rather than dropped so the page reconciles against `window_total`.
 * `ref` is hydrated only for `dimension=product`.
 */
export const AdminBreakdownRowSchema = z.object({
  key: z.string().nullable(),
  label: z.string().min(1),
  ref: LinkRefSchema.nullable(),
  views: z.number().int().nonnegative(),
  views_excluding_internal: z.number().int().nonnegative().nullable(),
  /** Populated only for `dimension=asn`, and only when the registry has a record
   *  for that network (AECI-624 / §7.6). Null on every other dimension and on an
   *  unknown ASN — the two are indistinguishable here by design, because the
   *  dimension already tells the reader which case applies. */
  asn_registry: AdminAsnAnnotationSchema.nullable().default(null),
});
export type AdminBreakdownRow = z.infer<typeof AdminBreakdownRowSchema>;

/**
 * `data` / `page` / `perPage` / `total` are the standard paginated envelope —
 * `total` is the number of distinct GROUPS. `window_total` is the total view
 * count in the window for the selected population, so a row's share is
 * computable without a second request.
 */
export const AdminTrafficBreakdownResponseSchema = paginatedResponseSchema(
  AdminBreakdownRowSchema,
).extend({
  dimension: AdminBreakdownDimensionSchema,
  traffic: AdminTrafficPopulationSchema,
  window: AdminWindowSchema,
  generated_at: z.string().datetime(),
  source: AdminMetricSourceSchema,
  notes: z.array(AdminNoteSchema),
  internal_filter: AdminInternalFilterSchema,
  window_total: AdminCountSchema,
});
export type AdminTrafficBreakdownResponse = z.infer<typeof AdminTrafficBreakdownResponseSchema>;

// ─── GET /api/admin/system (AECI-580 / P1.6) ─────────────────────────────────

/**
 * The §5.6 bundle: deploy identity, cron liveness, the data-quality checks,
 * Algolia state, and D1 size + row counts — "effectively the daily procedure in
 * `POST_LAUNCH_MONITORING.md` turned into one screen".
 *
 * ─── Why so much of this is nullable ─────────────────────────────────────────
 *
 * Two different reasons, and the UI must not conflate them:
 *
 * **1. Deferred by cost.** `algolia.drift` is `null` on the default response and
 * filled by `?recompute=1`, exactly as on `/overview` — drift costs three Algolia
 * queries, which should not ride a dashboard poll. `data_quality` was null for
 * the same reason (its suite HTTP-probes a sample of logo URLs) until AECI-583
 * gave it somewhere to be read from: the default now replays the 04:00 run's
 * stored result, tagged `source: 'job_runs'` with its own `computed_at`, and the
 * recompute is the refresh. Still a pure read either way: §13 **D8** draws the
 * line at side effects, not manual-ness, so this writes nothing, sends nothing,
 * and carries no `audit_log` obligation.
 *
 * **2. Genuinely unrecorded.** Still the reason for a null, but a much narrower
 * one since AECI-583: a cron that has not run since run recording shipped has no
 * `job_runs` row, and D1 size is unknowable on some engines.
 * {@link AdminCronRunSchema}'s `source` discriminator, its `run_state`
 * companion, and the nullability throughout exist so the UI renders those as
 * *unknown* or *in flight* rather than as a passing check. A status screen that
 * reports "fine" because it has no data is worse than one that reports nothing.
 */

/**
 * The twenty-four cron jobs in `apps/api/src/scheduled.ts`, as a closed vocabulary.
 * These are the ids `job_runs.job` carries (§7.2), so AECI-583 persists against
 * these strings rather than inventing a second naming. `metrics-snapshot` is the
 * ninth, added with the §7.1 snapshot cron (AECI-581); `retention-prune` is the
 * tenth, added with the §7.4 pruning cron (AECI-584); `attestation-notify` is the
 * eleventh, the Stage 2 §7 detector sweep (AECI-302), which met this vocabulary at
 * the AECI-619 reconciliation — it is queue-backed and writes D1, so it belongs on
 * the System screen's liveness table like every other cron. `entitlement-expiry`
 * is the twelfth, the Stage 2 term-expiry warning sweep (AECI-613 /
 * `STAGE_2_PAID_TIERS_SPEC.md` §7). Since AECI-1404 it first ends passed terms
 * (`lib/license-lapse.ts`), then warns, so its liveness row is the only evidence an
 * operator has that lapses and renewal notices are still happening.
 * `asn-registry` is the thirteenth and the only WEEKLY one, added with the §7.6
 * read-time ASN classification (AECI-624); it met this vocabulary at the AECI-750
 * reconcile. A weekly series needs a >=2-week absence window — see the liveness
 * registry in `observability/posthog/project-config.json`. `indexnow-drain` is the
 * fourteenth, added with AECI-826: it drains the `indexnow_queue` buffer that the
 * promote hook now writes instead of submitting, so a burst of promotes produces
 * one IndexNow request rather than one per promote. It ran every 20 minutes until
 * AECI-1136 made it daily at 00:05 UTC, highest tier first. Since AECI-1476 it only
 * expires and counts: a GitHub Actions runner makes the request, and the runner is
 * not a cron, so it has no id here.
 *
 * `claim-stale-check` is the fifteenth (AECI-862): every six hours it asks Linear
 * whether the claim tickets older than 24 hours have been started, and escalates
 * the ones that have not. It is the only cron here that reads a third-party API
 * for a BUSINESS-response signal rather than a system-health one.
 *
 * `protest-reply-reminder` is the sixteenth (AECI-1205): daily at 12:00 UTC it emails
 * the owner's seats of every open protest with no reply whose 14-day deadline falls
 * in the next three days (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11b.12.10).
 *
 * `vendor-snapshot` is the seventeenth (AECI-1210): daily at 00:30 UTC it writes one
 * `vendor_activity_daily` row per activated vendor for the prior UTC day. It is
 * queue-backed and sends nothing.
 *
 * `gsc-inspect` is the eighteenth (AECI-1236): daily at 13:00 UTC it asks Google's
 * URL Inspection API about the re-crawl worklist, closes the rows Google already
 * re-crawled since their last change, and tags the rest. It is queue-backed and
 * chained, because one run outlives a single consumer invocation.
 *
 * `claim-owner-fallback` is the nineteenth (AECI-1368): daily at 14:00 UTC it hands
 * to AECi every claim that was routed to a company's owners 7 days ago and that they
 * have not decided, with one audit row per claim and one operator digest
 * (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11a.10). It reads D1 only.
 *
 * `request-confirmation-expiry` is the twentieth (AECI-1435): daily at 14:30 UTC it
 * deletes the pending claim and listing confirmations past their 7-day link, with one
 * summary audit row (ADR 0043). It sends nothing.
 * `traffic-classify` is the twenty-first (AECI-1345): daily at 00:45 UTC it classifies
 * every `page_views` row of the prior UTC day and stores one
 * `page_view_classifications` row per view for the current classifier version
 * (`ADMIN_PANEL_SPEC.md` §13 D19 Phase 2). It is queue-backed and sends nothing.
 *
 * `stripe-reconcile` is the twenty-third (AECI-1503): daily at 01:15 UTC it syncs
 * every Stripe subscription onto its licenses, the backstop for a missed Stripe
 * webhook, and emails `SUPPORT_EMAIL` when that changed anything
 * (`STAGE_2_PAID_TIERS_SPEC.md` §7.6 point 2). It is queue-backed.
 *
 * `vendor-claim-nudge` is the twenty-fourth (AECI-1305): daily at 15:00 UTC it sends the
 * one-time `vendor-claim-nudge` marketing email to `software_vendor` accounts that hold
 * no claim (`ACCOUNT_ONBOARDING_SPEC.md` §1.1). It is queue-backed.
 *
 * `brand-asset-removal` is the twenty-fifth (AECI-1618): daily at 16:00 UTC it removes the
 * vendor-set logos of companies whose claim ended (`STAGE_2_5_SPEC.md` §11). It is
 * queue-backed.
 *
 * `acceptance-evidence-removal` is the twenty-sixth (AECI-1636): daily at 17:00 UTC it
 * nulls the IP address and browser on agreement acceptances older than 90 days
 * (`DATABASE_SCHEMA.md` §8.6d). It is queue-backed, on the brand assets queue.
 *
 * `plan-snapshot` is the twenty-seventh (AECI-1621): every 15 minutes at minute 11 it
 * writes the due plan-change ranking snapshots to R2 (ADR 0056). It is queue-backed, on
 * the reconcile queue.
 *
 * `acceptance-chain` is the twenty-eighth (AECI-1680): daily at 18:00 UTC it writes the
 * fingerprints of the agreement acceptance and license grant rows that changed to R2,
 * hash-chained to the previous night, and asks DigiCert for an RFC 3161 timestamp
 * (ADR 0057). It is queue-backed, on the reconcile queue.
 *
 * `legal-retention-prune` is the twenty-ninth job (AECI-1638) and adds no trigger: the
 * 03:00 `retention-prune` tick enqueues it on the reconcile queue. It deletes `audit_log`
 * rows older than four years and acceptance and grant records past their retention, and
 * an open litigation hold stops it (ADR 0058).
 *
 * `search-ingest` is the thirtieth (AECI-820): weekly, Sundays at 22:00 UTC, it pulls
 * Search Console's Search Analytics and Sitemaps figures into `metrics_daily` under the
 * `SEARCH_INGEST_METRIC_KEYS`. It is queue-backed, on the reconcile queue, and is the
 * second weekly cron after `asn-registry`.
 *
 * `legal-first-effective-notice` is the thirty-first job (AECI-1870) and adds no trigger:
 * the 12:00 `protest-reply-reminder` tick runs it too. It queues the day-of notice when a
 * document's first in-force version took effect in the last 7 days, and stamps
 * `legal_versions.first_effective_notice_enqueued_at`. It is queue-less and inline, and
 * the legal notice queue's consumer sends.
 *
 * `search-console-pages` is the thirty-fourth (AECI-936) and adds no trigger: the
 * Sunday 22:00 `search-ingest` tick enqueues it beside that job. It pulls Google's
 * per-page Search Analytics into the `search_console_*` tables and backfills their
 * history in chained messages on the reconcile queue.
 */
export const AdminCronJobSchema = z.enum([
  'metrics-snapshot', // 15 0 * * *
  'retention-prune', // 0 3 * * *
  'data-quality', // 0 4 * * *
  'analytics-digest', // 0 5 * * *
  'moderation-snapshot', // 0 6 * * *
  'home-stats', // 0 7 * * *
  'algolia-sync', // 0 8 * * *
  'algolia-drift', // 0 9 * * *
  'request-reconcile', // */15 * * * *
  'waf-poll', // 0 * * * *
  'attestation-notify', // 0 10 * * *
  'entitlement-expiry', // 0 11 * * *
  'asn-registry', // 0 2 * * 2  (weekly; CF day-of-week is 1=Sunday, so 2 = Monday)
  'query-cost', // 30 2 * * 2  (weekly, Mondays; AECI-2635, was AECI-2264's d1-insights)
  'link-check', // 45 2 * * 3  (weekly, Tuesdays; AECI-1060)
  'indexnow-drain', // 5 0 * * *  (daily since AECI-1136; was */20)
  'claim-stale-check', // 25 */6 * * *
  'protest-reply-reminder', // 0 12 * * *
  'vendor-snapshot', // 30 0 * * *
  'gsc-inspect', // 0 13 * * *
  'claim-owner-fallback', // 0 14 * * *
  'request-confirmation-expiry', // 30 14 * * *
  'traffic-classify', // 45 0 * * *
  'stripe-reconcile', // 15 1 * * *
  'sitemap-rebuild', // 7-59/15 * * * *
  'vendor-claim-nudge', // 0 15 * * *
  'brand-asset-removal', // 0 16 * * *
  'acceptance-evidence-removal', // 0 17 * * *
  'plan-snapshot', // 11-59/15 * * * *
  'acceptance-chain', // 0 18 * * *
  'legal-retention-prune', // 0 3 * * *  (enqueued by the retention-prune tick)
  'search-ingest', // 0 22 * * 1  (weekly; CF day-of-week is 1=Sunday, so Sundays)
  'legal-first-effective-notice', // 0 12 * * *  (run by the protest-reply-reminder tick)
  'search-console-pages', // 0 22 * * 1  (enqueued by the search-ingest tick)
]);
export type AdminCronJob = z.infer<typeof AdminCronJobSchema>;

/**
 * Where a cron row's last-run information came from — the field that stops the
 * screen lying.
 *
 * | value | means |
 * |---|---|
 * | `job_runs` | read from the §7.2 table — the normal case since AECI-583. The row the cron wrote on entry and completed on exit |
 * | `derived` | inferred from a D1 side effect the job leaves behind (`derived_from` names it). Proves the job RAN; says nothing about whether it SUCCEEDED, so `last_outcome` stays null. Now only the fallback for a job that has not run since run recording shipped |
 * | `unknown` | no record exists anywhere in D1. The UI renders "Unknown", never a tick |
 */
export const AdminCronRunSourceSchema = z.enum(['job_runs', 'derived', 'unknown']);
export type AdminCronRunSource = z.infer<typeof AdminCronRunSourceSchema>;

/**
 * Whether the `job_runs` row this liveness came from is finished.
 *
 * `in_flight` means the row has a `started_at` and no `finished_at` — the run is
 * either genuinely mid-flight, or the isolate was reclaimed and never completed
 * it. Deliberately NOT folded into `last_outcome`: that field mirrors the stored
 * `job_runs.outcome` column, and inventing a `'running'` wire value with no
 * storage counterpart would have the API assert an outcome for a run that has
 * none. Equally deliberately NOT left implicit — `source: 'job_runs'` with a null
 * `last_outcome` is also what a finished row with an unrecognized stored outcome
 * produces, so the UI must not have to infer the difference.
 *
 * There is no `stalled` member: classifying stalled needs a per-job threshold —
 * the quarter-hourly reconcile is late at 30 minutes, a daily job at six hours.
 * The UI renders "In flight since {stamp}", which is self-evidently stale when
 * the stamp is days old, and Datadog's no-data monitors remain the alerting
 * authority for "a job stopped finishing".
 *
 * Null on `derived` and `unknown` rows — the question does not apply.
 */
export const AdminCronRunStateSchema = z.enum(['complete', 'in_flight']);
export type AdminCronRunState = z.infer<typeof AdminCronRunStateSchema>;

/**
 * One cron's liveness row. All fourteen are ALWAYS present — a job missing from the
 * array would read as "not configured", which is a different and wrong claim
 * from "we have no record of its last run".
 */
export const AdminCronRunSchema = z.object({
  job: AdminCronJobSchema,
  /** The 5-field cron expression, byte-equal to `wrangler.jsonc`'s
   *  `triggers.crons` entry (the handler imports the same constants
   *  `scheduled.ts` declares, so the two cannot desync). */
  schedule: z.string().min(1),
  source: AdminCronRunSourceSchema,
  last_run_at: z.string().datetime().nullable(),
  /** The stored `job_runs.outcome`. Null on a `derived` row (a side-effect
   *  timestamp attests to the run, not to its outcome), on an `unknown` row, and
   *  — structurally — on any row whose `run_state` is `in_flight`: an unfinished
   *  run can never report an outcome, whatever happens to be stored. */
  last_outcome: z.enum(['ok', 'failed', 'skipped']).nullable(),
  /** `finished_at − started_at`. Null while in flight and on non-`job_runs` rows. */
  duration_ms: z.number().int().nonnegative().nullable(),
  run_state: AdminCronRunStateSchema.nullable(),
  /** The D1 artifact `source: 'derived'` was read from, e.g.
   *  `stats_cache.computed_at`. Null otherwise — surfaced so the UI can qualify
   *  the timestamp instead of presenting an inference as a record. */
  derived_from: z.string().nullable(),
});
export type AdminCronRun = z.infer<typeof AdminCronRunSchema>;

/**
 * The incremental Algolia sync's watermark (`stats_cache['algolia_sync_watermark']`
 * — `apps/api/src/lib/algolia-sync.ts`). `computed_at` is the row's own stamp,
 * i.e. the last time the sync advanced the fence; `entities` is the per-entity
 * ISO cursor. A never-run sync has no row at all → the whole object is null, not
 * a fabricated epoch.
 */
export const AdminAlgoliaWatermarkSchema = z.object({
  computed_at: z.string().datetime().nullable(),
  entities: z.array(
    z.object({
      entity: z.string().min(1),
      watermark: z.string().nullable(),
    }),
  ),
});
export type AdminAlgoliaWatermark = z.infer<typeof AdminAlgoliaWatermarkSchema>;

/** One index's orphan-sweep outcome — the wire form of `EntityOrphanResult`
 *  (`apps/api/src/lib/algolia-orphans.ts`), minus its `orphanIds` (an unbounded
 *  id list the sweep logs to Datadog; the counts are what an operator acts on). */
export const AdminOrphanSweepIndexSchema = z.object({
  entity: z.string().min(1),
  index_name: z.string().min(1),
  index_count: z.number().int().nonnegative(),
  promoted_count: z.number().int().nonnegative(),
  /** Objects in the index with no promoted D1 row (`index − D1`). */
  orphans: z.number().int().nonnegative(),
  /** Actually removed — 0 when the safety cap refused, or on a delete error. */
  deleted: z.number().int().nonnegative(),
  /** The cap refused this pass; `orphans` is the backlog. Re-run the CLI with
   *  `--force` (see `docs/runbooks/alerts.md`). */
  skipped_by_safety_cap: z.boolean(),
  ok: z.boolean(),
  error: z.string().optional(),
});
export type AdminOrphanSweepIndex = z.infer<typeof AdminOrphanSweepIndexSchema>;

/**
 * The last 09:00 drift cron's orphan sweep, read from that run's
 * `job_runs.detail` (§7.2 / AECI-583).
 *
 * `ok` is false when any index errored — the sweep still ran and its counts are
 * real, which is why it is a field rather than the reason the whole object is
 * null. Null means **no record**: no completed drift run has stored a sweep (a
 * fresh environment, or a tier where the cron skips for want of Algolia
 * credentials). Null is never "clean".
 */
export const AdminOrphanSweepStatusSchema = z.object({
  /** The storing run's `finished_at`. */
  ran_at: z.string().datetime().nullable(),
  ok: z.boolean(),
  total_orphans: z.number().int().nonnegative(),
  total_deleted: z.number().int().nonnegative(),
  /** How many indexes the safety cap refused — the `--force` signal. */
  capped: z.number().int().nonnegative(),
  indexes: z.array(AdminOrphanSweepIndexSchema),
});
export type AdminOrphanSweepStatus = z.infer<typeof AdminOrphanSweepStatusSchema>;

/**
 * Algolia state. `drift` is null unless `?recompute=1` (cost).
 *
 * `orphan_sweep` used to be null **always**, because the sweep runs inside the
 * 09:00 drift cron and reported only to Datadog. AECI-583 persists it in that
 * run's `job_runs.detail`, so the reserved slot is now filled and the
 * `orphan_sweep_not_persisted` note is no longer emitted. It is still nullable —
 * for "no completed run has stored one", which is a different claim from "the
 * sweep found nothing".
 */
export const AdminAlgoliaStatusSchema = z.object({
  watermark: AdminAlgoliaWatermarkSchema.nullable(),
  drift: AdminAlgoliaDriftStatusSchema.nullable(),
  orphan_sweep: AdminOrphanSweepStatusSchema.nullable(),
});
export type AdminAlgoliaStatus = z.infer<typeof AdminAlgoliaStatusSchema>;

/**
 * `estimated: true` marks a `rows` figure read from the Postgres planner's
 * `pg_class.reltuples` rather than counted (AECI-1484, AECI-2635): `page_views` and
 * `audit_log` on the default load. It is the count as of the last `ANALYZE` or
 * autovacuum, neither an upper nor a lower bound, and 0 for a table never analyzed.
 * Absent means counted. `?recompute=1` counts every table, so no row carries it there.
 */
export const AdminTableCountSchema = z.object({
  table: z.string().min(1),
  rows: z.number().int().nonnegative(),
  estimated: z.literal(true).optional(),
});
export type AdminTableCount = z.infer<typeof AdminTableCountSchema>;

/**
 * Database footprint. `tables` is every table the Drizzle schema declares
 * (`SCHEMA_TABLE_NAMES`, AECI-2614), name-ordered. A table added by a migration
 * appears once the schema declares it.
 *
 * `size_bytes` is `pg_database_size(current_database())` on Postgres (AECI-2635): every
 * table, index and TOAST relation. Null when that read fails. Null renders as "unknown";
 * it is never approximated from the row counts.
 */
export const AdminDatabaseStatusSchema = z.object({
  size_bytes: z.number().int().nonnegative().nullable(),
  tables: z.array(AdminTableCountSchema),
});
export type AdminDatabaseStatus = z.infer<typeof AdminDatabaseStatusSchema>;

/**
 * `?recompute=1` (§13 **D8**) re-runs the §23.1 checks and the drift count
 * live. Pure read — it writes nothing, sends no email, and carries no
 * `audit_log` obligation, which is what keeps §6's "all endpoints are GET,
 * read-only" unconditionally true. The side-effecting
 * `POST /api/admin/jobs/:job/run` stays deferred; do not add one.
 */
export const AdminSystemQuerySchema = z.object({
  recompute: z
    .enum(['0', '1'])
    .default('0')
    .transform((v) => v === '1'),
});
export type AdminSystemQuery = z.infer<typeof AdminSystemQuerySchema>;

export const AdminSystemResponseSchema = z.object({
  generated_at: z.string().datetime(),
  source: AdminMetricSourceSchema,
  /** True when `?recompute=1` was passed and the expensive items ran. */
  recomputed: z.boolean(),
  notes: z.array(AdminNoteSchema),
  /** The API Worker's build metadata. The SSR Worker's comes from `/_version`,
   *  which the UI fetches alongside this and compares — see
   *  {@link AdminVersionStatusSchema}. */
  version: AdminVersionStatusSchema,
  /** All fourteen, always. */
  crons: z.array(AdminCronRunSchema),
  /** The last stored 04:00 run by default, or the live result under
   *  `?recompute=1` — `source` says which. Null only when nothing has been stored
   *  yet, or when the stored payload was unreadable (`stored_result_unreadable`). */
  data_quality: AdminDataQualityStatusSchema.nullable(),
  algolia: AdminAlgoliaStatusSchema,
  database: AdminDatabaseStatusSchema,
  /** `MAX(stats_cache.computed_at)` over the `home.*` keys — the same freshness figure the §5.1 status
   *  strip reports, from the same helper, so the two screens agree. */
  stats_freshness: AdminStatsFreshnessSchema,
  /** How fresh, how large, and how far-reaching the §7.6 ASN registry is. The
   *  Activity screen's annotations are only as good as this row. */
  asn_registry: AdminAsnRegistryStatusSchema,
});
export type AdminSystemResponse = z.infer<typeof AdminSystemResponseSchema>;

// ─── GET /api/admin/catalog/coverage (AECI-579 / P1.5) ───────────────────────

/**
 * The §5.5 catalog readout: coverage gaps, the promotion funnel, the
 * `research_status` distribution, taxonomy usage per facet, and the Stage 1.5
 * claim/attestation spine.
 *
 * ─── Three shapes carry the design ───────────────────────────────────────────
 *
 * **1. No `window`.** Unlike the three P1.1 endpoints, coverage is a snapshot of
 * *current state*, not an aggregate over a time range — "how many products have
 * no logo" has no window. Attaching one would be exactly the false precision
 * §1.1 forbids. `generated_at` / `source` / `notes` carry over unchanged; the
 * time-series half of §5.5 ("counts over time", "additions per day") is served by
 * `GET /api/admin/metrics/timeseries` with the `catalog.*` metric keys, which
 * already carries `catalog_series_is_additions_only`. There is one implementation
 * of that series and it is not here.
 *
 * **2. The count is the truth; the sample is the starting point.** Every gap
 * reports an EXACT `total` alongside a capped `sample`. `universe` travels with
 * it so the UI can render "171 of 171" — and 171-of-171 is a worklist, not an
 * error state. `?sample=0` returns counts only.
 *
 * **3. Degeneracy is reported, not hidden.** `promoted_cohort_only` is DERIVED
 * from the rows (every product reads `promoted`), never hardcoded, so it
 * self-retires the day a genuine un-promote path lands. §13 D6 explains why it is
 * true today: promote is D1's only INSERT path into `products` and sets
 * `'promoted'` on both branches, nothing ever writes `'ready'`/`'pending'`, and
 * retraction hard-deletes (`lib/retract-product.ts`). The pre-promotion funnel
 * lives in the review app.
 */

/** Max sample rows a caller may request per gap list. Beyond this the list stops
 *  being a starting point and starts being a data export — which is the review
 *  app's job, not the console's. */
export const ADMIN_COVERAGE_MAX_SAMPLE = 50;

/** Default sample size, matching `SAMPLE_LIMIT` in `apps/api/src/lib/data-quality.ts`
 *  so the screen and the 04:00 data-quality email show the same depth. */
export const ADMIN_COVERAGE_DEFAULT_SAMPLE = 10;

export const AdminCatalogCoverageQuerySchema = z.object({
  /** Rows returned per gap list. `0` returns exact counts with empty samples —
   *  the cheap mode for a summary strip. */
  sample: z.coerce
    .number()
    .int()
    .min(0)
    .max(ADMIN_COVERAGE_MAX_SAMPLE)
    .default(ADMIN_COVERAGE_DEFAULT_SAMPLE),
});
export type AdminCatalogCoverageQuery = z.infer<typeof AdminCatalogCoverageQuerySchema>;

/** Live catalog totals, as of the request. */
export const AdminCatalogTotalsSchema = z.object({
  products: z.number().int().nonnegative(),
  integrations: z.number().int().nonnegative(),
  vendors: z.number().int().nonnegative(),
  claims: z.number().int().nonnegative(),
  attestations: z.number().int().nonnegative(),
});
export type AdminCatalogTotals = z.infer<typeof AdminCatalogTotalsSchema>;

/**
 * The gap vocabulary. Each is a `products` predicate an operator can act on.
 *
 * | key | predicate |
 * |---|---|
 * | `products_without_vendor` | no `product_vendors` row (same predicate as the `products_without_vendor` data-quality check) |
 * | `products_without_logo` | `logo_url IS NULL` — 171 of 171 in the §14.2 census; vendors do carry logos |
 * | `products_without_description` | `description IS NULL` or blank after trim |
 * | `products_without_api_docs` | `api_docs_url IS NULL` — the URL is the actionable artifact |
 * | `products_without_category` / `_audience` / `_phase` | no row in the matching join table |
 * | `products_without_trade` | no `product_trades` row. **Read this one with `trade_facet_sparse_by_design`**: the join is sparse by design (`TRADES_VOCABULARY.md` §1.1), so a horizontal platform carrying zero rows is correct, not a defect. |
 */
export const AdminCoverageGapKeySchema = z.enum([
  'products_without_vendor',
  'products_without_logo',
  'products_without_description',
  'products_without_api_docs',
  'products_without_category',
  'products_without_audience',
  'products_without_phase',
  'products_without_trade',
]);
export type AdminCoverageGapKey = z.infer<typeof AdminCoverageGapKeySchema>;

/**
 * One gap. `total` is exact; `sample` is capped at the request's `sample` value
 * and ordered by name so the list is stable between requests. `ref` rows link to
 * the AECi product page — D1 stores no curation-tool key (ADR 0021: "AECi does
 * not store your curation record IDs"), so a per-row deep link into the review
 * app is not constructible from this data.
 */
export const AdminCoverageGapSchema = z.object({
  key: AdminCoverageGapKeySchema,
  /** EXACT count of affected products. */
  total: z.number().int().nonnegative(),
  /** Total products, so a share ("171 of 171") is computable without a second read. */
  universe: z.number().int().nonnegative(),
  sample: z.array(LinkRefSchema),
  /** `total > sample.length` — true whenever the list is a window onto more work. */
  sample_truncated: z.boolean(),
});
export type AdminCoverageGap = z.infer<typeof AdminCoverageGapSchema>;

/** The five `products.promotion_status` values the CHECK constraint admits. */
export const AdminPromotionStatusSchema = z.enum([
  'pending',
  'ready',
  'promoted',
  'retracted',
  'rejected',
]);
export type AdminPromotionStatus = z.infer<typeof AdminPromotionStatusSchema>;

/**
 * The §5.5 funnel. `stages` is zero-filled across all five statuses in pipeline
 * order, so an absent status renders as 0 rather than vanishing.
 */
export const AdminPromotionFunnelSchema = z.object({
  stages: z.array(
    z.object({
      status: AdminPromotionStatusSchema,
      count: z.number().int().nonnegative(),
    }),
  ),
  total: z.number().int().nonnegative(),
  /**
   * DERIVED: there is at least one product and every one reads `promoted`. When
   * true the response also carries `funnel_is_promoted_cohort_only`, and the UI
   * must say so — a 171/0/0/0/0 funnel with no explanation reads as a bug.
   */
  promoted_cohort_only: z.boolean(),
});
export type AdminPromotionFunnel = z.infer<typeof AdminPromotionFunnelSchema>;

/** The four `products.research_status` values the CHECK constraint admits. */
export const AdminResearchStatusSchema = z.enum(['pending', 'in_progress', 'done', 'blocked']);
export type AdminResearchStatus = z.infer<typeof AdminResearchStatusSchema>;

/** `research_status` distribution, zero-filled across all four values. */
export const AdminResearchStatusCountSchema = z.object({
  status: AdminResearchStatusSchema,
  count: z.number().int().nonnegative(),
});
export type AdminResearchStatusCount = z.infer<typeof AdminResearchStatusCountSchema>;

export const AdminTaxonomyFacetSchema = z.enum([
  'category',
  'audience',
  'phase',
  'trade',
  'data_object',
]);
export type AdminTaxonomyFacet = z.infer<typeof AdminTaxonomyFacetSchema>;

/** One term and how much of the catalog uses it. `published` is non-null only for
 *  `trade`, where `TRADE_PUBLISH_MIN_PRODUCTS` gates the term's own SEO page. */
export const AdminTaxonomyTermUsageSchema = z.object({
  id: z.string().uuid(),
  slug: z.string().min(1),
  name: z.string().min(1),
  count: z.number().int().nonnegative(),
  published: z.boolean().nullable(),
});
export type AdminTaxonomyTermUsage = z.infer<typeof AdminTaxonomyTermUsageSchema>;

/**
 * Usage for one facet. Terms come back **uncapped** — the five vocabularies total
 * ~122 terms, so paging would be ceremony.
 *
 * `counts_what` exists because `data_object` is not like its four siblings: data
 * objects are referenced by **claims**, not by products, so its `count` is a claim
 * count. Saying so on the wire is cheaper than a UI that has to remember.
 */
export const AdminTaxonomyFacetUsageSchema = z.object({
  facet: AdminTaxonomyFacetSchema,
  counts_what: z.enum(['products', 'claims']),
  terms_total: z.number().int().nonnegative(),
  /** Terms with `count > 0`. */
  terms_used: z.number().int().nonnegative(),
  /** `TRADE_PUBLISH_MIN_PRODUCTS`, or null for the facets that have no gate. */
  publish_floor: z.number().int().positive().nullable(),
  /** Terms clearing the floor, or null for the facets that have no gate. */
  terms_published: z.number().int().nonnegative().nullable(),
  terms: z.array(AdminTaxonomyTermUsageSchema),
});
export type AdminTaxonomyFacetUsage = z.infer<typeof AdminTaxonomyFacetUsageSchema>;

/** An integration in a sample list. `name` is nullable in the schema, so the
 *  endpoints of the pair travel too — they are what the pair URL is built from
 *  (`/products/:contextSlug/integrations/:otherSlug`). */
export const AdminIntegrationRefSchema = z.object({
  id: z.string().uuid(),
  name: z.string().nullable(),
  source_product: LinkRefSchema,
  target_product: LinkRefSchema,
});
export type AdminIntegrationRef = z.infer<typeof AdminIntegrationRefSchema>;

/**
 * The Stage 1.5 claim/attestation spine (§5.5). 915 claims backed by 915
 * attestations in the §14.2 census — the interesting numbers are the zeros:
 * integrations carrying no claim at all, and claims carrying no ACTIVE
 * attestation (`retracted_at IS NULL`, matching `attestations_active_idx`, whose
 * predicate moved onto that column in AECI-603). Not `deprecated_at` — that is a
 * version stamp (`STAGE_1_5_SPEC.md` §3.3), so a vendor recording which release
 * deprecated a flow must not drop their live assertion out of the count.
 */
export const AdminClaimCoverageSchema = z.object({
  integrations_total: z.number().int().nonnegative(),
  integrations_with_claims: z.number().int().nonnegative(),
  integrations_without_claims: z.number().int().nonnegative(),
  claims_total: z.number().int().nonnegative(),
  claims_with_active_attestation: z.number().int().nonnegative(),
  claims_without_active_attestation: z.number().int().nonnegative(),
  attestations_total: z.number().int().nonnegative(),
  /** Capped sample of integrations with zero claims — the actionable half. */
  integrations_without_claims_sample: z.array(AdminIntegrationRefSchema),
  integrations_without_claims_sample_truncated: z.boolean(),
});
export type AdminClaimCoverage = z.infer<typeof AdminClaimCoverageSchema>;

export const AdminCatalogCoverageResponseSchema = z.object({
  generated_at: z.string().datetime(),
  source: AdminMetricSourceSchema,
  notes: z.array(AdminNoteSchema),
  /** The `sample` actually applied, echoed so the UI can label a truncated list. */
  sample_limit: z.number().int().nonnegative(),
  totals: AdminCatalogTotalsSchema,
  funnel: AdminPromotionFunnelSchema,
  research_status: z.array(AdminResearchStatusCountSchema),
  gaps: z.array(AdminCoverageGapSchema),
  taxonomy: z.array(AdminTaxonomyFacetUsageSchema),
  claim_coverage: AdminClaimCoverageSchema,
});
export type AdminCatalogCoverageResponse = z.infer<typeof AdminCatalogCoverageResponseSchema>;

// ─── GET /api/admin/page-views ───────────────────────────────────────────────

/**
 * Filter sentinel meaning "this column IS NULL".
 *
 * The breakdown endpoint surfaces NULL groups as their own bucket (`key: null`)
 * rather than dropping them, because dropping them is how a source breakdown
 * quietly starts claiming attribution it does not have. The feed's `source` and
 * `country` filters need a way to *select* that bucket, and a query string cannot
 * carry a null — hence a sentinel rather than a second boolean parameter.
 *
 * It is deliberately not a value either column can legitimately hold:
 * `referrer_source` comes from `lib/referrer-classification.ts`'s closed label
 * table and `cf_country` is a two-character Cloudflare code.
 */
export const ADMIN_PAGE_VIEW_NULL_FILTER = '__none__';

/**
 * The §5.2 Activity feed's filters. `from` / `to` are UTC calendar dates, both
 * inclusive, and are **required** — the same contract as
 * {@link AdminTrafficBreakdownQuerySchema}, so the two page_views endpoints
 * cannot disagree about what window they are describing.
 *
 * `traffic` defaults to `human`, matching §5.2's stated filter default.
 *
 * Note what is NOT here: the `/admin/*` + `/account` exclusion. That is §13
 * **D12**'s read-side floor, applied *beneath* these filters and not settable by
 * a caller, so no combination of query parameters can surface an operator row.
 */
export const AdminPageViewsQuerySchema = PageQuerySchema.extend({
  from: utcDate,
  to: utcDate,
  traffic: AdminTrafficPopulationSchema.default('human'),
  /** Exact `referrer_source` match, or {@link ADMIN_PAGE_VIEW_NULL_FILTER}. */
  source: z.string().min(1).max(64).optional(),
  /** Exact `cf_country` match, or {@link ADMIN_PAGE_VIEW_NULL_FILTER}. */
  country: z.string().min(1).max(8).optional(),
  /** Substring match on `path`. `%` and `_` are escaped server-side, so operator
   *  input is matched literally rather than as a LIKE pattern. */
  path_contains: z.string().min(1).max(200).optional(),
  /**
   * Exact `writer_provenance` match (`ssr-arrival` / `browser-spa`), or
   * {@link ADMIN_PAGE_VIEW_NULL_FILTER} for the rows that carry none (AECI-871).
   *
   * Typed as a bounded string rather than a `z.enum` on purpose, so the sentinel
   * and the two writers ride one parameter — the same shape `source` uses, and the
   * same reason: a query string cannot carry a null. Deliberately unvalidated
   * against the writer vocabulary, so an unknown value returns an empty page rather
   * than a `400`; a filter is not a contract about what values exist.
   *
   * The null bucket is the interesting one and will be most of the table for a
   * while. It means "written before AECI-871", not "written by nobody".
   */
  writer: z.string().min(1).max(32).optional(),
  /**
   * The row's D19 traffic class at its latest classifier version (AECI-1461), or
   * {@link ADMIN_PAGE_VIEW_NULL_FILTER} for the rows with no classification at
   * all. "Latest" is the rule {@link AdminPageViewRowSchema}'s `classification`
   * uses, so a filtered row always shows the class it was filtered on.
   *
   * A bounded string rather than {@link AdminTrafficClassSchema}, for the reason
   * `writer` gives: the sentinel rides the same parameter, and an unknown value
   * returns an empty page rather than a `400`.
   */
  class: z.string().min(1).max(32).optional(),
  exclude_internal: z
    .enum(['0', '1'])
    .default('0')
    .transform((v) => v === '1'),
});
export type AdminPageViewsQuery = z.infer<typeof AdminPageViewsQuerySchema>;

/**
 * One visit. The column set is §5.2's mapping of PostHog's Activity explorer, and
 * two absences in it are load-bearing rather than incidental:
 *
 * **`visitor_hash` is the FIRST 8 CHARACTERS of `user_agent_hash`, truncated in
 * SQL.** §9.7 requires the panel to render "a truncated hash as a pseudonymous
 * visitor id" and to "not attempt correlation beyond that". Truncating at the
 * query rather than in the template means the full hash never crosses the wire at
 * all — the privacy property is enforced by this contract instead of by UI
 * discipline, and cannot be undone by a later template change.
 *
 * **`user_id`, `session_id` and `profile_role` are absent and stay absent.** §13
 * **D7** settled that the three dead columns are *dropped*, not filled, and that no
 * session identifier is introduced — a durable first-party id is exactly what would
 * drag `page_views` back inside the consent question this feed exists to route
 * around. AECI-585 dropped them, so their absence here is now structural rather
 * than a matter of which columns the query selects. A visitor is therefore
 * `(user_agent_hash, cf_asn)` and nothing more (§9.8).
 *
 * `path` is the route **pattern** (`/products/:slug`) as stored at ingest, so
 * `entity` carries the real name for product and vendor rows; `entity` is `null`
 * when the referenced row has since been deleted, matching the `target` fallback on
 * `/api/admin/requests`.
 *
 * A taxonomy row still hydrates to `null` and renders as the bare pattern. AECI-585
 * added `concrete_path` / `taxonomy_kind` / `taxonomy_id` at **ingest** — so the
 * data now exists, where before it did not — but that issue was scoped to the write
 * side, and widening `entity_type` here to the six kinds is a follow-up.
 */
export const AdminPageViewRowSchema = z.object({
  id: z.number().int().positive(),
  created_at: z.string().datetime(),

  /** `null` = never classified. Those rows read as HUMAN under the digest's
   *  `is_bot IS NOT 1` predicate, which is what `bot_classification_incomplete`
   *  exists to disclose. */
  is_bot: z.boolean().nullable(),
  bot_name: z.string().nullable(),

  /** Truncated to 8 characters server-side — never the full hash. */
  visitor_hash: z.string().nullable(),
  cf_asn: z.number().int().positive().nullable(),

  cf_country: z.string().nullable(),
  /** The Cloudflare colo, which *is* the nearest city (§5.2). */
  cf_colo: z.string().nullable(),

  path: z.string().min(1),
  entity_type: z.enum(['product', 'vendor']).nullable(),
  entity: LinkRefSchema.nullable(),

  /**
   * The traffic source the request **claimed**, not one that was verified.
   *
   * It is derived from the `Referer` header, which is supplied by the client and
   * is unverifiable by construction — there is no handshake with the named site
   * and §9.7 stores only the host, so not even the path survives to sanity-check.
   * Production contains a confirmed forgery (2026-08-13, `www.youtube.com`), and
   * a real click from that site would have produced a byte-identical row. The UI
   * must present this as a claim (§9.7); see `referrer_source_is_unverified` in
   * `notes`.
   *
   * `null` means unknown, NOT `Direct` — every row before August 2026 has it null
   * and is not backfillable. The UI must not collapse the two (§1.1).
   */
  referrer_source: z.string().nullable(),
  /** External referrer HOST only, never the path or query (AECI-526 / §9.7). */
  referrer: z.string().nullable(),

  /**
   * Which of our two writers produced this row — `ssr-arrival` or `browser-spa`
   * (AECI-871 / §13 D18). The exact opposite of `referrer_source` above: that is
   * what the request CLAIMED, this is what our own SSR Worker STAMPED, on a header
   * it strips a client copy of before setting.
   *
   * `null` = written before AECI-871, or written by a path that carried no trusted
   * provenance. Read it as no evidence, never as "no writer" — the §13 D16 rule for
   * a null `client_verdict`, which is the column this one now gates.
   *
   * Typed as a nullable string rather than an enum so a future writer does not
   * break response validation on rows already in the table.
   */
  writer_provenance: z.string().nullable(),

  /**
   * How browser-shaped the request was — `browser` / `inconsistent` /
   * `non-browser` / `unknown` (AECI-658, gated by `writer_provenance` since
   * AECI-871 / §13 D18). An annotation of evidence about the request, never an
   * identity and never an input to `is_bot`.
   *
   * `null` = written before the column existed. No evidence, not a verdict (§13
   * D16). Typed as a nullable string for the same forward-compatibility reason as
   * `writer_provenance`. Served since AECI-877, which renders both in the feed.
   */
  client_verdict: z.string().nullable(),

  /**
   * What the ASN registry says about `cf_asn` (AECI-624 / §7.6) — an annotation
   * joined at read time, `null` when the registry has no record for this network.
   *
   * It never alters `is_bot`, which stays exactly as ingest wrote it. A row can
   * legitimately read `is_bot: false` with `network_class: 'non_eyeball'`; that
   * pairing is the point, not a contradiction to be resolved.
   */
  asn_registry: AdminAsnAnnotationSchema.nullable(),

  /**
   * The row's stored D19 classification (AECI-1345, `page_view_classifications`),
   * latest classifier version. `null` = not classified (written before the writer
   * ran, or on a day it did not run), never a class and never "human".
   */
  classification: AdminPageViewClassificationSchema.nullable(),

  /**
   * Whether the request carried `Sec-GPC: 1` or `DNT: 1` (AECI-1386). A true row is
   * an anonymous counter: its `visitor_hash`, `cf_asn`, `cf_colo` and `referrer`
   * are null by design, and the UI says so instead of showing an unknown visitor.
   * A NULL stored value (every row before migration 0089) is served as `false`.
   */
  privacy_signal: z.boolean(),
});
export type AdminPageViewRow = z.infer<typeof AdminPageViewRowSchema>;

/**
 * The standard paginated envelope plus the honesty fields. `total` is the number
 * of **rows** matching every applied filter, so it is what paginates.
 *
 * ─── Why the internal-ASN filter behaves differently here ─────────────────────
 *
 * §13 **D10** constraint 2 is "show both numbers, never substitute". On a count
 * endpoint that falls out of {@link AdminCountSchema} for free. On a *row feed* it
 * does not: `exclude_internal=1` removes rows, and if the counts were computed the
 * same way the operator would simply see a smaller number with nothing to compare
 * it against — which is the substitution the constraint forbids.
 *
 * So this endpoint resolves the filter twice. `window_total` and
 * `window_visitors` are computed **both ways unconditionally** whenever
 * `ANALYTICS_INTERNAL_ASNS` is set, toggle or no toggle, so the UI can always
 * render "1,204 views · 312 excluding internal traffic". `exclude_internal` then
 * governs only which rows come back. This follows the precedent already set by
 * `/api/admin/overview`, which likewise always asks — its whole job is to show
 * both figures side by side.
 *
 * Two consequences worth knowing before reading a response:
 *
 * - `internal_filter.applied` means **"the row list was filtered"**, not "the
 *   second count was computed". It is the toggle's state.
 * - Both counts honour `source` / `country` / `path_contains`, so they reconcile
 *   with `total`: with the toggle off `total === window_total.total`, and with it
 *   on `total === window_total.excluding_internal`.
 *
 * When the var is unset — the shipped default on every tier — `excluding_internal`
 * is null on both counts and the UI hides the toggle entirely (§13 D10
 * constraint 3).
 *
 * ─── The class filter has the same problem, solved beside it (AECI-1461) ─────
 *
 * `class` removes rows too, and `window_total` follows it, so the reconciliation
 * above still holds. What the operator must not lose is the figure the class was
 * cut from. So when `class` is sent, `window_total_all_classes` and
 * `window_visitors_all_classes` carry the same counts with every filter except
 * `class` (and, as above, both internal forms). They are null when no class
 * filter is sent, because `window_total` already is the all-classes figure then.
 *
 * `window_visitors` is §9.8's definition: distinct `(user_agent_hash, cf_asn)`
 * pairs in the window. §13 D7 requires that definition, and its over-count (a
 * browser update changes the UA) and under-count (shared NAT), to appear next to
 * the number in the UI — `visitor_definition_approximate` is always in `notes` for
 * this reason.
 */
export const AdminPageViewsResponseSchema = paginatedResponseSchema(AdminPageViewRowSchema).extend({
  traffic: AdminTrafficPopulationSchema,
  window: AdminWindowSchema,
  generated_at: z.string().datetime(),
  source: AdminMetricSourceSchema,
  notes: z.array(AdminNoteSchema),
  /** `applied` = the ROW LIST was filtered. See the docblock above. */
  internal_filter: AdminInternalFilterSchema,
  /** Views matching every filter EXCEPT `exclude_internal`, in both forms. */
  window_total: AdminCountSchema,
  /** §9.8 distinct `(user_agent_hash, cf_asn)` pairs, in both forms. */
  window_visitors: AdminCountSchema,
  /** AECI-1461. `window_total` without the `class` filter. Null when no class
   *  filter was sent. */
  window_total_all_classes: AdminCountSchema.nullable().default(null),
  /** AECI-1461. `window_visitors` without the `class` filter. Null when no class
   *  filter was sent. */
  window_visitors_all_classes: AdminCountSchema.nullable().default(null),
});
export type AdminPageViewsResponse = z.infer<typeof AdminPageViewsResponseSchema>;

// ─── GET /api/admin/audience (AECI-586 / Phase 8.3 P5.1) ─────────────────────

/** Rows per breakdown dimension. A cap rather than pagination: seven breakdowns
 *  ride in one bundle and paginating each would need seven cursors for a screen
 *  whose whole point is the shape of the head, not the tail. */
export const ADMIN_AUDIENCE_MAX_BREAKDOWN = 50;
export const ADMIN_AUDIENCE_DEFAULT_BREAKDOWN = 8;

/**
 * `from` / `to` are UTC calendar dates, both inclusive, and required — the same
 * contract as {@link AdminTimeseriesQuerySchema}, so no two panel endpoints can
 * disagree about what window they describe. The `ADMIN_METRICS_MAX_DAYS` cap
 * applies here too, even though `mailing_list` has no retention policy: a
 * consistent ceiling is easier to reason about than a per-endpoint one.
 */
export const AdminAudienceQuerySchema = z.object({
  from: utcDate,
  to: utcDate,
  breakdown_limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(ADMIN_AUDIENCE_MAX_BREAKDOWN)
    .default(ADMIN_AUDIENCE_DEFAULT_BREAKDOWN),
});
export type AdminAudienceQuery = z.infer<typeof AdminAudienceQuerySchema>;

/**
 * One group in a UTM or geography breakdown.
 *
 * `key` is the raw column value and is **null for the unattributed bucket** — a
 * signup with no `utm_source`, or one Cloudflare could not geolocate. That
 * bucket is surfaced rather than dropped, exactly as on
 * {@link AdminBreakdownRowSchema}, so the rows reconcile against
 * `window_totals.signups`; dropping it is how an attribution breakdown quietly
 * starts claiming attribution it does not have.
 *
 * `label` is untranslated operator text (a fallback for curl and logs). The UI
 * keys off `key === null` and renders its own localized placeholder. For the
 * `asn` dimension it carries `as_organization` where the row has one — an ASN
 * cannot label itself — and `AS<number>` where it does not.
 */
export const AdminAudienceBreakdownRowSchema = z.object({
  key: z.string().nullable(),
  label: z.string().min(1),
  subscribers: z.number().int().nonnegative(),
});
export type AdminAudienceBreakdownRow = z.infer<typeof AdminAudienceBreakdownRowSchema>;

/**
 * Lifetime subscriber state. **No window** — "how many people are on the list"
 * has no time range, the same reasoning that keeps a window off
 * {@link AdminCatalogCoverageResponseSchema}.
 *
 * `active` is the identical predicate `/api/admin/overview`'s
 * `active_subscribers` and the snapshot cron's `audience.subscribers_active`
 * use (`unsubscribed_at IS NULL`), so the three can never disagree.
 *
 * **`churn_rate` is `null`, never `0`, when `total_ever` is 0.** A rate over an
 * empty list is undefined, not zero, and rendering `0%` would claim a clean bill
 * of health nobody measured — §5.1's "`null` renders as *Not measured*, never as
 * zero", applied to a ratio. It is a fraction in `[0, 1]`; the UI formats it.
 */
export const AdminAudienceSubscribersSchema = z.object({
  /** `unsubscribed_at IS NULL`. */
  active: z.number().int().nonnegative(),
  /** `unsubscribed_at IS NOT NULL` — a suppression record, not a deleted row. */
  unsubscribed: z.number().int().nonnegative(),
  /** Row count: `active + unsubscribed`. One row per email, ever. */
  total_ever: z.number().int().nonnegative(),
  /** `unsubscribed / total_ever`, or null when the list is empty. */
  churn_rate: z.number().min(0).max(1).nullable(),
});
export type AdminAudienceSubscribers = z.infer<typeof AdminAudienceSubscribersSchema>;

/**
 * One day of the subscriber series, zero-filled across the whole window.
 *
 * `signups` and `unsubscribes` are *flows* bucketed on `created_at` and
 * `unsubscribed_at`. `active_cumulative` is the *stock* at the end of that day,
 * carried forward from `window_totals.active_at_start` — a row can only enter
 * the population through `created_at` and leave it through `unsubscribed_at`,
 * so the running sum is exact rather than an estimate, and
 * `active_at_start + Σ(signups − unsubscribes) === active_at_end` holds by
 * construction.
 */
export const AdminAudienceSeriesPointSchema = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  signups: z.number().int().nonnegative(),
  unsubscribes: z.number().int().nonnegative(),
  active_cumulative: z.number().int().nonnegative(),
});
export type AdminAudienceSeriesPoint = z.infer<typeof AdminAudienceSeriesPointSchema>;

/**
 * The windowed half. `churn_rate` here is the conventional period churn —
 * unsubscribes in the window over the population that existed when it opened —
 * and is `null` when nobody was subscribed at the start, for the same reason as
 * the lifetime one. `net` is the only signed figure in the response: a window
 * can lose more subscribers than it gains.
 */
export const AdminAudienceWindowTotalsSchema = z.object({
  signups: z.number().int().nonnegative(),
  unsubscribes: z.number().int().nonnegative(),
  /** `signups − unsubscribes`. May be negative. */
  net: z.number().int(),
  active_at_start: z.number().int().nonnegative(),
  active_at_end: z.number().int().nonnegative(),
  /** `unsubscribes / active_at_start`, or null when `active_at_start` is 0. */
  churn_rate: z.number().min(0).nullable(),
});
export type AdminAudienceWindowTotals = z.infer<typeof AdminAudienceWindowTotalsSchema>;

/**
 * "How people found us" (AECI-1063, `docs/ANALYTICS.md` §11b): the self-reported
 * channel per form. Each form's rows are counted inside the window on that table's
 * own `created_at`. A subscriber counts on the signup date, even when a later
 * re-subscribe filled the answer. `account` (AECI-2208) is the About you answer on
 * `profile_details`, windowed on that row's `created_at`: the first save or skip
 * of the About you form. Named `account`, not `signup`, because "signups" on this
 * page already means mailing-list signups.
 */
export const ADMIN_FOUND_VIA_FORMS = [
  'claim',
  'listing',
  'subscriber',
  'feedback',
  'account',
] as const;
export const AdminFoundViaFormSchema = z.enum(ADMIN_FOUND_VIA_FORMS);
export type AdminFoundViaForm = z.infer<typeof AdminFoundViaFormSchema>;

/**
 * One channel row of the count table. `channel: null` is the "not answered" row.
 * The rows come in `FOUND_VIA` order with the `null` row last, zero-filled, so the
 * table never infers a gap. `claims` counts `vendor_requests` of kind `claim`.
 */
export const AdminFoundViaCountRowSchema = z.object({
  channel: StoredFoundViaSchema,
  claims: z.number().int().nonnegative(),
  listings: z.number().int().nonnegative(),
  subscribers: z.number().int().nonnegative(),
  feedback: z.number().int().nonnegative(),
  /** AECI-2208: `profile_details` rows, the About you answer. */
  accounts: z.number().int().nonnegative(),
  /** The sum of the five. */
  total: z.number().int().nonnegative(),
});
export type AdminFoundViaCountRow = z.infer<typeof AdminFoundViaCountRowSchema>;

/** The channels whose follow-up answers the detail list shows (the AECI-1057 source). */
export const ADMIN_FOUND_VIA_DETAIL_CHANNELS = ['ai_tool', 'search'] as const;

/**
 * One free-text answer: what the visitor asked an AI tool or typed into a search
 * engine. Admin-only. It never goes in an event or in audit metadata
 * (ANALYTICS.md §2), and account erasure nulls it at source.
 */
export const AdminFoundViaDetailRowSchema = z.object({
  form: AdminFoundViaFormSchema,
  /** The row's id on its own table, as a string (feedback and mailing_list ids are
   *  integers, the request ids are UUIDs). Unique together with `form`. */
  id: z.string(),
  channel: FoundViaSchema.extract(ADMIN_FOUND_VIA_DETAIL_CHANNELS),
  detail: z.string(),
  created_at: z.string().datetime(),
});
export type AdminFoundViaDetailRow = z.infer<typeof AdminFoundViaDetailRowSchema>;

/** The latest answers the detail list returns, newest first. */
export const ADMIN_FOUND_VIA_DETAIL_LIMIT = 100;

export const AdminAudienceFoundViaSchema = z.object({
  counts: z.array(AdminFoundViaCountRowSchema),
  /** Newest first (`created_at DESC`, then `form`, then `id`), capped at
   *  `details_limit`, inside the window. */
  details: z.array(AdminFoundViaDetailRowSchema),
  details_limit: z.number().int().positive(),
});
export type AdminAudienceFoundVia = z.infer<typeof AdminAudienceFoundViaSchema>;

/**
 * The §5.4 Audience bundle.
 *
 * ─── Why this series is derived live and not read from `metrics_daily` ───────
 *
 * §7.1 snapshots `audience.subscribers_active` / `_unsubscribed` /
 * `feedback_total` every day and anticipated this screen reading them. It does
 * not, for two reasons that only apply to this table.
 *
 * **It does not need to.** `unsubscribed_at` is a soft delete (AECI-537) and
 * nothing anywhere hard-deletes a `mailing_list` row, so the population on any
 * past day is exactly `created_at <= D AND (unsubscribed_at IS NULL OR
 * unsubscribed_at > D)`. That is the property §4 shows the catalog stocks lack —
 * 827 `integration.created` events back 496 live rows — and it is why a snapshot
 * was needed there and is redundant here.
 *
 * **And it would cost.** Stocks are never backfilled, so those series begin at
 * the first cron run (2026-08-13) while `mailing_list` reaches back to the first
 * signup; and `/metrics/timeseries` zero-fills, which is right for a flow and
 * wrong for a stock — an uncaptured day would report *zero subscribers* rather
 * than unknown. The snapshot rows stay written: they are the only durable record
 * of a pre-resubscribe state, which is precisely what
 * `audience_history_is_current_state` discloses this response cannot see.
 *
 * `source` is therefore the literal `'live'` rather than
 * {@link AdminMetricSourceSchema} — `'snapshot'` and `'mixed'` are unreachable
 * here by design, and a three-value enum would imply a storage swap that is not
 * coming.
 */
export const AdminAudienceResponseSchema = z.object({
  window: AdminWindowSchema,
  generated_at: z.string().datetime(),
  source: z.literal('live'),
  notes: z.array(AdminNoteSchema),
  breakdown_limit: z.number().int().positive(),

  /** Lifetime, windowless. */
  subscribers: AdminAudienceSubscribersSchema,

  /** Every day in the window, zero-filled — a chart never infers a gap. */
  series: z.array(AdminAudienceSeriesPointSchema),
  window_totals: AdminAudienceWindowTotalsSchema,

  /** Grouped over signups **inside the window**, so a row's share is
   *  `subscribers / window_totals.signups` with no second request. */
  utm: z.object({
    source: z.array(AdminAudienceBreakdownRowSchema),
    medium: z.array(AdminAudienceBreakdownRowSchema),
    campaign: z.array(AdminAudienceBreakdownRowSchema),
  }),
  geography: z.object({
    country: z.array(AdminAudienceBreakdownRowSchema),
    region: z.array(AdminAudienceBreakdownRowSchema),
    city: z.array(AdminAudienceBreakdownRowSchema),
    asn: z.array(AdminAudienceBreakdownRowSchema),
  }),

  /** Counts only — the rows are `GET /api/admin/feedback`. */
  feedback: z.object({
    total_ever: z.number().int().nonnegative(),
    in_window: z.number().int().nonnegative(),
  }),

  /** AECI-1063: "How people found us", over the same window. */
  found_via: AdminAudienceFoundViaSchema,
});
export type AdminAudienceResponse = z.infer<typeof AdminAudienceResponseSchema>;

// ─── GET /api/admin/feedback (AECI-586 / Phase 8.3 P5.1) ─────────────────────

/**
 * The feedback inbox. `PageQuerySchema` only — no window, deliberately: this is
 * an inbox read end to end, not a measurement, and the windowed count already
 * rides on `/api/admin/audience` as `feedback.in_window`.
 */
export const AdminFeedbackQuerySchema = PageQuerySchema;
export type AdminFeedbackQuery = z.infer<typeof AdminFeedbackQuerySchema>;

/**
 * One submission, as `POST /api/feedback` stored it (`api/landing.ts`).
 *
 * **This is the first read surface the `feedback` table has ever had.** Until
 * now the only way anyone saw a submission was the fire-and-forget operator
 * email to `SUPPORT_EMAIL` (§6.13) — so nothing here is a re-shaping of an
 * existing view; the column set simply is the row.
 *
 * `email` crosses in full rather than truncated. That is the opposite of
 * {@link AdminPageViewRowSchema}'s `visitor_hash` and deliberately so: a page
 * view is an observation of someone who never identified themself, while this is
 * contact information a person volunteered *in order to be replied to*. Redacting
 * it would defeat the field's only purpose. It follows `/api/admin/requests`,
 * which likewise returns `submitter_email` whole.
 *
 * `referrer` is a URL a submitter's browser supplied. It is data, not a
 * destination — the UI renders it as text, never as a link.
 */
export const AdminFeedbackRowSchema = z.object({
  id: z.number().int().positive(),
  created_at: z.string().datetime(),
  /** Free text: "what features would you want?" `null` when only `tools` was given. */
  features: z.string().nullable(),
  /** Free text: "what tools do you use?" `null` when only `features` was given. */
  tools: z.string().nullable(),
  email: z.string().nullable(),
  /** The mailing-list opt-in checkbox on the feedback form. */
  subscribed: z.boolean(),
  country: z.string().nullable(),
  city: z.string().nullable(),
  region: z.string().nullable(),
  timezone: z.string().nullable(),
  referrer: z.string().nullable(),
  /** AECI-1063: the self-reported channel, `null` when not answered. */
  found_via: StoredFoundViaSchema,
  /** AECI-1063: the follow-up answer, `null` when none or erased. Text, never HTML. */
  found_via_detail: z.string().nullable(),
});
export type AdminFeedbackRow = z.infer<typeof AdminFeedbackRowSchema>;

/**
 * The standard paginated envelope. `total` is every row in the table, since the
 * endpoint takes no filters; ordering is `created_at DESC, id DESC` — the
 * autoincrement id breaks ties so a page boundary is stable even for two
 * submissions stamped in the same millisecond.
 *
 * `notes` is present and normally empty. It costs nothing and means a future
 * caveat here needs no envelope change on either side of the wire.
 */
export const AdminFeedbackResponseSchema = paginatedResponseSchema(AdminFeedbackRowSchema).extend({
  generated_at: z.string().datetime(),
  source: z.literal('live'),
  notes: z.array(AdminNoteSchema),
});
export type AdminFeedbackResponse = z.infer<typeof AdminFeedbackResponseSchema>;

// ─── GET /api/admin/subscribers (AECI-859 / Phase 8.3 P5.2) ──────────────────

/**
 * Sortable columns on the subscriber roster. **D1 columns only.**
 *
 * `unsubscribed_at` is deliberately absent. It is null for most of the table, so
 * sorting by it would order the majority of rows arbitrarily against each other
 * and present that as an ordering. The `status` filter answers the question a
 * churn sort would have been reaching for.
 */
export const AdminSubscribersSortSchema = z.enum(['created_at', 'email']).default('created_at');
export type AdminSubscribersSort = z.infer<typeof AdminSubscribersSortSchema>;

/**
 * A key's natural direction, used when the caller sends `sort` without `order`.
 *
 * They differ, and that is the point: a roster opened on signup date wants the
 * newest subscriber first, while a roster opened on email wants A before Z. One
 * shared default would be wrong for one of them. Same one-copy arrangement as
 * `ADMIN_USER_SORT_DEFAULT_ORDER`.
 */
export const ADMIN_SUBSCRIBER_SORT_DEFAULT_ORDER: Record<AdminSubscribersSort, SortOrder> = {
  created_at: 'desc',
  email: 'asc',
};

/**
 * Membership filter. `all` is the default because the screen's stated job is
 * "who is on the list", and someone who opted out is part of that answer — the
 * row says so per-row via {@link AdminSubscriberRowSchema.status}.
 *
 * An enum, never `z.coerce.boolean()`: `Boolean("false") === true` is the live
 * AECI-691 defect, and here it would silently return *active* subscribers to a
 * caller asking for the unsubscribed ones.
 */
export const AdminSubscriberStatusFilterSchema = z
  .enum(['active', 'unsubscribed', 'all'])
  .default('all');
export type AdminSubscriberStatusFilter = z.infer<typeof AdminSubscriberStatusFilterSchema>;

/**
 * The roster query.
 *
 * `search` matches `mailing_list.email` as an **escaped substring** (`likeContains`,
 * `apps/api/src/lib/sql-like.ts` — `%` and `_` an operator types are escaped
 * rather than honoured). Substring, not exact: unlike `/api/admin/users`, whose
 * email leg has to go through GoTrue and is therefore exact-only, this column is
 * in D1 and `?search=@acme.com` is the obvious way to ask "who from this company
 * signed up".
 */
export const AdminSubscribersQuerySchema = PageQuerySchema.extend({
  sort: AdminSubscribersSortSchema,
  order: SortOrderSchema.optional(),
  search: z.string().optional(),
  status: AdminSubscriberStatusFilterSchema,
});
export type AdminSubscribersQuery = z.infer<typeof AdminSubscribersQuerySchema>;

/**
 * One subscriber, as `POST /api/subscribe` stored them (`routes/landing-forms.ts`).
 *
 * **This is the first read surface `mailing_list` has ever had at row level.**
 * `GET /api/admin/audience` (AECI-586) reads the same table in aggregate only —
 * two timestamps for the series, the UTM triple for attribution, the geo columns
 * for the breakdowns — and returns no row. So there is no prior projection to
 * preserve here; the question the screen answers is "who is on the list, and
 * when did they join", which no endpoint could answer before.
 *
 * **`email` crosses in full**, on {@link AdminFeedbackRowSchema}'s reasoning: a
 * page view observes someone who never identified themself and is therefore
 * hashed (§9.7), while this is an address a person volunteered in order to be
 * emailed. A truncated subscriber list is not a subscriber list.
 *
 * **`unsubscribe_token` does NOT cross, and never should.** It is a bearer
 * capability, not an identifier: `POST /api/unsubscribe` takes the token alone
 * and suppresses whoever holds it (AECI-537), so putting it in an admin response
 * body would put a working opt-out link for every subscriber into a browser tab,
 * a screenshot, and any log that captures a response. The query names its
 * columns rather than selecting the row for exactly this reason.
 *
 * `status` is derived from `unsubscribed_at`, not stored. It is sent anyway so
 * the UI cannot re-derive it a second, differently — the same one-implementation
 * rule that keeps the roster's counts on `subscriberTotals()`.
 *
 * `referrer` is a URL the subscriber's browser supplied. It is data, not a
 * destination: the UI prints it and never links it.
 */
export const AdminSubscriberRowSchema = z.object({
  id: z.number().int().positive(),
  email: z.string(),
  /** When they signed up. The column the whole screen exists to show. */
  created_at: z.string().datetime(),
  /** ISO-8601 = suppressed, `null` = active. A soft delete; nothing ever removes
   *  a `mailing_list` row (`DATABASE_SCHEMA.md` §lead-capture). */
  unsubscribed_at: z.string().datetime().nullable(),
  status: z.enum(['active', 'unsubscribed']),
  utm_source: z.string().nullable(),
  utm_medium: z.string().nullable(),
  utm_campaign: z.string().nullable(),
  referrer: z.string().nullable(),
  country: z.string().nullable(),
  region: z.string().nullable(),
  city: z.string().nullable(),
  as_organization: z.string().nullable(),
  /** AECI-1063: the self-reported channel, `null` when not answered. */
  found_via: StoredFoundViaSchema,
  /** AECI-1063: the follow-up answer, `null` when none or erased. */
  found_via_detail: z.string().nullable(),
});
export type AdminSubscriberRow = z.infer<typeof AdminSubscriberRowSchema>;

/**
 * The paginated envelope, plus the lifetime stocks the filter chips label
 * themselves with.
 *
 * `total` is the count **after** `status` and `search`, so it is what the
 * paginator needs. `subscribers` is lifetime and unfiltered, and it is the same
 * {@link AdminAudienceSubscribersSchema} block `/api/admin/audience` returns,
 * produced by the same `subscriberTotals()` call. Two screens reporting one
 * stock must not be able to disagree about it, which is the rule P1.1 note 1
 * established for `collectAnalyticsMetrics` and §5.6 re-applied to the status
 * items.
 *
 * `notes` is present and normally empty, matching {@link
 * AdminFeedbackResponseSchema}.
 */
export const AdminSubscribersResponseSchema = paginatedResponseSchema(
  AdminSubscriberRowSchema,
).extend({
  generated_at: z.string().datetime(),
  source: z.literal('live'),
  notes: z.array(AdminNoteSchema),
  subscribers: AdminAudienceSubscribersSchema,
});
export type AdminSubscribersResponse = z.infer<typeof AdminSubscribersResponseSchema>;
