/**
 * The rules behind the vendor overview's "What needs you" list and glance band
 * (AECI-983 / `docs/STAGE_2_VENDOR_PORTAL_SPEC.md` §6.10).
 *
 * Pure functions over payloads the portal store already holds: no DI, no
 * `$localize`, no browser globals. Every counting rule lives here so it can be
 * pinned by a plain Vitest spec, and the section only turns the result into copy.
 *
 * ── THE DOUBLE-COUNT TRAP (AECI-993) ────────────────────────────────────────
 * `VendorIntegration.id` is NOT unique in `GET /api/vendor/integrations`: an
 * integration whose endpoints the vendor owns BOTH is listed once per frame, with
 * identical claims. A vendor-wide count is therefore the size of a set of CLAIM
 * ids, never a `flatMap(...).length` and never a sum of per-product counts.
 */
import {
  integrationStatus,
  type IntegrationStatusKey,
} from '../integration-detail/integration-detail-model';
import { integrationCanAuthor } from '../vendor-capabilities';
import {
  countOwnerFlowsAwaitingAnswer,
  isAwaitingCounterpartAnswer,
  type OwnedIntegration,
  type VendorAccount,
  type VendorIntegration,
  type VendorMeResponse,
  type VendorNeedsResponse,
  type VendorProduct,
  type VendorRequestSummary,
} from '@aeci/shared';

/** One product with a count of distinct claims that meet a rule. */
export interface ProductClaimCount {
  readonly product: { readonly id: string; readonly slug: string; readonly name: string };
  readonly count: number;
}

/** A vendor-wide claim tally: the deduped total and its per-product breakdown. */
export interface ClaimTally {
  /** Distinct claim ids across the whole surface. */
  readonly total: number;
  /** Per context product, in first-seen order. An owns-both claim counts once
   *  under EACH product it is filed under, which is right for a per-product row
   *  and is why {@link total} is not their sum. */
  readonly byProduct: readonly ProductClaimCount[];
}

function tally(
  integrations: readonly VendorIntegration[],
  include: (integration: VendorIntegration) => boolean,
  match: (claim: VendorIntegration['claims'][number]) => boolean,
): ClaimTally {
  const all = new Set<string>();
  const perProduct = new Map<string, { product: ProductClaimCount['product']; ids: Set<string> }>();
  for (const integration of integrations) {
    // A retired integration is off the public record: listed, never counted (AECI-1010).
    if (integration.retired_at) continue;
    if (!include(integration)) continue;
    for (const claim of integration.claims) {
      if (!match(claim)) continue;
      all.add(claim.id);
      const ctx = integration.context_product;
      let entry = perProduct.get(ctx.id);
      if (!entry) {
        entry = { product: { id: ctx.id, slug: ctx.slug, name: ctx.name }, ids: new Set() };
        perProduct.set(ctx.id, entry);
      }
      entry.ids.add(claim.id);
    }
  }
  return {
    total: all.size,
    byProduct: [...perProduct.values()].map((e) => ({ product: e.product, count: e.ids.size })),
  };
}

/** Every claim on record, deduped by claim id. The Integrations tab's summary
 *  total (`vendor-integrations-section.ts`), which is vendor-wide on the
 *  single-page concept. */
export function claimsOnRecord(integrations: readonly VendorIntegration[]): ClaimTally {
  return tally(
    integrations,
    () => true,
    () => true,
  );
}

/** Claims whose agreement state is `conflict`, deduped by claim id. */
export function conflictsByProduct(integrations: readonly VendorIntegration[]): ClaimTally {
  return tally(
    integrations,
    () => true,
    (claim) => claim.agreement === 'conflict',
  );
}

/**
 * Claims waiting on the vendor's position: on an ATTESTABLE edge, with no live
 * attestation of the vendor's own. The same predicate as the Integrations tab's
 * summary line (`vendor-integrations-section.ts`). A connector-powered edge is
 * never waiting, because the vendor did not build that plumbing (AECI-705).
 */
export function waitingByProduct(integrations: readonly VendorIntegration[]): ClaimTally {
  return tally(
    integrations,
    (integration) => integration.attestable,
    (claim) => claim.mine.length === 0,
  );
}

/**
 * AECI-2045 QA. Per Sync Service product, the flows on the pairs it delivers that wait
 * for the owner's answer (`countOwnerFlowsAwaitingAnswer`, the product checklist's rule).
 * The same count the Integrations tab's summary line shows, so the overview's "waiting"
 * row and the tab agree. In `me.products` order; products with none are left out.
 */
export function ownerFlowsWaitingByProduct(
  products: readonly VendorProduct[],
  owned: readonly OwnedIntegration[],
): ProductClaimCount[] {
  const out: ProductClaimCount[] = [];
  for (const product of products) {
    const count = owned
      .filter((row) => row.connector?.id === product.id)
      .reduce((n, row) => n + countOwnerFlowsAwaitingAnswer(row), 0);
    if (count > 0) {
      out.push({ product: { id: product.id, slug: product.slug, name: product.name }, count });
    }
  }
  return out;
}

export interface OpenCorrections {
  readonly items: readonly VendorRequestSummary[];
  /** `created_at` of the newest open correction, or `null` when there is none. */
  readonly newestCreatedAt: string | null;
}

/**
 * Corrections that are still open or in review, newest first. Claims are
 * deliberately excluded: a claim is someone asking for the account, not a
 * comment on the listing, and Messages already shows it.
 */
export function openCorrections(requests: readonly VendorRequestSummary[]): OpenCorrections {
  const items = requests
    .filter((r) => r.kind === 'correction' && (r.status === 'open' || r.status === 'in_review'))
    .slice()
    // Newest first; `id` breaks a same-millisecond tie so the order never
    // depends on the input order (AECI-1243).
    .sort((a, b) =>
      a.created_at !== b.created_at
        ? a.created_at < b.created_at
          ? 1
          : -1
        : a.id < b.id
          ? 1
          : a.id > b.id
            ? -1
            : 0,
    );
  return { items, newestCreatedAt: items[0]?.created_at ?? null };
}

export type ProductGapField = 'description' | 'website' | 'logo' | 'categories';
export type ProfileGapField = 'description' | 'website' | 'logo' | 'headquarters';

const blank = (value: string | null): boolean => value === null || value.trim() === '';

/**
 * The product fields whose absence is a real gap.
 *
 * Never `trade_slugs`: trades are sparse BY DESIGN (`TRADES_VOCABULARY.md` §1.1),
 * so an empty list is usually the correct answer. Never audiences or phases
 * either. Those are optional refinements, and flagging them would nag a vendor
 * about data that is not wrong.
 */
export function productGaps(product: VendorProduct): readonly ProductGapField[] {
  const gaps: ProductGapField[] = [];
  if (blank(product.description)) gaps.push('description');
  if (blank(product.website)) gaps.push('website');
  if (blank(product.logo_url)) gaps.push('logo');
  if (product.category_slugs.length === 0) gaps.push('categories');
  return gaps;
}

/** The company-profile fields whose absence is a real gap. */
export function profileGaps(vendor: VendorAccount): readonly ProfileGapField[] {
  const gaps: ProfileGapField[] = [];
  if (blank(vendor.description)) gaps.push('description');
  if (blank(vendor.website)) gaps.push('website');
  if (blank(vendor.logo_url)) gaps.push('logo');
  if (blank(vendor.headquarters)) gaps.push('headquarters');
  return gaps;
}

// ─── The list ────────────────────────────────────────────────────────────────

/** How many product rows a "Worth doing" group shows before "and N more". */
export const PRODUCT_ROW_CAP = 3;

/** Route segments, relative to the vendor root (`/vendor/:slug` or the preview). */
export type NeedsItemLink =
  | {
      readonly kind: 'integrations';
      readonly productSlug: string;
      /** Pre-applied status filter on the Integrations tab (AECI-999), in the
       *  §6.17.2 status vocabulary since AECI-1149. */
      readonly status?: 'disagreement' | 'needs_answer' | 'needs_decision';
    }
  | {
      /** One integration's page (AECI-1149, §6.17.1): used when the count names
       *  exactly one integration. `fragment` lands on the section that holds it. */
      readonly kind: 'integration';
      readonly productSlug: string;
      readonly integrationId: string;
      readonly fragment: 'data-shared' | 'change-requests';
    }
  | { readonly kind: 'productProfile'; readonly productSlug: string }
  | { readonly kind: 'productCategories'; readonly productSlug: string }
  /** A product's Reviews tab (AECI-1179, §11c.16). `reply` pre-applies the
   *  reply-status filter (AECI-1952: `rejected` for replies not published). */
  | { readonly kind: 'productReviews'; readonly productSlug: string; readonly reply?: 'rejected' }
  | { readonly kind: 'products' }
  | { readonly kind: 'profile' }
  | { readonly kind: 'messages' }
  | { readonly kind: 'seats' }
  /** AECI-1952: Discussions, the `threads` route, opened on the Unread filter. */
  | { readonly kind: 'threads'; readonly unread?: boolean }
  | { readonly kind: 'billing' }
  | { readonly kind: 'proposals' };

export type NeedsItem =
  | {
      readonly type: 'conflict';
      readonly key: string;
      readonly product: ProductClaimCount['product'];
      readonly count: number;
      readonly link: NeedsItemLink;
    }
  | {
      readonly type: 'correction';
      readonly key: string;
      readonly request: VendorRequestSummary;
      /** The product or company name the correction is about, when resolvable. */
      readonly targetName: string | null;
      readonly link: NeedsItemLink;
    }
  | {
      /** Open field contests routed to this vendor as an integration's owner
       *  (AECI-1008 / §11b). One row, however many: they share one inbox. */
      readonly type: 'contests';
      readonly key: string;
      readonly count: number;
      readonly link: NeedsItemLink;
    }
  | {
      /** Open protests to AECi on this vendor's decisions, still waiting for its
       *  one reply before the due date (AECI-1009 / §11b.12). One row. */
      readonly type: 'protests';
      readonly key: string;
      readonly count: number;
      readonly link: NeedsItemLink;
    }
  | {
      /** Rows another company added that the caller has not answered (AECI-1153,
       *  `STAGE_2_ATTESTATIONS_SPEC.md` §7.6). One row, the server's count. */
      readonly type: 'addedRows';
      readonly key: string;
      readonly count: number;
      readonly link: NeedsItemLink;
    }
  | {
      readonly type: 'waiting';
      readonly key: string;
      readonly product: ProductClaimCount['product'];
      readonly count: number;
      readonly link: NeedsItemLink;
    }
  | {
      readonly type: 'waitingMore';
      readonly key: string;
      readonly products: number;
      readonly link: NeedsItemLink;
    }
  | {
      /** Approved reviews of one product with no reply from this vendor
       *  (AECI-1179, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11c.16). */
      readonly type: 'reviews';
      readonly key: string;
      readonly product: ProductClaimCount['product'];
      readonly count: number;
      readonly link: NeedsItemLink;
    }
  | {
      readonly type: 'reviewsMore';
      readonly key: string;
      readonly products: number;
      readonly link: NeedsItemLink;
    }
  | {
      readonly type: 'productGaps';
      readonly key: string;
      readonly product: VendorProduct;
      readonly fields: readonly ProductGapField[];
      readonly link: NeedsItemLink;
    }
  | {
      readonly type: 'productGapsMore';
      readonly key: string;
      readonly products: number;
      readonly link: NeedsItemLink;
    }
  | {
      readonly type: 'profileGaps';
      readonly key: string;
      readonly fields: readonly ProfileGapField[];
      readonly link: NeedsItemLink;
    }
  | {
      readonly type: 'seatInvites';
      readonly key: string;
      readonly count: number;
      readonly link: NeedsItemLink;
    }
  // ── AECI-1952: the kinds from `GET /api/vendor/needs` ──────────────────────
  | {
      /** Discussions with a message from the other company this seat has not read. */
      readonly type: 'unreadThreads';
      readonly key: string;
      readonly count: number;
      readonly link: NeedsItemLink;
    }
  | {
      /** Open data flow reports on the company's Sync Service pairs (Messages). */
      readonly type: 'reports';
      readonly key: string;
      readonly count: number;
      readonly link: NeedsItemLink;
    }
  | {
      /** People asking to join the company (Seats). Owner seats only. */
      readonly type: 'seatClaims';
      readonly key: string;
      readonly count: number;
      readonly link: NeedsItemLink;
    }
  | {
      /** License grants waiting for an owner's accept (Billing). Owner seats only. */
      readonly type: 'grants';
      readonly key: string;
      readonly count: number;
      readonly link: NeedsItemLink;
    }
  | {
      /** Products AEC Integrations proposed (Proposed products). Owner seats only. */
      readonly type: 'proposals';
      readonly key: string;
      readonly count: number;
      readonly link: NeedsItemLink;
    }
  | {
      /** Removals of the company's Sync Service pairs it can still object to (Messages). */
      readonly type: 'removals';
      readonly key: string;
      readonly count: number;
      readonly link: NeedsItemLink;
    }
  | {
      /** Replies to reviews of one product that AEC Integrations did not publish. */
      readonly type: 'replies';
      readonly key: string;
      readonly product: ProductClaimCount['product'];
      readonly count: number;
      readonly link: NeedsItemLink;
    }
  | {
      readonly type: 'repliesMore';
      readonly key: string;
      readonly products: number;
      readonly link: NeedsItemLink;
    };

export interface NeedsInput {
  readonly me: VendorMeResponse;
  readonly integrations: readonly VendorIntegration[];
  /** AECI-2045 QA. The owner's own rows (`owned` on the same read), for the flows a
   *  Sync Service's owner has not answered. Omitted reads as none. */
  readonly ownedIntegrations?: readonly OwnedIntegration[];
  /** `false` while the integrations read is loading or has failed: no conflict
   *  or waiting row is claimed from a list we do not hold. */
  readonly integrationsReady: boolean;
  /** Pending invites, only meaningful when {@link canManageSeats}. */
  readonly seatInviteCount: number;
  readonly canManageSeats: boolean;
  /** Open contests in the Received list (AECI-1008). Seat-only, like the
   *  decision itself, so never gated on a capability. `0` until the read lands. */
  readonly contestsToDecide: number;
  /** Open protests in the Received list with no reply yet and the due date still
   *  ahead (AECI-1009). `0` until the read lands, and when omitted. */
  readonly protestsToReply?: number;
  /** `counterpart_added_unanswered` off the integrations read (AECI-1153). `0`
   *  until the read lands, and when omitted. */
  readonly counterpartAddedUnanswered?: number;
  /**
   * Per product, the approved reviews with no reply from this vendor (AECI-1179).
   * The caller lists every owned product: since AECI-1590 every claimed plan holds
   * `review.reply`, so no product is filtered by capability. Omitted or empty until
   * the reads land.
   */
  readonly reviewsToAnswer?: readonly ProductClaimCount[];
  /**
   * AECI-1952: `GET /api/vendor/needs`, or `null` until it lands (no row is claimed
   * from a read we do not hold). Omitted reads as `null`.
   */
  readonly needs?: VendorNeedsResponse | null;
  /** AECI-1952: the caller's seat is an owner seat (`me.seat_owner`). Seat claims,
   *  grants and proposals never show to a member, the tabs' rule. Omitted reads as
   *  `me.seat_owner`. */
  readonly isOwner?: boolean;
  /** AECI-1952: the tier's threads switch (`me.threads_enabled`). Off, there is no
   *  Discussions tab, so no unread row. Omitted reads as `me.threads_enabled`. */
  readonly threadsEnabled?: boolean;
  /** The `attestation.author` capability, the gate the Integrations tab uses
   *  (AECI-623). */
  readonly canAttest: boolean;
  readonly canEditProducts: boolean;
  readonly canEditProfile: boolean;
}

export interface NeedsList {
  readonly now: readonly NeedsItem[];
  readonly worthDoing: readonly NeedsItem[];
  /** No editing capability at all: the section shows the paused notice above
   *  the bands. Worth doing then holds seat invites only, because seat management
   *  is never capability-gated (`STAGE_2_PAID_TIERS_SPEC.md` §4.3). */
  readonly paused: boolean;
}

/** What "Needs you now" is built from: the fields of {@link NeedsInput} the tabs share. */
export type NeedsNowInput = Pick<
  NeedsInput,
  | 'me'
  | 'integrations'
  | 'integrationsReady'
  | 'contestsToDecide'
  | 'protestsToReply'
  | 'counterpartAddedUnanswered'
  | 'needs'
  | 'isOwner'
  | 'threadsEnabled'
>;

/**
 * "Needs you now" (AECI-1952, §6.26): the work that waits on the vendor and that only
 * the vendor can do. The Overview's first group and the source of every tab count
 * ({@link needsTabCounts}), so a tab and the list cannot disagree.
 *
 * In order: conflicts, change requests to decide, appeals to reply to, rows another
 * company added, then the `GET /api/vendor/needs` kinds: proposed products, license
 * grants, people asking to join, unread discussions, data flow reports. Corrections are
 * not here since AECI-1952 (ruled 2026-12-16): AEC Integrations answers them, so they
 * are "Worth doing" reading.
 */
export function buildNeedsNow(input: NeedsNowInput): NeedsItem[] {
  const { me } = input;
  const now: NeedsItem[] = [];

  if (input.integrationsReady) {
    for (const row of conflictsByProduct(input.integrations).byProduct) {
      now.push({
        type: 'conflict',
        key: `conflict:${row.product.id}`,
        product: row.product,
        count: row.count,
        link: linkFor(
          input.integrations,
          row.product,
          (claim) => claim.agreement === 'conflict',
          'disagreement',
          'change-requests',
        ),
      });
    }
  }

  if (input.contestsToDecide > 0) {
    now.push({
      type: 'contests',
      key: 'contests',
      count: input.contestsToDecide,
      link: { kind: 'messages' },
    });
  }

  if ((input.protestsToReply ?? 0) > 0) {
    now.push({
      type: 'protests',
      key: 'protests',
      count: input.protestsToReply ?? 0,
      link: { kind: 'messages' },
    });
  }

  const added = input.counterpartAddedUnanswered ?? 0;
  if (input.integrationsReady && added > 0) {
    now.push({
      type: 'addedRows',
      key: 'added-rows',
      count: added,
      link: addedRowsLink(input.integrations),
    });
  }

  const needs = input.needs ?? null;
  if (needs) {
    // Owner-only kinds never show to a member seat, the tabs' rule (`vendor-nav.ts`).
    // The server sends 0 to a member as well; this is the second lock.
    const owner = input.isOwner ?? me.seat_owner;
    const threads = input.threadsEnabled ?? me.threads_enabled === true;
    const one = (
      type: 'proposals' | 'grants' | 'seatClaims' | 'unreadThreads' | 'reports',
      count: number,
      link: NeedsItemLink,
    ) => {
      if (count > 0) now.push({ type, key: type, count, link });
    };
    if (owner) {
      one('proposals', needs.proposals, { kind: 'proposals' });
      one('grants', needs.license_grants, { kind: 'billing' });
      one('seatClaims', needs.seat_claims, { kind: 'seats' });
    }
    if (threads) one('unreadThreads', needs.unread_threads, { kind: 'threads', unread: true });
    one('reports', needs.reports_to_answer, { kind: 'messages' });
  }

  return now;
}

/** The vendor-row tabs that carry a count (AECI-1952). Overview, Profile and Changes
 *  never do. */
export type NeedsTab = 'products' | 'messages' | 'threads' | 'seats' | 'billing' | 'proposals';

/** The vendor-row tab a "Needs you now" item is answered on. */
export function needsTabOf(item: NeedsItem): NeedsTab | null {
  switch (item.type) {
    case 'conflict':
    case 'addedRows':
      return 'products';
    case 'contests':
    case 'protests':
    case 'reports':
      return 'messages';
    case 'unreadThreads':
      return 'threads';
    case 'seatClaims':
      return 'seats';
    case 'grants':
      return 'billing';
    case 'proposals':
      return 'proposals';
    default:
      return null;
  }
}

/**
 * Each tab's count: the sum of the counts of the "Needs you now" items it answers
 * (AECI-1952, §6.26). Built from {@link buildNeedsNow}, the list's own first group, so
 * the tab and the list cannot disagree. "Worth doing" adds nothing. A tab with nothing
 * is absent, never `0`.
 *
 * Products sums the per-product conflict rows. An owns-both integration's conflict is
 * filed under both of its products (AECI-993), so it counts once per product row here,
 * exactly as the rows the vendor sees do.
 */
export function needsTabCounts(now: readonly NeedsItem[]): Partial<Record<NeedsTab, number>> {
  const out: Partial<Record<NeedsTab, number>> = {};
  for (const item of now) {
    const tab = needsTabOf(item);
    if (tab === null || !('count' in item)) continue;
    out[tab] = (out[tab] ?? 0) + item.count;
  }
  return out;
}

/**
 * The ordered list. "Needs you now" is {@link buildNeedsNow}. "Worth doing" is waiting
 * positions, reviews to answer, removals to object to, replies not published, open
 * corrections, product gaps, the company profile, then seat invites. Each edit row is
 * gated on the capability that would let the vendor act on it.
 */
export function buildNeedsItems(input: NeedsInput): NeedsList {
  const { me } = input;
  const now = buildNeedsNow(input);
  const worthDoing: NeedsItem[] = [];

  const paused = !input.canAttest && !input.canEditProducts && !input.canEditProfile;

  if (input.canAttest && input.integrationsReady) {
    // AECI-1355: plans are per product, so a vendor-level `canAttest` can hold
    // while this integration's own endpoints are Free. Count only the rows the
    // server's `requireAttestationCapability` would accept an answer on.
    const answerable = input.integrations.filter((i) => integrationCanAuthor(i, me.products));
    // AECI-2045 QA: a Sync Service's unanswered owner flows are waiting rows too, under
    // the Sync Service product, so the overview agrees with its Integrations tab.
    const ownerWaiting = ownerFlowsWaitingByProduct(me.products, input.ownedIntegrations ?? []);
    const ownerIds = new Set(ownerWaiting.map((row) => row.product.id));
    const waiting = [
      ...waitingByProduct(answerable).byProduct.filter((row) => !ownerIds.has(row.product.id)),
      ...ownerWaiting.map((row) => {
        const endpoint = waitingByProduct(answerable).byProduct.find(
          (e) => e.product.id === row.product.id,
        );
        return endpoint ? { ...row, count: row.count + endpoint.count } : row;
      }),
    ].sort((a, b) => b.count - a.count);
    for (const row of waiting.slice(0, PRODUCT_ROW_CAP)) {
      worthDoing.push({
        type: 'waiting',
        key: `waiting:${row.product.id}`,
        product: row.product,
        count: row.count,
        link: ownerIds.has(row.product.id)
          ? { kind: 'integrations', productSlug: row.product.slug }
          : linkFor(
              answerable.filter((i) => i.attestable),
              row.product,
              (claim) => claim.mine.length === 0,
              'needs_answer',
              'data-shared',
            ),
      });
    }
    if (waiting.length > PRODUCT_ROW_CAP) {
      worthDoing.push({
        type: 'waitingMore',
        key: 'waiting:more',
        products: waiting.length - PRODUCT_ROW_CAP,
        link: { kind: 'products' },
      });
    }
  }

  // AECI-1179: one row per product with unanswered reviews, most first. Not paused
  // by the edit gates above: `review.reply` is its own capability, and every
  // claimed plan holds it since AECI-1590, so the caller no longer filters.
  const reviews = (input.reviewsToAnswer ?? [])
    .filter((r) => r.count > 0)
    .slice()
    .sort((a, b) => b.count - a.count);
  for (const row of reviews.slice(0, PRODUCT_ROW_CAP)) {
    worthDoing.push({
      type: 'reviews',
      key: `reviews:${row.product.id}`,
      product: row.product,
      count: row.count,
      link: { kind: 'productReviews', productSlug: row.product.slug },
    });
  }
  if (reviews.length > PRODUCT_ROW_CAP) {
    worthDoing.push({
      type: 'reviewsMore',
      key: 'reviews:more',
      products: reviews.length - PRODUCT_ROW_CAP,
      link: { kind: 'products' },
    });
  }

  // AECI-1952: removals of the company's Sync Service pairs it can still object to.
  // Worth doing: the pair is already off the site, and an objection is optional.
  const removals = input.needs?.removals_to_object ?? 0;
  if (removals > 0) {
    worthDoing.push({
      type: 'removals',
      key: 'removals',
      count: removals,
      link: { kind: 'messages' },
    });
  }

  // AECI-1952: replies AEC Integrations did not publish, one row per product, most
  // first. The vendor can change one and send it again.
  const replies = (input.needs?.replies_not_published ?? [])
    .filter((r) => r.count > 0)
    .slice()
    .sort((a, b) => b.count - a.count);
  for (const row of replies.slice(0, PRODUCT_ROW_CAP)) {
    worthDoing.push({
      type: 'replies',
      key: `replies:${row.product.id}`,
      product: row.product,
      count: row.count,
      link: { kind: 'productReviews', productSlug: row.product.slug, reply: 'rejected' },
    });
  }
  if (replies.length > PRODUCT_ROW_CAP) {
    worthDoing.push({
      type: 'repliesMore',
      key: 'replies:more',
      products: replies.length - PRODUCT_ROW_CAP,
      link: { kind: 'products' },
    });
  }

  // Open corrections. In "Worth doing" since AECI-1952 (ruled 2026-12-16): AEC
  // Integrations reviews them, so the vendor can read them but not act. No tab count.
  const targetNames = new Map<string, string>([
    [me.vendor.id, me.vendor.company_name],
    ...me.products.map((p) => [p.id, p.name] as const),
  ]);
  for (const request of openCorrections(me.requests).items) {
    worthDoing.push({
      type: 'correction',
      key: `correction:${request.id}`,
      request,
      targetName: targetNames.get(request.target_id) ?? null,
      link: { kind: 'messages' },
    });
  }

  if (input.canEditProducts) {
    const incomplete = me.products
      .map((product) => ({ product, fields: productGaps(product) }))
      .filter((p) => p.fields.length > 0);
    for (const { product, fields } of incomplete.slice(0, PRODUCT_ROW_CAP)) {
      worthDoing.push({
        type: 'productGaps',
        key: `product:${product.id}`,
        product,
        fields,
        link: fields.includes('categories')
          ? { kind: 'productCategories', productSlug: product.slug }
          : { kind: 'productProfile', productSlug: product.slug },
      });
    }
    if (incomplete.length > PRODUCT_ROW_CAP) {
      worthDoing.push({
        type: 'productGapsMore',
        key: 'product:more',
        products: incomplete.length - PRODUCT_ROW_CAP,
        link: { kind: 'products' },
      });
    }
  }

  if (input.canEditProfile) {
    const fields = profileGaps(me.vendor);
    if (fields.length > 0) {
      worthDoing.push({ type: 'profileGaps', key: 'profile', fields, link: { kind: 'profile' } });
    }
  }

  if (input.canManageSeats && input.seatInviteCount > 0) {
    worthDoing.push({
      type: 'seatInvites',
      key: 'seats',
      count: input.seatInviteCount,
      link: { kind: 'seats' },
    });
  }

  // No filter when paused: every edit-gated row above is already off, and seat
  // invites stay, because a lapsed owner can still re-send or revoke them.
  return { now, worthDoing, paused };
}

/**
 * Query params for an item's link, or `null`. Integrations rows land on the tab
 * already filtered to the state they count (AECI-999 / `STAGE_2_ATTESTATIONS_SPEC.md`
 * §6.3), so "2 in conflict" opens on the two conflicts, not on every integration.
 */
export function linkQueryParams(link: NeedsItemLink): Readonly<Record<string, string>> | null {
  if (link.kind === 'integrations' && link.status) return { status: link.status };
  // AECI-1952: Discussions opens on Unread, a Reviews tab on the reply filter.
  if (link.kind === 'threads' && link.unread) return { status: 'unread' };
  if (link.kind === 'productReviews' && link.reply) return { reply: link.reply };
  return null;
}

/** The fragment for an item's link, or `null`. An integration page lands on the
 *  section that holds what the row counts. */
export function linkFragment(link: NeedsItemLink): string | null {
  return link.kind === 'integration' ? link.fragment : null;
}

type Claim = VendorIntegration['claims'][number];

/**
 * The link for a per-product row (§6.17.1): the integration page when every
 * counted row sits on ONE integration. Otherwise the product's tab, filtered to
 * `status` only when every counted integration is in that status, so the filter
 * shows exactly what the row counts; else unfiltered, so none is hidden. Retired
 * rows are skipped, as {@link tally} skips them.
 */
function linkFor(
  integrations: readonly VendorIntegration[],
  product: ProductClaimCount['product'],
  match: (claim: Claim) => boolean,
  status: 'disagreement' | 'needs_answer',
  fragment: 'data-shared' | 'change-requests',
): NeedsItemLink {
  const counted = integrations.filter(
    (i) => !i.retired_at && i.context_product.id === product.id && i.claims.some(match),
  );
  return (
    pageOrTab(counted, status, fragment) ?? { kind: 'integrations', productSlug: product.slug }
  );
}

/** The status the list's chips would give an integration, by the SAME rule. The
 *  three keys used here come before every contest-dependent key, so no contests
 *  are needed to decide them. `canAuthor` is true because this only picks a link
 *  target. Whether an item shows at all is decided from the overview's own inputs. */
function listStatus(integration: VendorIntegration): IntegrationStatusKey {
  return integrationStatus(integration, {
    contests: { submitted: [], received: [] },
    canAuthor: true,
    now: new Date().toISOString(),
  });
}

function pageOrTab(
  counted: readonly VendorIntegration[],
  status: 'disagreement' | 'needs_answer' | 'needs_decision',
  fragment: 'data-shared' | 'change-requests',
): NeedsItemLink | null {
  const first = counted[0];
  if (!first) return null;
  const ids = new Set(counted.map((i) => i.id));
  if (ids.size === 1) {
    return {
      kind: 'integration',
      productSlug: first.context_product.slug,
      integrationId: first.id,
      fragment,
    };
  }
  const products = new Set(counted.map((i) => i.context_product.id));
  if (products.size !== 1) return null;
  return counted.every((i) => listStatus(i) === status)
    ? { kind: 'integrations', productSlug: first.context_product.slug, status }
    : { kind: 'integrations', productSlug: first.context_product.slug };
}

/** Where the "rows another company added" row goes: the one integration, the one
 *  product's tab (filtered when that matches exactly), or the product list. */
function addedRowsLink(integrations: readonly VendorIntegration[]): NeedsItemLink {
  const counted = integrations.filter(
    (i) => i.attestable && !i.retired_at && i.claims.some(isAwaitingCounterpartAnswer),
  );
  return pageOrTab(counted, 'needs_decision', 'change-requests') ?? { kind: 'products' };
}

/** The relative `routerLink` commands for an item, from the overview route. */
export function linkCommands(link: NeedsItemLink): readonly string[] {
  switch (link.kind) {
    case 'integrations':
      return ['..', 'products', link.productSlug, 'integrations'];
    case 'integration':
      return ['..', 'products', link.productSlug, 'integrations', link.integrationId];
    case 'productProfile':
      return ['..', 'products', link.productSlug, 'profile'];
    case 'productCategories':
      return ['..', 'products', link.productSlug, 'categories'];
    case 'productReviews':
      return ['..', 'products', link.productSlug, 'reviews'];
    case 'products':
      return ['..', 'products'];
    case 'profile':
      return ['..', 'profile'];
    case 'messages':
      return ['..', 'messages'];
    case 'seats':
      return ['..', 'seats'];
    case 'threads':
      return ['..', 'threads'];
    case 'billing':
      return ['..', 'billing'];
    case 'proposals':
      return ['..', 'proposals'];
  }
}
