/**
 * `VendorPortalStore` (AECI-628 / RT-3) — the single owner of vendor-portal
 * state, and the seam every later Real-Time sub-issue writes through.
 *
 * ── WHY A STORE AT ALL ──────────────────────────────────────────────────────
 * Before this, three sections each fetched their own endpoint in
 * `afterNextRender` and kept the answer in a private signal
 * (`vendor-seat-roster.ts`, `vendor-integrations-section.ts`,
 * `vendor-notifications-list.ts`). That is fine for a page that loads once and
 * never changes underneath the reader. AECI-516 makes the portal revalidate on a
 * cadence (RT-4) and mutate optimistically (RT-5), and both need ONE owner: a
 * poll cannot "refresh the integrations tab" if the integrations tab is the only
 * thing that has ever seen the list, and an optimistic patch cannot be rolled
 * back to an exact prior value if the prior value lives in a component that the
 * tab switch already destroyed.
 *
 * ── WHY IT IS NOT `providedIn: 'root'` ──────────────────────────────────────
 * The dev-only preview (`preview/vendor-dashboard/`) shadows {@link VendorApi}
 * with `PreviewVendorApi` in a COMPONENT `providers` array, so the fixture-backed
 * fake is only visible from the element injector down. A root-provided store
 * would resolve `VendorApi` from the root environment injector instead, walk
 * straight past the shadow, and fire real network calls from a preview route that
 * has no vendor session. So the store is provided by the two surface owners that
 * also own the API binding: `VendorPage` (the real gated route) and
 * `VendorDashboardPreview`. That also keeps portal state out of the app-wide
 * injector, which matters because `/vendor` is the one never-edge-cached surface
 * and none of this may leak into a cacheable SSR component.
 *
 * ── SSR ─────────────────────────────────────────────────────────────────────
 * The store NEVER fetches on its own. `seed()` is a synchronous signal write fed
 * by `vendorMeResolver`'s already-resolved payload, and every network path
 * (`ensure` / `revalidate` / `reload`) is only reachable from `afterNextRender`
 * or a user event. Nothing here touches `window` or `document`.
 *
 * ── THE RULE THAT IS EASY TO GET WRONG ──────────────────────────────────────
 * A revalidation must never clobber an in-flight edit. A section with unsaved
 * changes registers itself with {@link markDirty}; while it is registered, a
 * refetch of the resource behind it is STASHED rather than applied, the section
 * is reported by {@link isStale}, and the user gets an explicit
 * {@link reload} to take the server's copy. Silently replacing a half-typed form
 * with server state is worse than being stale.
 *
 * Deferral is necessarily per RESOURCE, not per section: `profile`, `products`
 * and `requests` are three sections of ONE `GET /api/vendor/me` payload, so
 * holding one holds all three. `reload(section)` therefore discards the unsaved
 * edits of that whole section. Under the §8.1 concierge onboarding model that is
 * roughly one actively-editing seat per vendor, so two sections dirty at once is
 * not a launch scenario; a section that keeps its edits anyway (the form-local
 * guard in `vendor-profile-form.ts` / `vendor-product-form.ts`) re-registers as
 * dirty on its next change.
 */
import {
  Injectable,
  computed,
  inject,
  signal,
  type Signal,
  type WritableSignal,
} from '@angular/core';

import type {
  ListVendorContestsResponse,
  PendingSeatClaim,
  OwnedIntegration,
  VendorIntegration,
  VendorMeResponse,
  VendorNotification,
  VendorSeat,
  ManageableSeatInvite,
  VendorChecklistResponse,
  VendorProductChecklistResponse,
  VendorAgreementAcceptance,
  VendorBillingResponse,
  VendorNeedsResponse,
} from '@aeci/shared';

import { NO_VENDOR_NEEDS } from '@aeci/shared';

import { VendorApi } from './vendor-api';
import { readVendorSuspended, type VendorSuspendedGate } from './vendor-gate';

/**
 * The client scope vocabulary from `docs/STAGE_2_REALTIME_SPEC.md` §3 — the same
 * ten keys `GET /api/vendor/updates` reports a cursor for (AECI-627; `contests`
 * since AECI-1008, `catalogue` since AECI-1083, `reviews` since AECI-1176, `threads`
 * since AECI-1538), so a caller
 * can hand the store exactly the scopes the cursor said moved.
 */
export type VendorPortalScope =
  | 'profile'
  | 'entitlement'
  | 'products'
  | 'integrations'
  | 'notifications'
  | 'requests'
  | 'contests'
  | 'catalogue'
  | 'reviews'
  | 'threads';

/** What the store actually holds, one per endpoint. Four scopes collapse onto
 *  `me` because they are four views of one payload. */
export type VendorPortalResource =
  | 'me'
  | 'integrations'
  | 'notifications'
  | 'seats'
  | 'contests'
  | 'catalogue'
  | 'reviews'
  | 'threads'
  | 'billing';

/** A user-facing section: the granularity at which unsaved edits are registered
 *  and at which a "reload this section" affordance is offered. */
export type VendorPortalSection =
  | 'profile'
  | 'products'
  | 'integrations'
  | 'notifications'
  | 'seats'
  | 'contests'
  | 'billing';

/**
 * Per-resource load state. Each resource gets its own because each has its own
 * endpoint and its own failure mode: an outage on `GET /api/vendor/seats` must
 * not make the integrations tab look broken.
 *
 * `refreshing` is deliberately distinct from `loading`: a background
 * revalidation of data we already hold must not blank the surface.
 */
export type VendorPortalStatus = 'idle' | 'loading' | 'refreshing' | 'loaded' | 'failed';

/** The shape behind each resource key, so {@link VendorPortalStore.apply} can be
 *  generic without any caller reaching for a cast. */
export interface VendorPortalData {
  me: VendorMeResponse | null;
  integrations: readonly VendorIntegration[];
  notifications: readonly VendorNotification[];
  seats: readonly VendorSeat[];
  /** `GET /api/vendor/contests` (AECI-1008): both lists, as one payload. */
  contests: ListVendorContestsResponse;
  /**
   * The `catalogue` scope's revision tick (AECI-1083). Not a payload: the Catalogue
   * tab's read is paged and filtered per product, so the store cannot hold "the"
   * catalogue. A moved cursor bumps this counter instead, and the tab re-reads the
   * page it has open. No section maps to it, so nothing ever stashes it.
   */
  catalogue: number;
  /**
   * The `reviews` scope's revision tick (AECI-1176, `STAGE_2_VENDOR_PORTAL_SPEC.md`
   * §11c.13). Not a payload, for the catalogue's reason: `GET /api/vendor/reviews`
   * is paged and filtered per product, so the Reviews tab (AECI-1179) owns its read
   * and re-reads its open page when this moves.
   */
  reviews: number;
  /**
   * The `threads` scope's revision tick (AECI-1538, `STAGE_2_ATTESTATIONS_SPEC.md`
   * §15.9). Not a payload: a thread is read per claim
   * (`GET /api/vendor/claims/:claimId/thread`), so the store cannot hold "the"
   * thread. The thread view (AECI-1539) re-reads the thread it has open when this
   * moves.
   */
  threads: number;
  /**
   * `GET /api/vendor/billing` (AECI-1390, E5.4): the owner-only Billing tab's
   * licenses and billing email. `null` until the tab first loads it. No scope maps
   * to it; a moved `entitlement` or `notifications` refetches it once loaded (see
   * `revalidate`).
   */
  billing: VendorBillingResponse | null;
}

/** The empty contests payload: the value before the first read, and the one a
 *  read-failure leaves in place if nothing ever loaded. */
const NO_CONTESTS: ListVendorContestsResponse = { submitted: [], received: [] };

/**
 * The handle {@link VendorPortalStore.apply} returns. An optimistic write ends
 * exactly one of three ways, and saying which is not optional — an unsettled
 * handle is a patch nobody ever confirmed.
 *
 * Shaped for AECI-630's attestation toggles: apply the local patch, then either
 * `reconcile()` against the `PUT` echo (which carries the recomputed
 * `agreement`, so the echo is the truth) or `rollback()` to the exact prior
 * value with a visible error.
 */
export interface VendorPortalMutation<T> {
  /** The server answered. Take its value (or splice it in) and settle. */
  reconcile(next: T | ((current: T) => T)): void;
  /**
   * The write failed. Restore the value captured before the patch.
   *
   * If anything else wrote the same resource in the meantime, the snapshot is no
   * longer a safe thing to restore (it would silently undo the other write), so
   * this falls back to re-reading the resource from the server instead of
   * guessing.
   */
  rollback(): void;
  /** The patch stands as applied. Settle without another write. */
  commit(): void;
}

/** Scope → the one endpoint that answers it. Four-to-one on `me` is the dedupe
 *  the §3 refetch map asks for. */
const SCOPE_RESOURCE: Readonly<Record<VendorPortalScope, VendorPortalResource>> = {
  profile: 'me',
  entitlement: 'me',
  products: 'me',
  requests: 'me',
  integrations: 'integrations',
  notifications: 'notifications',
  // AECI-1008: its own endpoint, `GET /api/vendor/contests`.
  contests: 'contests',
  // AECI-1083: a tick the Catalogue tab listens to, not an endpoint.
  catalogue: 'catalogue',
  // AECI-1176: a tick the Reviews tab listens to, not an endpoint.
  reviews: 'reviews',
  // AECI-1538: a tick the thread view (AECI-1539) listens to, not an endpoint.
  threads: 'threads',
};

/** Section → the resource whose refetch would replace what that section renders. */
const SECTION_RESOURCE: Readonly<Record<VendorPortalSection, VendorPortalResource>> = {
  profile: 'me',
  products: 'me',
  integrations: 'integrations',
  notifications: 'notifications',
  seats: 'seats',
  contests: 'contests',
  billing: 'billing',
};

const SECTIONS = Object.keys(SECTION_RESOURCE) as readonly VendorPortalSection[];

/**
 * The scopes whose movement refetches the checklists (AECI-1218,
 * `STAGE_2_REALTIME_SPEC.md` §2.3). "Looks right" and every edit move `profile` or
 * `products`, a claim or an attestation moves `integrations`, a plan change moves
 * `entitlement`. An `owner` contest, the vendor's own "not ours" included, moves only
 * `contests` and clears a row from the claim step (AECI-1225). `requests`,
 * `notifications` and `catalogue` feed no step.
 */
const CHECKLIST_SCOPES: ReadonlySet<VendorPortalScope> = new Set<VendorPortalScope>([
  'profile',
  'entitlement',
  'products',
  'integrations',
  'contests',
]);

// Intentionally NOT `providedIn: 'root'`: see the "WHY IT IS NOT root" note in
// the header. The store is provided by `VendorPage` and `VendorDashboardPreview`
// so it resolves the same `VendorApi` binding its surface does.
// eslint-disable-next-line @angular-eslint/use-injectable-provided-in -- surface-scoped so the preview's VendorApi shadow applies
@Injectable()
export class VendorPortalStore {
  private readonly api = inject(VendorApi);

  // ── State ────────────────────────────────────────────────────────────────
  private readonly state = {
    me: signal<VendorMeResponse | null>(null),
    integrations: signal<readonly VendorIntegration[]>([]),
    notifications: signal<readonly VendorNotification[]>([]),
    seats: signal<readonly VendorSeat[]>([]),
    contests: signal<ListVendorContestsResponse>(NO_CONTESTS),
    catalogue: signal(0),
    reviews: signal(0),
    threads: signal(0),
    billing: signal<VendorBillingResponse | null>(null),
  };

  private readonly statuses: Readonly<
    Record<VendorPortalResource, WritableSignal<VendorPortalStatus>>
  > = {
    me: signal<VendorPortalStatus>('idle'),
    integrations: signal<VendorPortalStatus>('idle'),
    notifications: signal<VendorPortalStatus>('idle'),
    seats: signal<VendorPortalStatus>('idle'),
    contests: signal<VendorPortalStatus>('idle'),
    catalogue: signal<VendorPortalStatus>('idle'),
    reviews: signal<VendorPortalStatus>('idle'),
    threads: signal<VendorPortalStatus>('idle'),
    billing: signal<VendorPortalStatus>('idle'),
  };

  /**
   * Bumped on EVERY write to a resource, from any path. It is what lets
   * {@link VendorPortalMutation.rollback} tell "nothing happened since my patch,
   * the snapshot is safe" from "someone else wrote, unwinding would corrupt".
   */
  private readonly versions: Record<VendorPortalResource, number> = {
    me: 0,
    integrations: 0,
    notifications: 0,
    seats: 0,
    contests: 0,
    catalogue: 0,
    reviews: 0,
    threads: 0,
    billing: 0,
  };

  /** Fresh server payloads held back because a dirty section is rendering the
   *  resource they would replace. Values are read back through {@link adoptStash}. */
  private readonly stashed = signal<ReadonlyMap<VendorPortalResource, unknown>>(new Map());
  /** The resource's write version when the stashed read was SENT. A write after
   *  that (a save echo, even one that landed while the read was in flight) makes
   *  the stash older than what is shown, so {@link releaseDirty} must not adopt it. */
  private readonly stashedAt = new Map<VendorPortalResource, number>();

  /**
   * Sections with unsaved edits, keyed by section then by an owner token.
   *
   * The owner token exists because "products" is not one form: the section
   * renders one `VendorProductForm` per owned product, and a bare
   * `clearDirty('products')` from a clean sibling would drop a dirty form's
   * registration and let the next poll overwrite it. Callers with one instance
   * per section (the profile form) let it default to the section name.
   */
  private readonly dirty = signal<ReadonlyMap<VendorPortalSection, ReadonlySet<string>>>(new Map());

  /** Resources that have completed at least one successful read, so a later
   *  refetch reports `refreshing` rather than blanking the surface. */
  private readonly loadedOnce = new Set<VendorPortalResource>();

  /** One in-flight request per resource. Two overlapping `revalidate` calls for
   *  the same endpoint share this promise instead of racing two round trips. */
  private readonly inFlight = new Map<VendorPortalResource, Promise<void>>();

  // ── Public reads ─────────────────────────────────────────────────────────

  /** `GET /api/vendor/me`: vendor + entitlement + owned products + request
   *  status. `null` until {@link seed} runs (a non-vendor never gets this far). */
  readonly me: Signal<VendorMeResponse | null> = this.state.me.asReadonly();

  private readonly suspendedSig = signal<VendorSuspendedGate | null>(null);
  /**
   * Set when a read answers `403 VENDOR_SUSPENDED` while the portal is open (AECI-1623).
   * `VendorPage` swaps the dashboard for the notice on it, and `VendorLiveSync` stops.
   */
  readonly suspended: Signal<VendorSuspendedGate | null> = this.suspendedSig.asReadonly();
  /**
   * The tier's threads release switch, from `me.threads_enabled` (AECI-1553,
   * `STAGE_2_ATTESTATIONS_SPEC.md` §15.16). False until `me` loads. Off, the portal
   * renders no thread panel, no Discussions entry and no thread page, and never
   * calls a thread route, which would answer `404` anyway.
   */
  readonly threadsEnabled = computed(() => this.state.me()?.threads_enabled === true);
  readonly integrations: Signal<readonly VendorIntegration[]> =
    this.state.integrations.asReadonly();
  readonly notifications: Signal<readonly VendorNotification[]> =
    this.state.notifications.asReadonly();
  readonly seats: Signal<readonly VendorSeat[]> = this.state.seats.asReadonly();
  /** Field contests, both sides (AECI-1008 / §11b). */
  readonly contests: Signal<ListVendorContestsResponse> = this.state.contests.asReadonly();
  /**
   * Bumped each time the `catalogue` cursor moves (AECI-1083). The Catalogue tab
   * re-reads its open page on a change, or, with a mapping form open, offers a
   * reload instead of replacing what the vendor is editing.
   */
  readonly catalogueRevision: Signal<number> = this.state.catalogue.asReadonly();
  /** Bumped each time the `reviews` cursor moves (AECI-1176). The Reviews tab
   *  (AECI-1179) re-reads its open page on a change. */
  readonly reviewsRevision: Signal<number> = this.state.reviews.asReadonly();
  /** Bumped each time the `threads` cursor moves (AECI-1538). The thread view
   *  (`aec-integration-row-thread`, AECI-1539) re-reads its open thread on a change. */
  readonly threadsRevision: Signal<number> = this.state.threads.asReadonly();

  /**
   * Half-typed thread messages, keyed by claim id (AECI-1551). A Change requests
   * item is re-created when the row changes kind, for example when an answer of No
   * turns an added row into a disagreement, and the thread inside it with it. The
   * draft lives here so it outlives that remount, and so the inline thread and the
   * thread's own page share one draft. A sent message clears its entry.
   */
  private readonly threadDraftMap = signal<ReadonlyMap<string, string>>(new Map());

  /** The draft for one row's thread, `''` when there is none. */
  threadDraft(claimId: string): string {
    return this.threadDraftMap().get(claimId) ?? '';
  }

  /** Set or, with `''`, clear one row's thread draft. */
  setThreadDraft(claimId: string, text: string): void {
    const current = this.threadDraftMap();
    if ((current.get(claimId) ?? '') === text) return;
    const next = new Map(current);
    if (text === '') next.delete(claimId);
    else next.set(claimId, text);
    this.threadDraftMap.set(next);
  }
  /** The Billing tab's payload (AECI-1390). Owner seats only: the tab never asks
   *  for it on a member seat, so it stays `null` there. */
  readonly billing: Signal<VendorBillingResponse | null> = this.state.billing.asReadonly();
  /**
   * The agreements the company accepted (`GET /api/vendor/billing/acceptances`).
   * A plain signal on the `billing` fetch, for the reason the seat signals below
   * are: it loads with the licenses, on the same tab, and nothing edits it.
   */
  private readonly acceptanceRows = signal<readonly VendorAgreementAcceptance[]>([]);
  readonly acceptances: Signal<readonly VendorAgreementAcceptance[]> =
    this.acceptanceRows.asReadonly();

  /**
   * The two other halves of `GET /api/vendor/seats` (AECI-664 / §11a).
   *
   * Plain signals rather than entries in `state`, deliberately: they arrive on
   * the SAME fetch as the roster, so they already share its status, its version
   * counter and its dirty-section deferral. Giving them their own resource keys
   * would add three kinds of bookkeeping to express one thing that cannot load
   * separately.
   *
   * `canManageSeats` is the SERVER's verdict on the caller's `profiles.seat_owner`
   * — never re-derived here from the roster. The UI's enabled state and the 403
   * its write would get have to come from one source, the same rule
   * `vendor-capabilities.ts` follows for entitlement capabilities.
   */
  private readonly invites = signal<readonly ManageableSeatInvite[]>([]);
  private readonly manageSeats = signal(false);
  readonly seatInvites: Signal<readonly ManageableSeatInvite[]> = this.invites.asReadonly();
  readonly canManageSeats: Signal<boolean> = this.manageSeats.asReadonly();
  /**
   * Claims routed to this company's owners (AECI-1368 / §11a.10), the "Wants to
   * join" list. Same fetch as the roster, so a plain signal like the two above. The
   * server sends rows to owner seats only; a member seat always holds `[]`.
   */
  private readonly claims = signal<readonly PendingSeatClaim[]>([]);
  readonly pendingSeatClaims: Signal<readonly PendingSeatClaim[]> = this.claims.asReadonly();

  /**
   * The rows the vendor owns that the attestable list does not carry (AECI-1089):
   * its owned evidenced pairs, and owned `integrations` rows on which it holds no
   * endpoint. They arrive on the SAME `GET /api/vendor/integrations` fetch, so they
   * share its status and cursor scope. A plain signal for the reason the two seat
   * signals above are one: a separate resource key would add bookkeeping for data
   * that cannot load separately. No form edits these rows, so no dirty section can
   * be holding them.
   */
  // ── The checklists (AECI-1218, `STAGE_2_PAID_TIERS_SPEC.md` §13.10) ──────
  //
  // Kept OUTSIDE the resource machinery on purpose. No scope maps to them (they
  // add no cursor, §2.3), no form edits them so nothing can hold them dirty, and a
  // failed read must not hold back any cursor in `VendorLiveSync`. They refetch on
  // the back of a moved `profile`, `entitlement`, `products` or `integrations`
  // scope, and only once loaded: the never-from-cold rule `contests` follows.

  private readonly checklistData = signal<VendorChecklistResponse | null>(null);
  private readonly checklistStatusSig = signal<VendorPortalStatus>('idle');
  private checklistInFlight: Promise<void> | null = null;
  /** `GET /api/vendor/checklist`: the vendor steps plus one score per product. */
  readonly checklist: Signal<VendorChecklistResponse | null> = this.checklistData.asReadonly();
  readonly checklistStatus: Signal<VendorPortalStatus> = this.checklistStatusSig.asReadonly();
  readonly checklistLoading = computed(() => isPending(this.checklistStatus()));
  readonly checklistFailed = computed(() => this.checklistStatus() === 'failed');

  /** `GET /api/vendor/products/:id/checklist`, keyed by product id. Only the
   *  products whose page has been opened are here. */
  private readonly productChecklistData = signal<
    ReadonlyMap<string, VendorProductChecklistResponse>
  >(new Map());
  private readonly productChecklistStatus = signal<ReadonlyMap<string, VendorPortalStatus>>(
    new Map(),
  );
  private readonly productChecklistInFlight = new Map<string, Promise<void>>();
  readonly productChecklists: Signal<ReadonlyMap<string, VendorProductChecklistResponse>> =
    this.productChecklistData.asReadonly();
  /** One product's checklist read state. `idle` until its page asks. */
  productChecklistStatusOf(productId: string): VendorPortalStatus {
    return this.productChecklistStatus().get(productId) ?? 'idle';
  }

  // ── "What needs you" counts (AECI-1952, `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.26) ──
  //
  // `GET /api/vendor/needs`: one count per kind of pending work no other read carries
  // (unread discussions, data flow reports, removals, seat claims, license grants,
  // proposals, rejected review replies). The Overview's list and the tab counts read
  // it. Outside the resource machinery for the checklists' reasons: no scope maps to
  // it, no form edits it, and a failed read must hold back no cursor. It refetches
  // whenever ANY scope moves (`revalidate`), when the tab is visible again
  // (`VendorLiveSync`), and after a portal write that changes a kind
  // ({@link refreshNeeds}). Never from cold: the shell ensures it after first render.

  private readonly needsData = signal<VendorNeedsResponse | null>(null);
  private readonly needsStatusSig = signal<VendorPortalStatus>('idle');
  private needsInFlight: Promise<void> | null = null;
  private needsAgain: Promise<void> | null = null;
  /** The last good counts, `null` until the first read lands. A failed refetch keeps
   *  the last good value, as every other read here does. */
  readonly needs: Signal<VendorNeedsResponse | null> = this.needsData.asReadonly();
  readonly needsStatus: Signal<VendorPortalStatus> = this.needsStatusSig.asReadonly();

  /** Load the counts if they have never been asked for. */
  ensureNeeds(): Promise<void> {
    if (this.needsStatusSig() !== 'idle') return this.needsInFlight ?? Promise.resolve();
    return this.fetchNeeds();
  }

  /**
   * Refetch the counts once they have loaded. Called by {@link revalidate} on any moved
   * scope, by `VendorLiveSync` when the tab is visible again, and by a portal write that
   * changes a kind (a thread opened, a report decided, a claim answered, a grant
   * accepted, a proposal decided, a reply resubmitted). Never rejects.
   */
  refreshNeeds(): Promise<void> {
    if (this.needsStatusSig() === 'idle') return Promise.resolve();
    // A read already in flight may have left before the write that asked for this one,
    // so it cannot answer for it. Chain one more read behind it.
    if (this.needsInFlight) {
      this.needsAgain ??= this.needsInFlight.then(() => {
        this.needsAgain = null;
        return this.fetchNeeds();
      });
      return this.needsAgain;
    }
    return this.fetchNeeds();
  }

  private fetchNeeds(): Promise<void> {
    if (this.needsInFlight) return this.needsInFlight;
    const run = (async () => {
      this.needsStatusSig.set(this.needsData() ? 'refreshing' : 'loading');
      try {
        const next = await this.api.getNeeds();
        // Defaulted for deploy skew: an API that predates a field reads as none.
        this.needsData.set({ ...NO_VENDOR_NEEDS, ...next });
        this.needsStatusSig.set('loaded');
      } catch (err) {
        this.needsStatusSig.set('failed');
        const suspended = readVendorSuspended(err);
        if (suspended) this.markSuspended(suspended);
      }
    })();
    this.needsInFlight = run;
    void run.finally(() => {
      if (this.needsInFlight === run) this.needsInFlight = null;
    });
    return run;
  }

  private readonly owned = signal<readonly OwnedIntegration[]>([]);
  readonly ownedIntegrations: Signal<readonly OwnedIntegration[]> = this.owned.asReadonly();

  /**
   * `counterpart_added_unanswered` (AECI-1153 / `STAGE_2_ATTESTATIONS_SPEC.md` §7.6):
   * distinct rows another company added that the caller has not answered, counted
   * server-side so an owns-both integration counts once (AECI-993). It rides the
   * same fetch as the list, so it shares its status and cursor scope, like
   * {@link ownedIntegrations}. The overview's "What needs you" reads it.
   */
  private readonly counterpartAdded = signal(0);
  readonly counterpartAddedUnanswered: Signal<number> = this.counterpartAdded.asReadonly();

  /**
   * Bumped each time a SERVER read of `integrations` or `contests` lands (a
   * revalidation from the live cursor, a write's follow-up revalidate, a reload),
   * and never by a local `apply()`. The integration detail page refetches its own
   * filtered contests on these, the §2.3 rule of `STAGE_2_REALTIME_SPEC.md`,
   * without re-reading on every optimistic toggle (§6.17.6).
   */
  private readonly serverReads = {
    integrations: signal(0),
    contests: signal(0),
  };
  readonly integrationsServerRevision: Signal<number> = this.serverReads.integrations.asReadonly();
  readonly contestsServerRevision: Signal<number> = this.serverReads.contests.asReadonly();

  readonly meStatus: Signal<VendorPortalStatus> = this.statuses.me.asReadonly();
  readonly integrationsStatus: Signal<VendorPortalStatus> = this.statuses.integrations.asReadonly();
  readonly notificationsStatus: Signal<VendorPortalStatus> =
    this.statuses.notifications.asReadonly();
  readonly seatsStatus: Signal<VendorPortalStatus> = this.statuses.seats.asReadonly();
  readonly contestsStatus: Signal<VendorPortalStatus> = this.statuses.contests.asReadonly();
  readonly billingStatus: Signal<VendorPortalStatus> = this.statuses.billing.asReadonly();

  /** "Nothing to show yet". `idle` counts: a lazy section paints its loading
   *  state during SSR, before `afterNextRender` has asked for anything. */
  readonly integrationsLoading = computed(() => isPending(this.integrationsStatus()));
  readonly notificationsLoading = computed(() => isPending(this.notificationsStatus()));
  readonly seatsLoading = computed(() => isPending(this.seatsStatus()));
  readonly contestsLoading = computed(() => isPending(this.contestsStatus()));
  readonly billingLoading = computed(() => isPending(this.billingStatus()));

  readonly meFailed = computed(() => this.meStatus() === 'failed');
  readonly integrationsFailed = computed(() => this.integrationsStatus() === 'failed');
  readonly notificationsFailed = computed(() => this.notificationsStatus() === 'failed');
  readonly seatsFailed = computed(() => this.seatsStatus() === 'failed');
  readonly contestsFailed = computed(() => this.contestsStatus() === 'failed');
  readonly billingFailed = computed(() => this.billingStatus() === 'failed');
  /** Always `false` in practice: bumping a counter cannot fail. Exposed so the
   *  live sync's exhaustive per-resource switch has something to read. */
  readonly catalogueFailed = computed(() => this.statuses.catalogue() === 'failed');
  /** Always `false` in practice, as {@link catalogueFailed}. */
  readonly reviewsFailed = computed(() => this.statuses.reviews() === 'failed');
  /** Always `false` in practice, as {@link catalogueFailed}. */
  readonly threadsFailed = computed(() => this.statuses.threads() === 'failed');

  /** Records a suspension a read has heard of. See {@link suspended}. */
  markSuspended(gate: VendorSuspendedGate): void {
    this.suspendedSig.set(gate);
  }

  // ── Seeding ──────────────────────────────────────────────────────────────

  /**
   * Adopt the payload `vendorMeResolver` already fetched (SSR, or TransferState
   * on hydration). The store never re-fetches `me` on load: doing so would spend
   * a second round trip on data that is in the HTML.
   *
   * A re-seed is a fresh navigation, not a background poll, so it applies even
   * over a dirty section. Handed the identical object it already holds, it is a
   * no-op, which is what keeps the resolver re-emitting on hydration from
   * resetting anything.
   */
  seed(me: VendorMeResponse): void {
    if (this.state.me() === me) return;
    this.write('me', me);
    this.loadedOnce.add('me');
    this.statuses.me.set('loaded');
    this.dropStash('me');
  }

  // ── Loading ──────────────────────────────────────────────────────────────

  /**
   * Load a resource if it has never been asked for. This is what the lazy
   * sections call from `afterNextRender`: the seat roster and the integrations
   * list are only mounted when their tab is open, and re-opening a tab should not
   * re-fetch what the store already holds.
   */
  ensure(resource: VendorPortalResource): Promise<void> {
    if (this.statuses[resource]() !== 'idle') {
      return this.inFlight.get(resource) ?? Promise.resolve();
    }
    return this.fetch(resource);
  }

  /**
   * Refetch whatever the given scopes map onto. `profile`, `entitlement`,
   * `products` and `requests` collapse to a single `GET /api/vendor/me`, and two
   * overlapping calls for the same endpoint share one request.
   *
   * Resolves once every affected request has settled. It never rejects: a failed
   * resource reports `failed` on its own status and leaves the last good value in
   * place, because a poll that empties the screen on one bad response is worse
   * than a poll that misses a beat.
   */
  revalidate(scopes: readonly VendorPortalScope[]): Promise<void> {
    const resources = new Set(scopes.map((scope) => SCOPE_RESOURCE[scope]));
    // AECI-1009: a contest's protest window and its cooldown depend on the LIVE
    // field value, and an owner edit moves `integrations`, not `contests`. So an
    // `integrations` refetch also refreshes the contests a section has already
    // loaded (`STAGE_2_REALTIME_SPEC.md` §2.3). Never loads them from cold.
    if (resources.has('integrations') && this.statuses.contests() !== 'idle') {
      resources.add('contests');
    }
    // AECI-1390: every license write moves `entitlement` (`STAGE_2_REALTIME_SPEC.md`
    // §2.2), so a grant, an assignment or an end refetches a loaded Billing tab.
    // Never from cold: a member seat never loads it, and must not 403 on a poll.
    if (scopes.includes('entitlement') && this.statuses.billing() !== 'idle') {
      resources.add('billing');
    }
    // An admin decline of an early-unassign request touches no license, so
    // `entitlement` stays put. Its override notice moves `notifications`, so refetch
    // a loaded Billing tab on that too, or the row keeps "requested" and hides the
    // request button until a reload. Never from cold, as above.
    if (scopes.includes('notifications') && this.statuses.billing() !== 'idle') {
      resources.add('billing');
    }
    const checklists = scopes.some((scope) => CHECKLIST_SCOPES.has(scope))
      ? [this.refreshChecklists()]
      : [];
    // AECI-1952: none of the counts has a scope of its own, so any movement refetches
    // them. One cheap read, and only once loaded.
    const needs = scopes.length > 0 ? [this.refreshNeeds()] : [];
    return Promise.all([
      ...[...resources].map((resource) => this.fetch(resource)),
      ...checklists,
      ...needs,
    ]).then(() => undefined);
  }

  // ── Checklists (AECI-1218) ───────────────────────────────────────────────

  /** Load the vendor checklist if it has never been asked for. */
  ensureChecklist(): Promise<void> {
    if (this.checklistStatusSig() !== 'idle') return this.checklistInFlight ?? Promise.resolve();
    return this.fetchChecklist();
  }

  /** The retry beside a failed checklist read. */
  reloadChecklist(): Promise<void> {
    return this.fetchChecklist();
  }

  /** Load one product's checklist if its page has never asked for it. */
  ensureProductChecklist(productId: string): Promise<void> {
    if (this.productChecklistStatusOf(productId) !== 'idle') {
      return this.productChecklistInFlight.get(productId) ?? Promise.resolve();
    }
    return this.fetchProductChecklist(productId);
  }

  /** The retry beside a failed product checklist read. */
  reloadProductChecklist(productId: string): Promise<void> {
    return this.fetchProductChecklist(productId);
  }

  /**
   * Refetch every checklist already loaded: the vendor one, and each product one
   * a page has opened. Never loads one from cold. Never rejects.
   */
  refreshChecklists(): Promise<void> {
    const work: Promise<void>[] = [];
    if (this.checklistStatusSig() !== 'idle') work.push(this.fetchChecklist());
    for (const id of this.productChecklistStatus().keys()) {
      work.push(this.fetchProductChecklist(id));
    }
    return Promise.all(work).then(() => undefined);
  }

  private fetchChecklist(): Promise<void> {
    if (this.checklistInFlight) return this.checklistInFlight;
    const run = (async () => {
      this.checklistStatusSig.set(this.checklistData() ? 'refreshing' : 'loading');
      try {
        this.checklistData.set(await this.api.getChecklist());
        this.checklistStatusSig.set('loaded');
      } catch {
        this.checklistStatusSig.set('failed');
      }
    })();
    this.checklistInFlight = run;
    void run.finally(() => {
      if (this.checklistInFlight === run) this.checklistInFlight = null;
    });
    return run;
  }

  private fetchProductChecklist(productId: string): Promise<void> {
    const existing = this.productChecklistInFlight.get(productId);
    if (existing) return existing;
    const setStatus = (status: VendorPortalStatus) =>
      this.productChecklistStatus.update((m) => new Map(m).set(productId, status));
    const run = (async () => {
      setStatus(this.productChecklistData().has(productId) ? 'refreshing' : 'loading');
      try {
        const next = await this.api.getProductChecklist(productId);
        this.productChecklistData.update((m) => new Map(m).set(productId, next));
        setStatus('loaded');
      } catch {
        setStatus('failed');
      }
    })();
    this.productChecklistInFlight.set(productId, run);
    void run.finally(() => {
      if (this.productChecklistInFlight.get(productId) === run) {
        this.productChecklistInFlight.delete(productId);
      }
    });
    return run;
  }

  /**
   * The user-triggered "give me the current state of this section": the retry
   * beside a failed read, and the "reload this section" affordance beside a
   * deferred one.
   *
   * Discards the section's unsaved-edit registration first (that is what the
   * affordance promises), then takes the stashed payload if there is one — the
   * stash IS the fresh server state, so re-requesting it would only add latency
   * and a second chance to fail.
   */
  async reload(section: VendorPortalSection): Promise<void> {
    this.clearSectionDirty(section);
    const resource = SECTION_RESOURCE[section];
    if (this.isHeld(resource)) return; // another dirty section still holds it
    if (this.adoptStash(resource)) return;
    await this.fetch(resource);
  }

  // ── Optimistic mutation ──────────────────────────────────────────────────

  /**
   * Apply a local patch to a resource and hand back the handle that either
   * reconciles it against the server's echo or unwinds it.
   *
   * Also the plain "write this echo into the store" primitive: apply the splice
   * and `commit()` it, for a write whose response IS the truth.
   */
  apply<R extends VendorPortalResource>(
    resource: R,
    patch: (current: VendorPortalData[R]) => VendorPortalData[R],
  ): VendorPortalMutation<VendorPortalData[R]> {
    const snapshot = this.read(resource);
    this.write(resource, patch(snapshot));
    const versionAtApply = this.versions[resource];
    let settled = false;
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      return true;
    };

    return {
      reconcile: (next) => {
        if (!settle()) return;
        const value =
          typeof next === 'function'
            ? (next as (current: VendorPortalData[R]) => VendorPortalData[R])(this.read(resource))
            : next;
        this.write(resource, value);
      },
      rollback: () => {
        if (!settle()) return;
        if (this.versions[resource] === versionAtApply) {
          this.write(resource, snapshot);
          return;
        }
        // Something else wrote this resource after the patch landed, so the
        // snapshot would undo their write too. Ask the server instead of guessing.
        void this.fetch(resource);
      },
      commit: () => {
        settle();
      },
    };
  }

  // ── Unsaved-edit registration ────────────────────────────────────────────

  /** Register unsaved edits. While registered, a refetch of the resource behind
   *  this section is stashed instead of applied. */
  markDirty(section: VendorPortalSection, owner: string = section): void {
    this.dirty.update((current) => {
      const owners = current.get(section);
      if (owners?.has(owner)) return current;
      const next = new Map(current);
      next.set(section, new Set([...(owners ?? []), owner]));
      return next;
    });
  }

  /** Drop one owner's registration (a save landed, or the edits were reverted). */
  clearDirty(section: VendorPortalSection, owner: string = section): void {
    this.dirty.update((current) => {
      const owners = current.get(section);
      if (!owners?.has(owner)) return current;
      const remaining = new Set(owners);
      remaining.delete(owner);
      const next = new Map(current);
      if (remaining.size === 0) next.delete(section);
      else next.set(section, remaining);
      return next;
    });
  }

  /**
   * Drop one owner's registration because its form is gone (AECI-1943), and let
   * the resource catch up. {@link clearDirty} alone leaves a stash in place, so a
   * vendor who left a half-edited form would keep seeing the payload from before
   * the refresh that was set aside for them.
   *
   * Once no other owner holds the resource, the stash is applied, unless the
   * resource was written after the stash was taken (a save echo). Then the stash
   * is older than what is shown, so it is dropped and the resource is re-read.
   */
  releaseDirty(section: VendorPortalSection, owner: string = section): void {
    this.clearDirty(section, owner);
    const resource = SECTION_RESOURCE[section];
    if (this.isHeld(resource) || !this.stashed().has(resource)) return;
    if (this.stashedAt.get(resource) === this.versions[resource]) {
      this.adoptStash(resource);
      return;
    }
    this.dropStash(resource);
    void this.fetch(resource);
  }

  /** Whether the section (or one specific owner within it) has unsaved edits. */
  isDirty(section: VendorPortalSection, owner?: string): boolean {
    const owners = this.dirty().get(section);
    if (!owners) return false;
    return owner === undefined ? owners.size > 0 : owners.has(owner);
  }

  /**
   * Sections holding unsaved edits over data the server has since changed — the
   * "Updated elsewhere, reload this section" affordance.
   *
   * Scoped to the dirty owner on purpose. A stash on `me` makes the profile AND
   * products data stale, but only the editor that caused the deferral can act on
   * it, and offering a button to someone whose click cannot do anything (because
   * a sibling still holds the resource) is worse than saying nothing.
   */
  isStale(section: VendorPortalSection, owner: string = section): boolean {
    return this.stashed().has(SECTION_RESOURCE[section]) && this.isDirty(section, owner);
  }

  /** Every section currently reporting {@link isStale} for its default owner. */
  readonly staleSections = computed<ReadonlySet<VendorPortalSection>>(() => {
    const held = this.stashed();
    const dirty = this.dirty();
    const out = new Set<VendorPortalSection>();
    for (const section of SECTIONS) {
      if (held.has(SECTION_RESOURCE[section]) && (dirty.get(section)?.size ?? 0) > 0) {
        out.add(section);
      }
    }
    return out;
  });

  // ── Internals ────────────────────────────────────────────────────────────

  /**
   * One request per resource at a time. `runFetch` never rejects, so the
   * bookkeeping below cannot leave an unhandled rejection behind.
   */
  private fetch(resource: VendorPortalResource): Promise<void> {
    const existing = this.inFlight.get(resource);
    if (existing) return existing;

    const tracked = this.runFetch(resource);
    this.inFlight.set(resource, tracked);
    void tracked.finally(() => {
      if (this.inFlight.get(resource) === tracked) this.inFlight.delete(resource);
    });
    return tracked;
  }

  private async runFetch(resource: VendorPortalResource): Promise<void> {
    // The stash stamp is the version when the request left, not when the reply
    // landed. A save echo written while this read was in flight is newer than
    // its reply, so `releaseDirty` must not adopt that reply.
    const sentAt = this.versions[resource];
    const status = this.statuses[resource];
    status.set(this.loadedOnce.has(resource) ? 'refreshing' : 'loading');
    try {
      switch (resource) {
        case 'me':
          this.receive('me', await this.api.getMe(), sentAt);
          break;
        case 'integrations': {
          const payload = await this.api.getIntegrations();
          this.receive('integrations', payload.integrations, sentAt);
          // Defaulted for deploy skew: an API that predates AECI-1089 sends no
          // `owned`, which reads as "owns nothing outside the list".
          this.owned.set(payload.owned ?? []);
          // AECI-1153, defaulted for the same deploy-skew reason.
          this.counterpartAdded.set(payload.counterpart_added_unanswered ?? 0);
          break;
        }
        case 'notifications':
          this.receive('notifications', (await this.api.getNotifications()).notifications, sentAt);
          break;
        case 'contests':
          this.receive('contests', await this.api.getContests(), sentAt);
          break;
        case 'catalogue':
          // No request: the tab owns its paged read. Bumping the tick is the signal.
          this.receive('catalogue', this.read('catalogue') + 1, sentAt);
          break;
        case 'reviews':
          // No request: the Reviews tab owns its paged read (AECI-1179).
          this.receive('reviews', this.read('reviews') + 1, sentAt);
          break;
        case 'threads':
          // No request: the thread view owns its per-claim read (AECI-1539).
          this.receive('threads', this.read('threads') + 1, sentAt);
          break;
        case 'billing': {
          // Two reads, one tab: both or neither, so the tab never shows licenses
          // beside a stale acceptances list it cannot say is stale.
          const [billing, acceptances] = await Promise.all([
            this.api.getBilling(),
            this.api.getAcceptances(),
          ]);
          // AECI-1615: defaulted, not assumed. The SSR Worker and the API Worker deploy
          // separately, so a new bundle can briefly read an API that sends no list.
          this.receive(
            'billing',
            { ...billing, pending_grants: billing.pending_grants ?? [] },
            sentAt,
          );
          this.acceptanceRows.set(acceptances.acceptances);
          break;
        }
        case 'seats': {
          const payload = await this.api.getSeats();
          this.receive('seats', payload.seats, sentAt);
          // Defaulted, not assumed. The SSR Worker and the API Worker deploy
          // separately, so during a rollout a new bundle can briefly talk to an
          // API that predates AECI-664 and answers without these two fields.
          // Defaulting degrades the section to "roster only, no controls" — the
          // pre-664 surface — instead of throwing inside the template and taking
          // the whole Seats section down. Fail closed on the capability bit.
          this.invites.set(payload.pending_invites ?? []);
          this.manageSeats.set(payload.can_manage_seats ?? false);
          // AECI-1368: defaulted for the same rollout reason. An older API sends no
          // list, which renders as "nobody waiting".
          this.claims.set(payload.pending_claims ?? []);
          break;
        }
      }
      this.loadedOnce.add(resource);
      status.set('loaded');
      if (resource === 'integrations' || resource === 'contests') {
        this.serverReads[resource].update((n) => n + 1);
      }
      // AECI-1952: the seat claims and the grants have no scope, and every claim answer
      // and grant accept re-reads its tab's resource. So a landed seats or billing read
      // brings the "What needs you" counts with it, once they have loaded.
      if (resource === 'seats' || resource === 'billing') void this.refreshNeeds();
    } catch (err) {
      // Keep whatever we already hold. A failed refresh is a stale surface, not
      // an empty one.
      status.set('failed');
      const suspended = readVendorSuspended(err);
      if (suspended) this.markSuspended(suspended);
    }
  }

  /** The deferral rule, in one place: a resource a dirty section is rendering is
   *  stashed, never applied. */
  private receive<R extends VendorPortalResource>(
    resource: R,
    next: VendorPortalData[R],
    sentAt: number = this.versions[resource],
  ): void {
    if (this.isHeld(resource)) {
      this.stashed.update((current) => new Map(current).set(resource, next));
      this.stashedAt.set(resource, sentAt);
      return;
    }
    this.write(resource, next);
    this.dropStash(resource);
  }

  private isHeld(resource: VendorPortalResource): boolean {
    for (const [section, owners] of this.dirty()) {
      if (owners.size > 0 && SECTION_RESOURCE[section] === resource) return true;
    }
    return false;
  }

  private adoptStash(resource: VendorPortalResource): boolean {
    const value = this.stashed().get(resource);
    if (value === undefined) return false;
    this.write(resource, value as VendorPortalData[typeof resource]);
    this.dropStash(resource);
    return true;
  }

  private dropStash(resource: VendorPortalResource): void {
    this.stashedAt.delete(resource);
    if (!this.stashed().has(resource)) return;
    this.stashed.update((current) => {
      const next = new Map(current);
      next.delete(resource);
      return next;
    });
  }

  private clearSectionDirty(section: VendorPortalSection): void {
    if (!this.dirty().has(section)) return;
    this.dirty.update((current) => {
      const next = new Map(current);
      next.delete(section);
      return next;
    });
  }

  private read<R extends VendorPortalResource>(resource: R): VendorPortalData[R] {
    return this.signalFor(resource)();
  }

  private write<R extends VendorPortalResource>(resource: R, value: VendorPortalData[R]): void {
    this.signalFor(resource).set(value);
    this.versions[resource] += 1;
  }

  /**
   * The one cast in this file. `this.state[resource]` is a union of five
   * `WritableSignal`s; TypeScript cannot prove the indexed access lines up with
   * `VendorPortalData[R]`, even though it does by construction. Isolating it here
   * keeps every call site — and every consumer of `apply()` — cast-free.
   */
  private signalFor<R extends VendorPortalResource>(
    resource: R,
  ): WritableSignal<VendorPortalData[R]> {
    return this.state[resource] as unknown as WritableSignal<VendorPortalData[R]>;
  }
}

/** Nothing to render yet: never asked, or asked and still waiting. A background
 *  `refreshing` is deliberately excluded — it has data behind it. */
function isPending(status: VendorPortalStatus): boolean {
  return status === 'idle' || status === 'loading';
}
