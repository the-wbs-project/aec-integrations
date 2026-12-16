/**
 * Integration-pair context + direction helpers (Stage 1.5 §7.1 — AECI-294).
 *
 * The pair page is a *query-time* grouping of the two products an integration
 * connects, served from `/products/:contextSlug/integrations/:otherSlug`. One
 * unordered pair has two possible URLs (viewed from either product); this module
 * is the single place that decides the **default** one and translates a
 * mechanism's stored direction into the context product's frame. Since AECI-340
 * (`STAGE_1_5_SPEC.md` §11.2) both URLs of a pair with an integration are
 * indexable with a self-referential canonical; the default orientation is what
 * an orientation-neutral link, the legacy 301 and the cache tag use.
 *
 * Pure + stateless so SSR, the 301 redirect, the sitemap, and the API mapper all
 * agree byte-for-byte. Slugs are already lowercased/ASCII-folded by `slug.ts`, so
 * plain string comparison is a stable total order.
 *
 * Spec: `docs/STAGE_1_5_SPEC.md` §7.1 (context + routing), §3.2 (stored vs
 * context-relative direction); `docs/STAGE_2_ATTESTATIONS_SPEC.md` §4 (the
 * refuted-claim carve-out + attestor framing).
 */
import { type AgreementAttestation, isClaimRefuted } from './agreement';
import type { ContextDirection, IntegrationDirection } from './api/integrations';
import type { AttestationSource, ClaimDirection } from './api/promote';

/**
 * The **context product** for a pair's default URL: the alphabetically-first of
 * the two slugs. Deterministic and symmetric —
 * `defaultIntegrationContext(a, b) === defaultIntegrationContext(b, a)` — so
 * orientation-neutral link builders, the legacy `/integrations/:id` 301 and an
 * empty pair's canonical always resolve one pair to one URL. It is NOT the only
 * indexable URL: since AECI-340 (`STAGE_1_5_SPEC.md` §11.1(3), §11.2) both
 * orientations of a pair with an integration are indexable and in the sitemap.
 * (A pair of equal slugs is a caller error rejected upstream; we still return a
 * stable value.)
 */
export function defaultIntegrationContext(a: string, b: string): string {
  return a <= b ? a : b;
}

/**
 * The two slugs of a pair in `[min, max]` order — the basis for the
 * orientation-independent `pair:{min}__{max}` cache tag and the sitemap's pair
 * grouping, so both URL orientations map to the same tag (a purge hits both).
 */
export function orderedPairSlugs(a: string, b: string): [string, string] {
  return a <= b ? [a, b] : [b, a];
}

/**
 * Translate a mechanism's **stored** integration direction into the page's
 * context frame (§3.2, applied at the integration-row level for Layer A).
 *
 * Since AECI-921 the row's stored vocabulary IS the claim vocabulary —
 * `a_to_b` / `b_to_a` / `both`, anchored to the row's own `source_product_id`
 * (endpoint A) and `target_product_id` (endpoint B) — so this is now a
 * null-tolerant delegate to `claimDirectionForContext` rather than a second
 * implementation. `null` (the column is nullable, meaning "nobody established
 * it") passes straight through.
 *
 * Before AECI-921 the row stored `one-way | bidirectional`, which had no way to
 * say "flows target → source". That is not a cosmetic difference: upstream
 * orders a row's endpoints by **who built the connector**, so every edge whose
 * builder is the data consumer — a BI tool reading a warehouse — stored
 * `one-way` and rendered the exact reverse of the truth (AECI-920). The two
 * functions are now the same function because the two vocabularies are the same
 * vocabulary, which is what makes that class of row expressible at all.
 *
 * `contextIsSource` is whether the page's context product is the integration's
 * `source_product_id`. Pure — the stored value is never rewritten.
 */
export function integrationDirectionForContext(
  direction: ClaimDirection | null,
  contextIsSource: boolean,
): ContextDirection | null {
  return direction === null ? null : claimDirectionForContext(direction, contextIsSource);
}

/**
 * Collapse a stored direction into the **context-free** presentation vocabulary,
 * `one-way | bidirectional` (AECI-921).
 *
 * This is the one place the old spelling survives, and it survives on purpose.
 * Surfaces that list integrations without a context product — the home page's
 * recent-integrations tile, the Algolia integration record, and (until AECI-2394
 * retired it) the `?direction=` filter on `GET /api/integrations` — and on those,
 * "`a_to_b`" names nothing a reader can act on. Worse, exposing both arrows
 * would split one user-meaningful bucket ("one-way") into two facet values that
 * differ only by an endpoint ordering the reader cannot see.
 *
 * So the layering is: `a_to_b|b_to_a|both` is **storage**,
 * `outbound|inbound|both` is the **context-relative** view (§3.2), and
 * `one-way|bidirectional` is the **context-free** view. This function is the
 * only bridge to the third, and it is deliberately lossy — `b_to_a` and `a_to_b`
 * are indistinguishable once you have no frame to read them in.
 */
export function presentedDirection(direction: ClaimDirection | null): IntegrationDirection | null {
  if (direction === null) return null;
  return direction === 'both' ? 'bidirectional' : 'one-way';
}

/**
 * Translate a **claim's** stored direction into the page's context frame (§3.2,
 * applied at the `data_object` level for Layer B — §8). Claim direction is
 * stored relative to the integration row's own endpoints as `a_to_b` (flows
 * from endpoint A = the row's `source` to endpoint B = its `target`), `b_to_a`,
 * or `both`; the pair page is viewed *from* a context product, so:
 *
 * - `both` → `both` (regardless of which endpoint is the context).
 * - `a_to_b` → `outbound` when the context product is endpoint **A** (the row's
 *   `source`) — data leaves the context — else `inbound`; `b_to_a` is the mirror.
 *
 * The sibling of `integrationDirectionForContext`, differing only in the stored
 * vocabulary (claim `a_to_b`/`b_to_a`/`both` vs mechanism `one-way`/
 * `bidirectional`). `contextIsSource` is whether the page's context product is
 * the integration's `source_product_id` (endpoint A). Pure — the stored value is
 * never rewritten.
 */
export function claimDirectionForContext(
  direction: ClaimDirection,
  contextIsSource: boolean,
): ContextDirection {
  if (direction === 'both') return 'both';
  return (direction === 'a_to_b') === contextIsSource ? 'outbound' : 'inbound';
}

/**
 * The **inverse** of `claimDirectionForContext` — fold a caller-relative
 * direction back into the canonical form stored on `claims.direction`
 * (`STAGE_2_ATTESTATIONS_SPEC.md` §5.2).
 *
 * Every read path so far only needed the outward translation, because the DB was
 * the only author. The vendor authoring API (AECI-301) is the first *writer*
 * that speaks the context frame: its UI says "inbound"/"outbound" and the DB
 * never does, so something has to translate at the API boundary. It lives here,
 * beside its inverse, because this module is the single home for direction
 * framing — the two surfaces drifted once already (`STAGE_1_5_SPEC.md` §7.1) and
 * a second implementation somewhere in `routes/` is how that happens again.
 *
 * `contextIsSource` is whether the caller's frame is the integration's
 * `source_product_id` (endpoint A). Exactly invertible: for every
 * `(direction, contextIsSource)`,
 * `claimDirectionFromContext(claimDirectionForContext(d, c), c) === d`.
 */
export function claimDirectionFromContext(
  direction: ContextDirection,
  contextIsSource: boolean,
): ClaimDirection {
  if (direction === 'both') return 'both';
  return (direction === 'outbound') === contextIsSource ? 'a_to_b' : 'b_to_a';
}

/**
 * Re-frame an ALREADY context-relative direction against the integration's other
 * endpoint (AECI-666).
 *
 * The other two functions here translate between the stored frame and a context;
 * this one moves between the two *contexts* without the stored value in hand —
 * which is the only form available on the client, where a write's echo arrives
 * framed against the tab that sent it and has to be spliced into the SAME
 * integration's listing under the vendor's other product.
 *
 * It lives here rather than in the dashboard for the reason this module's header
 * gives: direction framing has exactly one home, and the two surfaces drifted
 * once already (`STAGE_1_5_SPEC.md` §7.1). Note `both` is a fixed point —
 * mirroring is not negation.
 */
export function mirrorContextDirection(direction: ContextDirection): ContextDirection {
  if (direction === 'both') return 'both';
  return direction === 'outbound' ? 'inbound' : 'outbound';
}

/**
 * Aggregate a mechanism's `data_object` claim directions (each stored relative to
 * the row's source/target — §3.2) into ONE context-relative direction: any
 * `both` claim, or any pair of opposing flows across claims, reads `both`;
 * otherwise the single shared direction. `null` when the mechanism has no claims
 * — the caller then falls back to the stored row direction. `contextIsSource` is
 * whether the page's context product is the integration's `source` (endpoint A).
 */
export function contextDirectionFromClaims(
  claimDirections: readonly ClaimDirection[],
  contextIsSource: boolean,
): ContextDirection | null {
  let outbound = false;
  let inbound = false;
  for (const claim of claimDirections) {
    const framed = claimDirectionForContext(claim, contextIsSource);
    if (framed === 'both') return 'both';
    if (framed === 'outbound') outbound = true;
    else inbound = true;
    if (outbound && inbound) return 'both';
  }
  if (!outbound && !inbound) return null;
  return outbound ? 'outbound' : 'inbound';
}

/**
 * Which party a claim's attestation speaks for, **relative to the page's
 * context product** (`STAGE_2_ATTESTATIONS_SPEC.md` §4.3). The attestation slot
 * is stored against the integration row's endpoints — `vendor_a` = endpoint A =
 * the row's `source_product`, `vendor_b` = endpoint B — so the same mirror that
 * frames direction also frames attribution:
 *
 * - `aeci` → `'aeci'` (the seed; never a party to the vote).
 * - `vendor_a` → `'context'` when the context product is endpoint A, else `'other'`;
 *   `vendor_b` is the mirror.
 *
 * Resolving this server-side is what lets the pair page render "Confirmed by
 * {vendor}" from the two `ProductListItem.vendor` links it already hydrates —
 * no join to `vendors` through `attested_by_vendor_id`, and no client-side
 * re-derivation of which endpoint is which.
 */
export function attestorForContext(
  source: AttestationSource,
  contextIsSource: boolean,
): 'aeci' | 'context' | 'other' {
  if (source === 'aeci') return 'aeci';
  return (source === 'vendor_a') === contextIsSource ? 'context' : 'other';
}

/** A mechanism's claim as `effectiveContextDirection` reads it: the stored
 *  direction plus the attestation set that decides whether it still counts. */
export interface DirectionalClaim {
  readonly direction: ClaimDirection;
  readonly attestations: readonly AgreementAttestation[];
}

/**
 * The **effective** context-relative direction for the product-detail
 * integrations table (§3.2). Claims are the more specific, richer signal — and
 * the one the pair page surfaces — so when the mechanism carries any, their
 * aggregate wins; otherwise fall back to the row's own stored direction
 * translated to the context frame. `null` only when there is neither claim nor
 * stored direction (an honest "unknown", rendered as an em-dash).
 *
 * Since AECI-921 both arguments speak the SAME vocabulary — the fallback is a
 * `ClaimDirection` too — so the aggregate and the fallback can no longer
 * disagree about what an endpoint ordering means. Precomputing this here — the single home for direction framing —
 * keeps the table and the pair page from drifting.
 *
 * **Refuted claims are excluded** (`STAGE_2_ATTESTATIONS_SPEC.md` §4.3): once
 * every vendor that voted says a flow does not exist, it must stop steering the
 * table's arrow, or the table would keep claiming a direction the pair page has
 * already struck through. A `conflict` claim still counts — the vendors dispute
 * it, they have not withdrawn it. Filtering here rather than at the call site is
 * deliberate: this module is the single home for direction framing, and the two
 * surfaces drifted once already (§7.1).
 */
export function effectiveContextDirection(
  storedDirection: ClaimDirection | null,
  claims: readonly DirectionalClaim[],
  contextIsSource: boolean,
): ContextDirection | null {
  const live = claims.filter((c) => !isClaimRefuted(c.attestations)).map((c) => c.direction);
  return (
    contextDirectionFromClaims(live, contextIsSource) ??
    integrationDirectionForContext(storedDirection, contextIsSource)
  );
}
