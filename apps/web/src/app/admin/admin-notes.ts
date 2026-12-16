import { Component, computed, input } from '@angular/core';

import type { AdminNote, AdminNoteCode } from '@aeci/shared';
import { SEARCH_CONSOLE_STALE_DAYS } from '@aeci/shared/api/vendor-performance-rules';

import { Chip } from '../shared/chip/chip';

/**
 * AECI-576 / Phase 8.3 P1.2 — the operator console's **honesty envelope**,
 * rendered. Every admin-panel response carries an `AdminNote[]` naming the biases
 * that apply to *that* window (`docs/ADMIN_PANEL_SPEC.md` §1.1 / §6).
 *
 * The `code` is the contract and the `params` are its data; `message` is a plain
 * English operator fallback for curl and logs and is deliberately **untranslated**
 * on the wire. So this component localizes from `code` + `params`, and renders
 * `message` only for a code it has no prose for — which is how "machine-readable
 * notes rather than the UI hardcoding prose" coexists with AGENTS.md's
 * unconditional i18n rule (§9.4).
 *
 * {@link NOTE_PROSE} is typed `Record<AdminNoteCode, …>`, so adding a code to the
 * shared enum is a **compile error here** rather than a note that silently
 * disappears from the UI. That is the whole point of the map being exhaustive.
 * It is a compile-time guarantee, so {@link NOTE_PROSE_LOOKUP} adds the runtime
 * half beside it: a `code` from an API newer than this build renders the wire
 * `message` rather than throwing.
 *
 * **This is the panel's only note renderer** — AECI-835 folded in `AdminNoteList`
 * (`notes/admin-note-list.ts`, a 15-of-32 `switch` on /admin/traffic and
 * /admin/audience) and `system-status.ts`'s five-case `noteText`. Both carried
 * their own `@@` ids and their own wording for codes this map already covered,
 * so the same caveat read differently depending on which screen you were on.
 * Add a string HERE, once. There is nowhere else to add it.
 *
 * `warn` notes take the chip's `attention` tone and `info` notes its `neutral`
 * tone (AECI-1813, `admin/console/status-tones.ts`). Severity is carried by a
 * "Note"/"Caveat" chip, never by colour alone.
 */
@Component({
  selector: 'aec-admin-notes',
  imports: [Chip],
  template: `
    @let items = rendered();
    @if (items.length > 0) {
      <!-- A plain <div>, not an <aside>: a complementary landmark nested inside
           <main> trips axe's landmark-complementary-is-top-level, and these
           caveats belong to the numbers below them, not beside them. The list
           carries the accessible name instead. -->
      <!-- AECI-1813: a flat bordered panel. The severity is a dense chip on the
           console tones: Caveat is attention, Note is neutral. The word carries
           the severity, so colour is never the only signal. -->
      <div class="rounded-panel border border-(--border-default) bg-(--surface-base) p-4">
        <ul
          role="list"
          class="space-y-3"
          i18n-aria-label="@@admin.notes.aria"
          aria-label="How to read these numbers"
        >
          @for (n of items; track n.key) {
            <li class="flex items-start gap-3 text-t-14">
              <aec-chip density="dense" class="shrink-0" [tone]="n.warn ? 'attention' : 'neutral'">
                @if (n.warn) {
                  <ng-container i18n="@@admin.notes.severity.warn">Caveat</ng-container>
                } @else {
                  <ng-container i18n="@@admin.notes.severity.info">Note</ng-container>
                }
              </aec-chip>
              <span class="min-w-0 text-(--text-secondary)">{{ n.text }}</span>
            </li>
          }
        </ul>
      </div>
    }
  `,
  styles: [':host { display: block; }'],
})
export class AdminNotes {
  readonly notes = input.required<readonly AdminNote[]>();

  protected readonly rendered = computed(() =>
    this.notes().map((n, i) => ({
      key: `${n.code}-${i}`,
      warn: n.severity === 'warn',
      text: NOTE_PROSE_LOOKUP[n.code]?.(n.params ?? {}) ?? n.message,
    })),
  );
}

type NoteParams = Readonly<Record<string, string | number>>;

/** `params` values are `string | number` on the wire; a missing one renders an
 *  em-dash rather than "undefined" — a note is never worth breaking a page over. */
function str(params: NoteParams, key: string): string {
  const v = params[key];
  return v === undefined ? '–' : String(v);
}

function num(params: NoteParams, key: string): number {
  const v = params[key];
  return typeof v === 'number' ? v : Number(v ?? 0);
}

/**
 * Localized prose per note code. EXHAUSTIVE by type — see the class doc.
 * Wording tracks the API's own `message` fallbacks so the screen and a `curl`
 * of the same endpoint tell the operator the same story.
 */
const NOTE_PROSE: Record<AdminNoteCode, (params: NoteParams) => string> = {
  partial_day: (p) =>
    $localize`:@@admin.notes.partialDay:${str(p, 'day')}:DAY: is not a complete UTC day yet, so its figures are still filling and will not match the digest until 00:00 UTC.`,

  bot_classification_incomplete: (p) =>
    $localize`:@@admin.notes.botClassificationIncomplete:${num(p, 'rows')}:ROWS: page views in this window were captured before bot classification and are counted as human.`,

  referrer_source_incomplete: (p) =>
    $localize`:@@admin.notes.referrerSourceIncomplete:${num(p, 'rows')}:ROWS: human page views in this window have no traffic source. This is not backfillable: the header was never stored.`,

  referrer_source_is_unverified: () =>
    $localize`:@@admin.notes.referrerSourceIsUnverified:A traffic source is what the request claimed, not a verified fact. It comes from a header the visitor's browser sets, and anything can set it: a forged source is indistinguishable from a real one here.`,

  direct_is_mixed_bucket: () =>
    $localize`:@@admin.notes.directIsMixedBucket:Direct mixes true direct arrivals with in-app navigation: a same-origin referrer classifies as Direct.`,

  visitor_definition_approximate: () =>
    $localize`:@@admin.notes.visitorDefinitionApproximate:A visitor is a distinct browser-and-network pair within the window. It over-counts when a browser updates and under-counts behind a shared network.`,

  // AECI-827. The same inference's other property: it is not final. Interpolates
  // the two day counts rather than naming a fixed window, because the lookback is
  // a documented launch tunable and a hardcoded "30" here would rot the first time
  // it moved.
  series_within_operator_lookback: (params) =>
    $localize`:@@admin.notes.seriesWithinOperatorLookback:${num(params, 'days')}:days: of the ${num(params, 'requested')}:requested: day(s) shown are not final. A view counts as operator self-traffic if it shares a browser-and-network pair with a verified operator session within ${num(params, 'lookback_days')}:lookbackDays: days, and such a session may not have happened yet. These figures can still fall. The daily snapshot re-checks and corrects them.`,

  // AECI-869. The loudest note this component renders, and the one place the
  // panel says a number had no input rather than that it has a caveat. Phrased
  // around the consequence: an operator does not need to know that a cache
  // gateway replaced `request.cf`, they need to know the exclusions did not run.
  arrival_telemetry_unavailable: (p) =>
    $localize`:@@admin.notes.arrivalTelemetryUnavailable:Network information was missing from most page loads on this day: ${num(p, 'arrivals_with_asn')}:WITH_NETWORK: of ${num(p, 'arrivals')}:ARRIVALS: carried one. Every check that works by network could not run, so nothing was classed as automation on those grounds. This day cannot be compared with a day that has network information.`,

  series_spans_degraded_days: (p) =>
    $localize`:@@admin.notes.seriesSpansDegradedDays:${num(p, 'degraded_days')}:DEGRADED: of the ${num(p, 'requested')}:REQUESTED: days behind the trend line were missing network information, so their figures are too high by an unknown amount. Do not read a step across those days as a change in traffic.`,

  // AECI-684. Both of these are per METRIC, and the split branch is not cosmetic.
  // `catalog.products_created` is §4's exception: the cron and the live fallback
  // count `product.created` events like the other three, but the reconstructed
  // days before the snapshot are measured from `products.created_at`, which is
  // exact where the audit log covers only part of the catalog. Rendering the
  // unqualified string over that series told the operator the wrong source and
  // the wrong start date at once, on the one column the panel's provenance
  // banner points at.
  catalog_series_is_additions_only: (p) =>
    p['reconstructed_from'] === undefined
      ? $localize`:@@admin.notes.catalogSeriesIsAdditionsOnly:This series counts creation events from the audit log: additions per day, not a net total. Rows removed later still count on the day they were added.`
      : $localize`:@@admin.notes.catalogSeriesIsAdditionsOnlySplit:This is additions per day, not a net total: rows removed later still count on the day they were added. Where it comes from changes partway through: recent days count ${str(p, 'live_source')}:LIVE_SOURCE: events from the audit log, while the earlier reconstructed days are measured from ${str(p, 'reconstructed_from')}:RECONSTRUCTED_FROM:, which is exact where the audit log covers only part of the catalog.`,

  catalog_series_starts_at: (p) =>
    p['stored_from'] !== undefined && p['source'] !== undefined
      ? // The stored segment starts after the catalog does, so the leading zeros
        // are days nobody reconstructed rather than days nothing happened.
        $localize`:@@admin.notes.catalogSeriesStartsAtUnfilled:The first record in the catalog is from ${str(p, 'earliest_day')}:EARLIEST_DAY:, but this series only has stored figures from ${str(p, 'stored_from')}:STORED_FROM:. Days between the two read zero because they were never reconstructed, not because nothing happened.`
      : p['source'] !== undefined
        ? $localize`:@@admin.notes.catalogSeriesStartsAtSource:${str(p, 'source')}:SOURCE: begins ${str(p, 'earliest_day')}:EARLIEST_DAY:. Days before that read zero for want of data, not for want of activity.`
        : $localize`:@@admin.notes.catalogSeriesStartsAt:The audit log begins ${str(p, 'earliest_day')}:EARLIEST_DAY:. Days before that read zero for want of data, not for want of activity.`,

  catalog_series_is_surviving_rows: () =>
    $localize`:@@admin.notes.catalogSeriesIsSurvivingRows:These are the records in the catalog now, counted against the period they were added in, so removals are netted off and the columns add up to the totals above. Nothing records when a record was removed, so a removal comes off the period it was added in: earlier figures can fall as records are removed later.`,

  catalog_claims_recreated_by_promote: () =>
    $localize`:@@admin.notes.catalogClaimsRecreatedByPromote:Every promote rewrites the claims on an integration, so a claim is dated by the last promote rather than by when it first appeared. Read Claims as a count of live claims, not as a history of when they arrived.`,

  // AECI-752. Both strings name the ASN axis and nothing else. The old pair said
  // "every figure here is unfiltered" and "the unfiltered figure is always the
  // primary one" — true of `ANALYTICS_INTERNAL_ASNS` alone, but read as a claim
  // about the whole screen, directly above a headline that AECI-745 filters for
  // automation and AECI-683 filters for operator self-traffic. Saying "including
  // / excluding these networks" instead of "unfiltered / filtered" is what stops
  // the sentence generalising; §13 D10 constraint 2 is kept, only re-scoped.
  //
  // `internal_filter_unavailable` covers THREE states, and this string has to be
  // true in all of them, so it says what was applied and never why. "…is not
  // configured" would be false in the second state, and three of this component's
  // callers can reach it:
  //
  //   1. `ANALYTICS_INTERNAL_ASNS` unset — the shipped default everywhere.
  //   2. Set, but the request did not ask. `/admin/overview` and `/admin/activity`
  //      cannot reach this: `admin-overview.ts` and `admin-page-views.ts` (via its
  //      `countFilter`) both hardcode `resolveInternalFilter(env, true)`. But
  //      `/admin/catalog` renders this component over
  //      `GET /api/admin/metrics/timeseries` notes (`catalog-coverage.ts`,
  //      `additions-table.ts`), and `admin-metrics.ts` passes the CALLER's
  //      `exclude_internal`, which neither catalog caller sends. `/admin/traffic`
  //      reaches it the same way through `admin-traffic.ts`, and is the surface
  //      where an operator can reach it with the var SET by leaving the toggle
  //      off — which is why "is not configured" would be a false sentence.
  //   3. The metric carries no ASN — `admin-metrics.ts` builds its own message for
  //      that one, but the code, and so this string, is the same.
  //
  // AECI-835 folded `AdminNoteList`'s separate string for this code into this
  // one. It was state-agnostic for the same reason, in its own words.
  internal_filter_unavailable: () =>
    $localize`:@@admin.notes.internalFilterUnavailable:No internal-network (ASN) filtering is applied here, so these figures include any company-network traffic. Automation and operator self-traffic exclusions are applied where noted.`,

  internal_filter_applied: (p) =>
    $localize`:@@admin.notes.internalFilterApplied:Figures are reported both including and excluding these networks: ${str(p, 'asns')}:ASNS:. The figure that includes them is always the primary one.`,

  // AECI-835. TWO screens receive this code, and the string has to be true on
  // both: `runExpensiveStatusItems` (`apps/api/src/lib/admin-status.ts`) is
  // called from `admin-system.ts` AND from `admin-overview.ts`, which merges its
  // notes into the envelope on every default (`recompute=false`) load. Their
  // controls are named differently — `/admin/system` renders "Run data-quality
  // checks", `/admin/overview` renders "Recompute" — and only `/admin/system`
  // renders the checks as a list, so the string names neither the button nor a
  // direction. It says WHAT is stale and WHERE to refresh it, and nothing else.
  // The pre-merge wordings each named a control the other screen lacks.
  requires_recompute: () =>
    $localize`:@@admin.notes.requiresRecompute:Algolia drift isn't measured on load, and the data-quality checks shown are the last stored scheduled run. Use the recompute control on this page to run both live.`,

  algolia_credentials_absent: () =>
    $localize`:@@admin.notes.algoliaCredentialsAbsent:Algolia credentials are not configured in this environment, so index drift could not be measured.`,

  // AECI-579 / P1.5 — catalog coverage. `warn` for the first and last (a reader
  // who misses them draws a wrong conclusion); `info` for the trade note.
  funnel_is_promoted_cohort_only: (p) =>
    $localize`:@@admin.notes.funnelIsPromotedCohortOnly:All ${num(p, 'promoted')}:PROMOTED: product(s) here are promoted, so this funnel has one populated stage by design. Promotion is the only way a product enters this database and retraction removes the row outright, so the earlier stages live in the review app, not here.`,

  trade_facet_sparse_by_design: (p) =>
    $localize`:@@admin.notes.tradeFacetSparseByDesign:Products carrying no trade (${num(p, 'untagged')}:UNTAGGED: of ${num(p, 'universe')}:UNIVERSE:) are not necessarily untagged work. Trades are applied only where a product has trade-specific value, so broad platforms correctly carry none. Read this as coverage, not as a backlog.`,

  // No longer emitted (AECI-534): the `has_api_docs` flag it checked is gone. Kept
  // because the map is total over `AdminNoteCode`; an older cached response still renders.
  api_docs_flag_inconsistent: (p) =>
    $localize`:@@admin.notes.apiDocsFlagInconsistent:Some products are marked as having API documentation but carry no link to it (${num(p, 'rows')}:ROWS:).`,

  // AECI-581 / P2.1 — the pre-snapshot segment of a series. `warn`: a reader who
  // misses this reads an approximation as a measurement.
  series_partly_reconstructed: (p) =>
    $localize`:@@admin.notes.seriesPartlyReconstructed:${num(p, 'reconstructed_days')}:DAYS: day(s) up to ${str(p, 'reconstructed_through')}:THROUGH: predate the daily snapshot and were reconstructed from the audit log afterwards. Read that segment as approximate, not measured.`,

  // AECI-580 / P1.6 — system status, reworded by AECI-583 once cron outcomes
  // became recorded. `warn`: a reader who misses this may read an unrecorded cron
  // as a healthy one.
  cron_liveness_unavailable: (p) =>
    $localize`:@@admin.notes.cronLivenessUnavailable:${num(p, 'unknown')}:UNKNOWN: of ${num(p, 'total')}:TOTAL: scheduled jobs have no recorded run yet: they haven't run since run recording shipped, or they were added since. The scheduled liveness sweep is what detects a job that stopped firing altogether.`,

  // AECI-583. `warn`: a stored observability record that cannot be parsed is a
  // defect in the recorder, not a caveat about the data.
  stored_result_unreadable: (p) =>
    $localize`:@@admin.notes.storedResultUnreadable:A stored result from the ${str(p, 'job')}:JOB: job couldn't be read, so it's left out rather than shown in part.`,

  // No longer emitted — AECI-583 persists the sweep in the 09:00 job's run record.
  // Kept because the map is total over `AdminNoteCode` and removing a code is a
  // breaking change; an older cached response still renders localized prose.
  orphan_sweep_not_persisted: () =>
    $localize`:@@admin.notes.orphanSweepNotPersisted:The Algolia orphan sweep runs inside the 09:00 UTC drift job and reports only to PostHog. Its result is not stored, so it cannot be shown here.`,

  // AECI-586 / P5.1 — audience. Both `info`: neither makes a number wrong.
  utm_attribution_incomplete: (p) =>
    $localize`:@@admin.notes.utmAttributionIncomplete:${num(p, 'missing')}:MISSING: of ${num(p, 'total')}:TOTAL: signups in this window arrived with no campaign parameters. They are real signups grouped under Unattributed, not missing records.`,

  audience_history_is_current_state: () =>
    $localize`:@@admin.notes.audienceHistoryIsCurrentState:Churn is computed from the opt-out timestamp on each subscriber, so it is exact rather than estimated. The one thing it cannot see is a return: resubscribing clears that timestamp, so anyone who opted out and came back reads as never having left.`,

  // ── AECI-722 — the connector surface ──────────────────────────────────────
  // Each of these describes something the connector lane deliberately does not
  // model, so unlike the windowed notes above none of them retires on its own.
  connector_evidenced_pairs_empty: () =>
    $localize`:@@admin.notes.connectorEvidencedPairsEmpty:The delivered lane is empty because the powered integrations have not been migrated into it yet, not because this connector delivers nothing. Read it as "not measured", not as zero.`,
  reachable_never_counted: () =>
    $localize`:@@admin.notes.connectorReachableNeverCounted:Pair counts describe how many pair pages this connector publishes. They are never counted as integrations anywhere on the site: a connector being able to reach two products is not the same claim as an integration existing between them.`,
  publication_gate_inputs_only: () =>
    $localize`:@@admin.notes.connectorPublicationGateInputsOnly:These rows show what the publication rule looks at, not what it decides. Whether both sides are in our catalogue and whether a person made the mapping are shown here; whether the pair is already delivered, and whether it clears the thin-content bar, are decided elsewhere. A row appearing here is not a row we would publish.`,
  stub_actions_never_fetched: (p) =>
    $localize`:@@admin.notes.connectorStubActionsNeverFetched:${num(p, 'never_fetched')}:NEVER_FETCHED: of ${num(p, 'total')}:TOTAL: listings on this page have never had their action inventory fetched. That is not the same as having no actions: the inventory is fetched on demand, so most listings never carry one.`,

  // ── AECI-1345 — the stored traffic classes (D19 Phase 2) ──────────────────
  // `warn` for the unresolved share (gated above 50%); the seam and heuristic
  // notes are `info`. They sit in the overview's envelope above the classes card
  // (AECI-1346), which renders the figures they qualify. The heuristic and seam
  // notes also ride the Activity feed's envelope, above its Class column (AECI-1461).
  classification_unresolved_share: (p) =>
    $localize`:@@admin.notes.classificationUnresolvedShare:${num(p, 'unresolved')}:UNRESOLVED: of ${num(p, 'classified')}:CLASSIFIED: classified views could not be placed in a class. When more than half are unresolved, read the class split as mostly unknown, not as a confident breakdown.`,
  classification_version_seam: (p) =>
    $localize`:@@admin.notes.classificationVersionSeam:The traffic classifier changed from ${str(p, 'from_version')}:FROM: to ${str(p, 'to_version')}:TO: on ${str(p, 'changed_on')}:CHANGED_ON:. Each day is counted on its own latest version, so days either side of the change are not directly comparable.`,
  classification_is_heuristic: () =>
    $localize`:@@admin.notes.classificationIsHeuristic:Traffic classes are a heuristic judgement about requests, not about people. "Browser activity with supporting human evidence" means our app ran and nothing contradicted it. It does not prove a person was there.`,
  // AECI-1346. A §3d collection-method change inside the chart window.
  collection_method_seam: (p) =>
    str(p, 'comparable') === 'true'
      ? $localize`:@@admin.notes.collectionMethodSeam:The way page views are recorded changed at ${str(p, 'changed_at')}:CHANGED_AT: (${str(p, 'summary')}:SUMMARY:). Arrival counts stay comparable across the change.`
      : $localize`:@@admin.notes.collectionMethodSeamNotComparable:The way page views are recorded changed at ${str(p, 'changed_at')}:CHANGED_AT: (${str(p, 'summary')}:SUMMARY:). Counts either side of the change are not comparable, so day-over-day changes across it are not shown.`,
  // AECI-1460. The top products and top sources tables on a day with no classes.
  tables_unclassified: () =>
    $localize`:@@admin.notes.tablesUnclassified:This day has no traffic classes, so the product and source tables are not filtered for automation.`,

  // ── AECI-818 — the search console (§5.24.4) ───────────────────────────────
  crawl_coverage_is_gateway_arrivals: () =>
    $localize`:@@admin.notes.crawlCoverageIsGatewayArrivals:Crawl coverage counts the page views the site's gateway records. A crawl that got a 404, a server error or a redirect is not counted.`,
  crawler_label_unverified: (p) =>
    $localize`:@@admin.notes.crawlerLabelUnverified:Rows before ${str(p, 'since')}:SINCE: carry no Cloudflare bot verification, so they count on the user agent alone.`,
  crawl_window_clamped: (p) =>
    $localize`:@@admin.notes.crawlWindowClamped:The crawl window starts at ${str(p, 'from')}:FROM:, the first row that records the page's real path.`,
  // AECI-2061. `since` is absent until the production date of the split is recorded.
  crawler_label_includes_inspection_tool: (p) =>
    p['since'] === undefined
      ? $localize`:@@admin.notes.crawlerLabelIncludesInspectionToolUndated:Rows written before Google's URL Inspection tool got its own label count it as Googlebot, so a live test in Search Console reads as a crawl.`
      : $localize`:@@admin.notes.crawlerLabelIncludesInspectionToolSince:Rows before ${str(p, 'since')}:SINCE: count Google's URL Inspection tool as Googlebot, so a live test in Search Console reads as a crawl.`,
  public_site_url_unset: () =>
    $localize`:@@admin.notes.publicSiteUrlUnset:This tier has no public site address configured, so no page URLs can be built here.`,
  // AECI-823 — the funnel (§5.24.7).
  indexed_is_impression_lower_bound: () =>
    $localize`:@@admin.notes.indexedIsImpressionLowerBound:Google's indexed figure counts catalog pages with at least one search impression in 28 days. It is a lower bound, not Google's own count of indexed pages.`,
  search_ingest_absent: (p) =>
    str(p, 'engine') === 'bing'
      ? $localize`:@@admin.notes.searchIngestAbsentBing:No Bing Webmaster Tools data has been pulled for this window, so only the stages measured on our side are shown.`
      : $localize`:@@admin.notes.searchIngestAbsentGoogle:No Search Console data has been pulled for this window, so only the stages measured on our side are shown.`,
  // The count and the Pacific dates are on the funnel card's own window line
  // ("Days recorded: N of 28"), so this note does not repeat them (AECI-823).
  search_window_incomplete: () =>
    $localize`:@@admin.notes.searchWindowIncomplete:Some Pacific dates in this search window lack daily clicks or impressions, so the totals cover only the dates that have both.`,

  // ── AECI-940 — the vendor Performance report (VENDOR_PERFORMANCE_SPEC.md §4.4) ──
  // The Performance page renders its own vendor-safe prose for these. These strings
  // keep this map total, so an admin surface that receives one never falls back.
  // AECI-941: a share of the days with counted views, never of the calendar days. The
  // Performance summary counts both periods, the composition the current one.
  days_unclassified: (p) =>
    $localize`:@@admin.notes.daysUnclassifiedOfViewed:${num(p, 'days')}:DAYS: of the ${num(p, 'days_with_views')}:WITH_VIEWS: days with counted views behind these figures have no traffic classes yet, so their views are not filtered for automation.`,
  search_console_not_connected: (p) =>
    $localize`:@@admin.notes.searchConsoleNotConnected:Search engine data for ${str(p, 'engine')}:ENGINE: is not connected for these pages yet.`,
  search_console_stale: (p) =>
    $localize`:@@admin.notes.searchConsoleStale:${str(p, 'engine')}:ENGINE: data is out of date. The last pull was ${str(p, 'last_pulled_at')}:LAST_PULLED_AT:, more than ${SEARCH_CONSOLE_STALE_DAYS}:STALE_DAYS: days ago.`,
  pair_attribution_starts_at: (p) =>
    $localize`:@@admin.notes.pairAttributionStartsAt:Integration page views are attributed to their two products from ${str(p, 'since')}:SINCE:. Days before that have no integration page figures. That is missing data, not zero.`,
  small_group_suppressed: () =>
    $localize`:@@admin.notes.smallGroupSuppressedSees:A vendor sees the marked source and country cells as "Hidden for privacy". Some count fewer than 5 views, and others are hidden beside them so the hidden cells together count 5 or more.`,
  partial_failure: (p) =>
    $localize`:@@admin.notes.partialFailure:The ${str(p, 'section')}:SECTION: section did not load. The rest of the figures are current.`,
  window_partly_measured: (p) =>
    $localize`:@@admin.notes.windowPartlyMeasured:Traffic records start on ${str(p, 'measured_from')}:MEASURED_FROM:, so these totals cover ${num(p, 'measured_days')}:MEASURED_DAYS: of the ${num(p, 'days')}:DAYS: days in this period.`,
  // AECI-940, ruled 2026-12-16: the day in-app navigation began to count.
  in_app_navigation_counted_from: (p) =>
    $localize`:@@admin.notes.inAppNavigationCountedFrom:Product and profile views count visits that moved to the page from inside the site from ${str(p, 'since')}:SINCE:. Before that day they count only visits that opened the page directly, so earlier figures are lower. Integration page views always counted both.`,
  outbound_clicks_partial: (p) =>
    $localize`:@@admin.notes.outboundClicksPartial:Outbound clicks are stored for ${num(p, 'days_collected')}:DAYS_COLLECTED: of the ${num(p, 'days')}:DAYS: days in this period, so the click totals cover those days only. Clicks are collected from ${str(p, 'since')}:SINCE:.`,
  outbound_clicks_truncated: (p) =>
    $localize`:@@admin.notes.outboundClicksTruncated:On ${num(p, 'days')}:DAYS: days of this period the click export kept only the largest rows and counted the rest as unattributed. Clicks on those days are a floor. Forged analytics events are the likely cause.`,
};

/**
 * The same map, seen as partial. AECI-835.
 *
 * This is an ASSIGNMENT, not a cast: `Record<K, V>` is assignable to
 * `Partial<Record<K, V>>`, so nothing is asserted and the declaration above is
 * NOT weakened. {@link NOTE_PROSE} stays total over `AdminNoteCode`, which is
 * the whole reason this component exists.
 *
 * What the alias buys is a lookup the compiler agrees may miss, which is the
 * runtime truth: the admin clients are `http.get<T>()`-typed and never Zod-parse
 * the response, so a `code` from an API newer than this build reaches
 * {@link AdminNotes.rendered} as a key the map does not have. The fallback lives
 * BESIDE the exhaustive map, never instead of it. Untranslated beats swallowed,
 * and a caveat that silently disappears is the exact failure §1.1 exists to
 * prevent.
 *
 * Do NOT "simplify" this by retyping `NOTE_PROSE` itself as `Partial`. That
 * deletes the compile error, and it fails silently: the fallback would swallow
 * the missing string into untranslated English and every test would stay green
 * except the exhaustive sweep in `admin-notes.component.spec.ts`.
 */
const NOTE_PROSE_LOOKUP: Partial<Record<AdminNoteCode, (params: NoteParams) => string>> =
  NOTE_PROSE;
