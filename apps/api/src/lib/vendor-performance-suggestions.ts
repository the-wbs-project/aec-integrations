/**
 * "Worth a look": the Performance report's suggestions (AECI-940,
 * `docs/VENDOR_PERFORMANCE_SPEC.md` §5.2 item 6, shapes in
 * `packages/shared/src/api/vendor-performance.ts` `PerformanceSuggestionSchema`).
 *
 * §5.2 item 6 lists three rules and this module builds those three, nothing else:
 *
 * 1. **`unconfirmed_flows`: an unconfirmed claim on a viewed pair.** A pair with at
 *    least `SUGGEST_MIN_PAIR_VIEWS` counted views in the window, and at least one claim
 *    on a live, attestable `integrations` row of the pair that has no live attestation
 *    by this vendor. "Unconfirmed" is the vendor checklist's "Confirm data flows" rule
 *    (`routes/vendor-checklist.ts`): asserting and denying both count as an answer, and a
 *    connector-powered row is left out because nobody may attest it (AECI-705).
 * 2. **`missing_docs_link`: a missing docs URL on a clicked mechanism.** A live
 *    mechanism of the pair (an `integrations` row or a `connector_evidenced_pairs` row)
 *    with no docs link: on an `integrations` row, neither the row's `docs_url` nor a
 *    per-side `docs` link for the vendor's endpoint (`integration_vendor_links`); on an
 *    evidenced pair, no `docs_url`. It fires on at least
 *    `SUGGEST_MIN_MECHANISM_CLICKS` delivered clicks on the days the click export stored
 *    (§3.8). On the window's days it has not stored, the pair's counted views stand in,
 *    at `SUGGEST_MIN_MECHANISM_VIEWS` (PENDING RULING 2026-12-15). With no stored day at
 *    all, every view of the window stands in.
 * 3. **`empty_usefulness`: an empty rich field on a viewed product.** An owned product
 *    with at least `SUGGEST_MIN_PRODUCT_VIEWS` counted views of its own page and an
 *    empty "How teams use it" field (`products.usefulness` null, unreadable, or with no
 *    audience and no phase group).
 *
 * Every figure a suggestion cites is from the report window, so it matches the page.
 * Every threshold is in `vendor-performance-rules.ts`. At most `MAX_SUGGESTIONS`, picked
 * by `SUGGESTION_KIND_ORDER`.
 *
 * **Both floor modes get the same list, `href` included** (§4.3, amended 2026-12-15).
 * The admin mount shows each one as plain text, because its links lead into the
 * vendor's editor, where the operator has no seat (§1.1 amendment point 8).
 *
 * Reads only, scoped by the owned ids bound as one JSON array (`json_each`), so the
 * parameter count stays fixed however many products a vendor owns (D1's cap is 100). A
 * rule with no candidate reads nothing. No audit row: nothing here writes.
 */

import {
  MAX_SUGGESTIONS,
  ProductUsefulnessSchema,
  SUGGEST_MIN_MECHANISM_CLICKS,
  SUGGEST_MIN_MECHANISM_VIEWS,
  SUGGEST_MIN_PAIR_VIEWS,
  SUGGEST_MIN_PRODUCT_VIEWS,
  SUGGESTION_HREFS,
  SUGGESTION_KIND_ORDER,
  canonicalPairIds,
  pairDisplayNames,
  type PerformanceProductRef,
  type PerformanceSuggestion,
  type SuggestionKind,
} from '@aeci/shared';
import { compareText } from '@aeci/shared/text-sort';
import { and, eq, isNotNull, isNull, notExists, or, sql, type SQL } from 'drizzle-orm';

import type { Db } from '../db/client';
import {
  attestations,
  claims,
  connectorEvidencedPairs,
  integrations,
  integrationVendorLinks,
  products,
} from '../db/schema';
import { isConnectorPoweredEdge } from './connector-powered';
import { liveEvidencedPairOn, liveIntegrationOn } from './live-integration';
import { jsonEach } from '../db/dialect';

/** What the report already read, handed over so this module adds no view walk. */
export interface SuggestionInputs {
  vendorId: string;
  vendorSlug: string;
  /** Every owned product the report lists: the ones the public site shows. */
  owned: readonly PerformanceProductRef[];
  /** The products the request counts: the picked one, or every owned one. */
  scopeIds: readonly string[];
  picked: PerformanceProductRef | null;
  /** Names of every product a pair row may show. */
  refs: ReadonlyMap<string, PerformanceProductRef>;
  /** Counted views in the window per canonical pair key; listed pairs with views only. */
  pairViews: ReadonlyMap<string, { a: string; b: string; views: number }>;
  /** Counted views of each owned product's own page in the window; viewed only. */
  productViews: ReadonlyMap<string, number>;
  /** Delivered clicks per pair key over the stored days, or null while clicks are not collected. */
  pairClicks: ReadonlyMap<string, number> | null;
  /**
   * Counted views per pair key on the window days the click export has not stored: the
   * stand-in for those days. Null while clicks are not collected, when every view of the
   * window stands in (`pairViews`).
   */
  pairViewsWithoutClicks?: ReadonlyMap<string, number> | null;
}

/** A candidate with the figure it is ranked on, largest first within its kind. */
interface Candidate {
  kind: SuggestionKind;
  rank: number;
  /** A stable tie-break: the display name, then an id. */
  name: string;
  id: string;
  suggestion: PerformanceSuggestion;
}

// ─── Reads ────────────────────────────────────────────────────────────────────

const inIds = (col: SQL, ids: string) => sql`${col} in (select value from ${jsonEach(ids)})`;

interface MechanismRow {
  /** `integrations` or `connector_evidenced_pairs`. */
  table: 'integration' | 'evidenced';
  id: string;
  key: string;
  a: string;
  b: string;
  /** The connector the pair goes through, when it is not one of its endpoints. */
  via: string | null;
  docsUrl: string | null;
  attestable: boolean;
}

/** The live mechanisms with an endpoint in scope, both tables, keyed by canonical pair. */
async function readMechanisms(db: Db, scopeIds: readonly string[]): Promise<MechanismRow[]> {
  const ids = JSON.stringify(scopeIds);
  const [edges, evidenced] = await Promise.all([
    db
      .select({
        id: integrations.id,
        source: integrations.sourceProductId,
        target: integrations.targetProductId,
        poweredBy: integrations.poweredByProductId,
        mechanismKind: integrations.mechanismKind,
        docsUrl: integrations.docsUrl,
      })
      .from(integrations)
      .where(
        and(
          liveIntegrationOn(integrations),
          or(
            inIds(sql`"integrations"."source_product_id"`, ids),
            inIds(sql`"integrations"."target_product_id"`, ids),
          ),
        ),
      ),
    db
      .select({
        id: connectorEvidencedPairs.id,
        a: connectorEvidencedPairs.productAId,
        b: connectorEvidencedPairs.productBId,
        via: connectorEvidencedPairs.connectorProductId,
        docsUrl: connectorEvidencedPairs.docsUrl,
      })
      .from(connectorEvidencedPairs)
      .where(
        and(
          liveEvidencedPairOn(connectorEvidencedPairs),
          or(
            inIds(sql`"connector_evidenced_pairs"."product_a_id"`, ids),
            inIds(sql`"connector_evidenced_pairs"."product_b_id"`, ids),
          ),
        ),
      ),
  ]);
  const out: MechanismRow[] = [];
  for (const e of edges) {
    const [a, b] = canonicalPairIds(e.source, e.target);
    if (a === null || b === null || a === b) continue;
    out.push({
      table: 'integration',
      id: e.id,
      key: `${a}:${b}`,
      a,
      b,
      via: e.poweredBy && e.poweredBy !== a && e.poweredBy !== b ? e.poweredBy : null,
      docsUrl: e.docsUrl,
      attestable: !isConnectorPoweredEdge({
        poweredByProductId: e.poweredBy,
        mechanismKind: e.mechanismKind,
      }),
    });
  }
  for (const e of evidenced) {
    const [a, b] = canonicalPairIds(e.a, e.b);
    if (a === null || b === null || a === b) continue;
    out.push({
      table: 'evidenced',
      id: e.id,
      key: `${a}:${b}`,
      a,
      b,
      via: e.via,
      docsUrl: e.docsUrl,
      attestable: false,
    });
  }
  return out;
}

/** Claims this vendor has not answered, per `integrations` row (the checklist's rule). */
async function readUnansweredClaims(
  db: Db,
  vendorId: string,
  integrationIds: readonly string[],
): Promise<Map<string, number>> {
  if (integrationIds.length === 0) return new Map();
  const rows = await db
    .select({ id: claims.integrationId, n: sql<number>`count(*)` })
    .from(claims)
    .where(
      and(
        isNotNull(claims.integrationId),
        inIds(sql`"claims"."integration_id"`, JSON.stringify(integrationIds)),
        notExists(
          db
            .select({ one: sql`1` })
            .from(attestations)
            .where(
              and(
                eq(attestations.claimId, claims.id),
                isNull(attestations.retractedAt),
                eq(attestations.attestedByVendorId, vendorId),
              ),
            ),
        ),
      ),
    )
    .groupBy(claims.integrationId);
  return new Map(rows.map((r) => [r.id!, Number(r.n)]));
}

/** The `(integration, product)` sides that carry a per-side docs link. */
async function readSideDocsLinks(db: Db, integrationIds: readonly string[]): Promise<Set<string>> {
  if (integrationIds.length === 0) return new Set();
  const rows = await db
    .select({ id: integrationVendorLinks.integrationId, product: integrationVendorLinks.productId })
    .from(integrationVendorLinks)
    .where(
      and(
        eq(integrationVendorLinks.kind, 'docs'),
        inIds(sql`"integration_vendor_links"."integration_id"`, JSON.stringify(integrationIds)),
      ),
    );
  return new Set(rows.map((r) => `${r.id}|${r.product}`));
}

/** True when "How teams use it" has nothing in it. */
export function usefulnessIsEmpty(raw: unknown): boolean {
  if (raw === null || raw === undefined) return true;
  const parsed = ProductUsefulnessSchema.safeParse(raw);
  if (!parsed.success) return true;
  return parsed.data.audiences.length === 0 && parsed.data.phases.length === 0;
}

async function readEmptyUsefulness(db: Db, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ id: products.id, usefulness: products.usefulness })
    .from(products)
    .where(inIds(sql`"products"."id"`, JSON.stringify(ids)));
  return new Set(rows.filter((r) => usefulnessIsEmpty(r.usefulness)).map((r) => r.id));
}

// ─── Rules ────────────────────────────────────────────────────────────────────

function idOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The vendor's endpoint of a pair, for the editor link: the picked product, else the
 * owned one, else (owns both) the first by name.
 */
function ownSide(
  a: string,
  b: string,
  inp: SuggestionInputs,
  ownedIds: ReadonlySet<string>,
): PerformanceProductRef | null {
  if (inp.picked && (inp.picked.id === a || inp.picked.id === b)) return inp.picked;
  const mine = [a, b]
    .filter((id) => ownedIds.has(id))
    .map((id) => inp.refs.get(id))
    .filter((r): r is PerformanceProductRef => r !== undefined)
    .sort((x, y) => compareText(x.name, y.name) || idOrder(x.id, y.id));
  return mine[0] ?? null;
}

function pairName(a: PerformanceProductRef, b: PerformanceProductRef): string {
  return pairDisplayNames(a.name, b.name, compareText).join(' ');
}

/**
 * Every candidate the three rules find. Exported for the spec, which checks each rule
 * firing and not firing at its threshold.
 */
export async function suggestionCandidates(db: Db, inp: SuggestionInputs): Promise<Candidate[]> {
  const ownedIds = new Set(inp.owned.map((p) => p.id));
  const inScope = new Set(inp.scopeIds);
  const out: Candidate[] = [];

  // A pair is a candidate only with both products named and one of them in scope.
  const pairOf = (key: string) => {
    const v = inp.pairViews.get(key);
    if (!v) return null;
    if (!inScope.has(v.a) && !inScope.has(v.b)) return null;
    const ra = inp.refs.get(v.a);
    const rb = inp.refs.get(v.b);
    const own = ownSide(v.a, v.b, inp, ownedIds);
    if (!ra || !rb || !own) return null;
    return { ...v, ra, rb, own };
  };

  const flowsKeys = [...inp.pairViews.entries()]
    .filter(([, v]) => v.views >= SUGGEST_MIN_PAIR_VIEWS)
    .map(([k]) => k);
  // Clicks where the export stored the day; views stand in for the days it did not.
  const standInViews = (k: string): number =>
    inp.pairClicks === null
      ? (inp.pairViews.get(k)?.views ?? 0)
      : (inp.pairViewsWithoutClicks?.get(k) ?? 0);
  const docsKeys = [...inp.pairViews.keys()].filter(
    (k) =>
      (inp.pairClicks !== null && (inp.pairClicks.get(k) ?? 0) >= SUGGEST_MIN_MECHANISM_CLICKS) ||
      standInViews(k) >= SUGGEST_MIN_MECHANISM_VIEWS,
  );
  const wanted = new Set([...flowsKeys, ...docsKeys]);

  if (wanted.size > 0) {
    const mechanisms = (await readMechanisms(db, inp.scopeIds)).filter((m) => wanted.has(m.key));
    const integrationIds = mechanisms.filter((m) => m.table === 'integration').map((m) => m.id);
    const [unanswered, sideDocs] = await Promise.all([
      readUnansweredClaims(
        db,
        inp.vendorId,
        mechanisms.filter((m) => m.table === 'integration' && m.attestable).map((m) => m.id),
      ),
      readSideDocsLinks(db, integrationIds),
    ]);
    const byKey = new Map<string, MechanismRow[]>();
    for (const m of mechanisms) byKey.set(m.key, [...(byKey.get(m.key) ?? []), m]);
    for (const list of byKey.values()) {
      // Integrations first, then evidenced pairs, each by id: a stable first pick.
      list.sort((x, y) => idOrder(x.table, y.table) || idOrder(x.id, y.id));
    }

    for (const key of flowsKeys) {
      const p = pairOf(key);
      if (!p) continue;
      let total = 0;
      let top: { id: string; n: number } | null = null;
      for (const m of byKey.get(key) ?? []) {
        const n = unanswered.get(m.id) ?? 0;
        total += n;
        if (n > 0 && (!top || n > top.n)) top = { id: m.id, n };
      }
      if (total === 0 || !top) continue;
      out.push({
        kind: 'unconfirmed_flows',
        rank: p.views,
        name: pairName(p.ra, p.rb),
        id: key,
        suggestion: {
          kind: 'unconfirmed_flows',
          pair_key: key,
          products: [p.ra, p.rb],
          views: p.views,
          unconfirmed: total,
          href: SUGGESTION_HREFS.integration(inp.vendorSlug, p.own.slug, top.id),
        },
      });
    }

    for (const key of docsKeys) {
      const p = pairOf(key);
      if (!p) continue;
      const missing = (byKey.get(key) ?? []).find((m) =>
        m.table === 'integration'
          ? m.docsUrl === null && !sideDocs.has(`${m.id}|${p.own.id}`)
          : m.docsUrl === null,
      );
      if (!missing) continue;
      const clicks = inp.pairClicks === null ? null : (inp.pairClicks.get(key) ?? 0);
      out.push({
        kind: 'missing_docs_link',
        rank: clicks ?? p.views,
        name: pairName(p.ra, p.rb),
        id: key,
        suggestion: {
          kind: 'missing_docs_link',
          pair_key: key,
          products: [p.ra, p.rb],
          via: missing.via ? (inp.refs.get(missing.via) ?? null) : null,
          outbound_clicks: clicks,
          views: p.views,
          href:
            missing.table === 'integration'
              ? SUGGESTION_HREFS.integration(inp.vendorSlug, p.own.slug, missing.id)
              : SUGGESTION_HREFS.integrations(inp.vendorSlug, p.own.slug),
        },
      });
    }
  }

  const viewedProducts = inp.owned.filter(
    (p) => inScope.has(p.id) && (inp.productViews.get(p.id) ?? 0) >= SUGGEST_MIN_PRODUCT_VIEWS,
  );
  const empty = await readEmptyUsefulness(
    db,
    viewedProducts.map((p) => p.id),
  );
  for (const product of viewedProducts) {
    if (!empty.has(product.id)) continue;
    const views = inp.productViews.get(product.id) ?? 0;
    out.push({
      kind: 'empty_usefulness',
      rank: views,
      name: product.name,
      id: product.id,
      suggestion: {
        kind: 'empty_usefulness',
        product,
        views,
        // The "How teams use it" points are edited on the facet tabs (AECI-994).
        href: SUGGESTION_HREFS.usefulness(inp.vendorSlug, product.slug),
      },
    });
  }
  return out;
}

/**
 * At most `MAX_SUGGESTIONS`: one of each kind in `SUGGESTION_KIND_ORDER`, then a second
 * of each, and so on. Within a kind, the largest figure first, then by name
 * (`compareText`), then by id.
 */
export function pickSuggestions(candidates: readonly Candidate[]): PerformanceSuggestion[] {
  const queues = SUGGESTION_KIND_ORDER.map((kind) =>
    candidates
      .filter((c) => c.kind === kind)
      .sort((x, y) => y.rank - x.rank || compareText(x.name, y.name) || idOrder(x.id, y.id)),
  );
  const out: PerformanceSuggestion[] = [];
  for (let round = 0; out.length < MAX_SUGGESTIONS; round += 1) {
    let added = false;
    for (const queue of queues) {
      const next = queue[round];
      if (!next || out.length >= MAX_SUGGESTIONS) continue;
      out.push(next.suggestion);
      added = true;
    }
    if (!added) break;
  }
  return out;
}

/** The report's `suggestions`. */
export async function readSuggestions(
  db: Db,
  inp: SuggestionInputs,
): Promise<PerformanceSuggestion[]> {
  return pickSuggestions(await suggestionCandidates(db, inp));
}
