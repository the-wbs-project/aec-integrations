/**
 * The operator-only composition of the Performance report's counted views (AECI-940,
 * `GET /api/admin/vendors/:id/performance/composition`, shape
 * `VendorPerformanceCompositionResponseSchema`).
 *
 * Ruled 2026-12-16 (ruling H): kept. A panel that shows the operator what the counted
 * views of one vendor and window are made of, so the data can be checked before a
 * vendor sees it. Self-contained: this file, its spec, the route handler and
 * registration, the composition schema and `COMPOSITION_REASONS`.
 *
 * **Never in a vendor payload.** It carries class counts and exclusion reasons, which a
 * vendor never sees (`ADMIN_PANEL_SPEC.md` §13 D19(g)). It has no floor mode argument,
 * its response's `floor_mode` is the literal `operator`, and the report schema refuses
 * a `composition` key.
 *
 * **One walk, the report's own rows.** The candidates are every `HUMAN` row of the
 * vendor's pages in the current window, through the report's own entity rows
 * (`vendorEntityRows`), so the composition and the summary read the same population.
 * Each row is grouped by day, by whether it fails `NOT_INTERNAL`, by whether it fails
 * `NOT_OWNER_VISIT`, by its class on its day's latest classifier version, and by
 * `navigation`. The fold then gives each row the first §2.3 rule 1 test it fails, in
 * `COMPOSITION_REASONS` order. So `counted` is exactly the summary's profile, product
 * and pair views added up, and the reasons sum to the candidates.
 *
 * Cost: one pass over the window's entity rows, the H human ones probing the operator
 * index and the classification index. About 2V + 2H rows for the current window only,
 * on the existing `"page_views"` entry of `QUERY_BUDGET_ALLOWLIST`. It is a sibling
 * endpoint, so the summary's cost does not change.
 *
 * `page_views` is log-class: nothing here writes, so nothing writes an audit row.
 */

import {
  COMPOSITION_REASONS,
  type AdminNote,
  type CompositionReason,
  type VendorPerformanceCompositionResponse,
} from '@aeci/shared';
import { and, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import { pageViews, pageViewClassifications } from '../db/schema';
import { note } from './admin-analytics';
import { automationClassFilterForWindow, daysInWindow } from './admin-classification';
import { HUMAN, NOT_INTERNAL, NOT_OWNER_VISIT } from './page-view-predicates';
import {
  VIEW_DAY,
  entityRowsJoin,
  inAppNavigationNote,
  measuredFromOf,
  readMeasurement,
  readScope,
  resolvePerformanceWindow,
  toWire,
  vendorEntityRows,
  type PerformanceWindowQuery,
} from './vendor-performance';
import { jsonExtract } from '../db/dialect';

export interface CompositionReadInput {
  vendorId: string;
  query: PerformanceWindowQuery;
  now: Date;
}

interface CompositionGroup {
  day: string;
  internal: number;
  ownerVisit: number;
  cls: string | null;
  spa: number;
  rows: number;
}

/**
 * The candidate rows of the scope in `[fromDay, toDay]`, grouped. `versionMap` is the
 * day-to-latest-version JSON of the window; empty when no day is classified, and then
 * every class is null. Exported so the spec can check it on real rows.
 */
export function compositionWalkQuery(
  db: Db,
  scope: { vendorId: string | null; productIds: readonly string[] },
  versionMap: ReadonlyMap<string, string>,
  fromDay: string,
  toDay: string,
) {
  const map = JSON.stringify(Object.fromEntries(versionMap));
  // A scalar subquery: (page_view_id, classifier_version) is unique, so at most one row.
  const cls =
    versionMap.size === 0
      ? sql<string | null>`null`
      : sql<string | null>`(select pvc.class from ${pageViewClassifications} as pvc
           where pvc.page_view_id = "page_views"."id"
             and pvc.classifier_version = ${jsonExtract(map, sql`'$."' || substr("page_views"."created_at", 1, 10) || '"'`)})`;
  // Each flag is the negation of the report's own predicate, so the two cannot drift.
  const internal = sql<number>`case when ${NOT_INTERNAL} then 0 else 1 end`;
  const ownerVisit = sql<number>`case when ${NOT_OWNER_VISIT} then 0 else 1 end`;
  // NULL-safe: a row from before AECI-585 has no flag and is an arrival.
  const spa = sql<number>`case when "page_views"."navigation" = 'spa' then 1 else 0 end`;
  return (
    db
      .select({ day: VIEW_DAY, internal, ownerVisit, cls, spa, rows: sql<number>`count(*)` })
      .from(vendorEntityRows({ ...scope, fromDay, toDay }))
      .crossJoin(pageViews)
      .where(and(entityRowsJoin, HUMAN))
      // By position: the bound parameters in these flags number differently in GROUP BY
      // than in the select list, so Postgres would not see them as the same expressions.
      .groupBy(sql.raw('1, 2, 3, 4, 5'))
  );
}

/** The first §2.3 rule 1 test a row fails, or `counted`. */
export function reasonOf(
  g: Pick<CompositionGroup, 'internal' | 'ownerVisit' | 'cls'>,
): CompositionReason {
  if (Number(g.internal) === 1) return 'internal';
  if (Number(g.ownerVisit) === 1) return 'owner_visit';
  if (g.cls === 'identified_automation') return 'identified_automation';
  if (g.cls === 'suspected_automation') return 'suspected_automation';
  return 'counted';
}

type ClassCounts = {
  browser_with_human_evidence: number;
  unresolved: number;
  unclassified: number;
  unclassified_day: number;
};

const zeroClasses = (): ClassCounts => ({
  browser_with_human_evidence: 0,
  unresolved: 0,
  unclassified: 0,
  unclassified_day: 0,
});

/** `GET .../performance/composition`. */
export async function readVendorPerformanceComposition(
  db: Db,
  input: CompositionReadInput,
): Promise<VendorPerformanceCompositionResponse> {
  const w = resolvePerformanceWindow(input.query, input.now);
  const scope = await readScope(db, input.vendorId, input.query.product);
  const [measurement, classes] = await Promise.all([
    readMeasurement(db, input.now),
    automationClassFilterForWindow(db, w.from, w.to),
  ]);
  const groups = (await compositionWalkQuery(
    db,
    { vendorId: scope.picked ? null : scope.vendorId, productIds: scope.scopeIds },
    classes.versions,
    w.from,
    w.to,
  )) as CompositionGroup[];

  const reasons = new Map(
    COMPOSITION_REASONS.map((r) => [r, { reason: r, rows: 0, arrival: 0, spa: 0 }]),
  );
  const navigation = { arrival: 0, spa: 0 };
  const perDay = new Map<string, ClassCounts>();
  const totals = zeroClasses();
  let candidates = 0;
  for (const g of groups) {
    const n = Number(g.rows);
    const isSpa = Number(g.spa) === 1;
    candidates += n;
    if (isSpa) navigation.spa += n;
    else navigation.arrival += n;
    const reason = reasons.get(reasonOf(g))!;
    reason.rows += n;
    if (isSpa) reason.spa += n;
    else reason.arrival += n;
    if (reason.reason !== 'counted') continue;
    const bucket: keyof ClassCounts = !classes.versions.has(g.day)
      ? 'unclassified_day'
      : g.cls === 'browser_with_human_evidence' || g.cls === 'unresolved'
        ? g.cls
        : 'unclassified';
    const day = perDay.get(g.day) ?? zeroClasses();
    day[bucket] += n;
    totals[bucket] += n;
    perDay.set(g.day, day);
  }

  const measuredFrom = measuredFromOf(measurement, w);
  const windowDays = daysInWindow(w.from, w.to);
  const days = windowDays.map((day) =>
    day < measuredFrom
      ? { day, unavailable: true as const, reason: 'before_measurement' as const }
      : { day, version: classes.versions.get(day) ?? null, ...(perDay.get(day) ?? zeroClasses()) },
  );

  // Each version with the window days counted on it, ordered by its first day.
  const spans = new Map<
    string,
    { version: string; first_day: string; last_day: string; days: number }
  >();
  for (const day of windowDays) {
    const version = classes.versions.get(day);
    if (!version) continue;
    const s = spans.get(version) ?? { version, first_day: day, last_day: day, days: 0 };
    s.last_day = day;
    s.days += 1;
    spans.set(version, s);
  }
  const classifiedDays = windowDays.filter((d) => classes.versions.has(d)).length;

  const notes: AdminNote[] = [
    note(
      'classification_is_heuristic',
      'Automation classes are a heuristic judgement about requests, not a verdict.',
    ),
  ];
  // This walk reads the current window only, so the seam is tested against its start.
  const inApp = inAppNavigationNote(w.from);
  if (inApp) notes.push(inApp);
  // Counts days with counted views, unlike `unclassified_days`, which counts calendar
  // days. The note says so, so the two are never read as one figure.
  if (totals.unclassified_day > 0) {
    const n = windowDays.filter((d) => !classes.versions.has(d) && perDay.has(d)).length;
    notes.push(
      note(
        'days_unclassified',
        `${n} of the ${perDay.size} days with counted views in this period have no stored traffic classes yet, so their views are counted unfiltered.`,
        { days: n, days_with_views: perDay.size },
      ),
    );
  }

  return {
    floor_mode: 'operator',
    window: toWire(w),
    candidates,
    reasons: COMPOSITION_REASONS.map((r) => reasons.get(r)!),
    navigation,
    days,
    totals,
    classified_days: classifiedDays,
    unclassified_days: windowDays.length - classifiedDays,
    versions: [...spans.values()].sort((a, b) =>
      a.first_day < b.first_day ? -1 : a.first_day > b.first_day ? 1 : 0,
    ),
    notes,
  };
}
