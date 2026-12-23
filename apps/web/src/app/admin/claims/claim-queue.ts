import { DatePipe } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { AecButton } from '../../shared/button/button';
import { Chip } from '../../shared/chip/chip';
import { foundViaLabel } from '../../shared/found-via/found-via-labels';
import { AecIcon } from '../../shared/icon/icon';
import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';

import type { AdminClaim, ListVendorClaimsQuery, ModerateClaimInput } from '@aeci/shared';

import { AdminClaimsApi } from './admin-claims-api';
import { ClaimDecision } from './claim-decision';
import { claimModerationFailure } from './claim-moderation-error';
import { ClaimRejectPanel } from './claim-reject-panel';
import { claimantAccountLabel } from './claimant-account-label';
import { DomainMatchSignal } from './domain-match-signal';
import { AdminSummaryStore } from '../admin-summary.store';
import { productRolesLabel } from '../product-roles/product-roles-label';
import { seatLabel } from '../seat-label';
import { ownedIntegrationsLabel } from '../product-roles/owned-integrations-label';
import {
  AdminDialogBody,
  AdminFormDialog,
  type AdminFormDialogResult,
} from '../console/admin-form-dialog';
import { CONSOLE_FILTER } from '../console/console-filter';
import {
  CONSOLE_CAPTION_CLASS,
  CONSOLE_LABEL_CLASS,
  CONSOLE_PANEL_CLASS,
  CONSOLE_TABLE,
} from '../console/console-table';
import { AdminDisclosureButton } from '../console/disclosure-button';
import { adminStatusTone, type AdminStatusKey } from '../console/status-tones';
import { QUEUE_BODY_CLASS, QUEUE_DETAIL_GRID_CLASS } from '../reviews/queue-classes';
import { queueFocusAfterRemoval } from '../reviews/queue-focus';
import { CONSOLE_FOREST_LINK_CLASS } from '../console/console-detail';

/** One request covers a launch-scale claim backlog. The API caps `perPage` at 100;
 *  we load the max and surface a note if the server reports more. */
const QUEUE_PAGE_SIZE = 100;

/** All four `vendor_requests` statuses since AECI-739. `in_review` was missing
 *  from the query enum until then, so a claim the Linear webhook had moved to a
 *  `started` state (`STATE_TYPE_TO_STATUS`) was invisible in every tab while still
 *  existing — and, now, still being addressable at `/admin/claims/:id`. */
type StatusFilter = 'open' | 'in_review' | 'resolved' | 'rejected';

/**
 * AECI-521 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §5 — the admin claim-review queue,
 * rendered in the `AdminShell` layout's outlet at `/admin/claims`. A sibling of
 * `/admin/requests` (AECI-217): it clones that queue's SSR-shell + client-fetch
 * shape but is CLAIMS-only and assembles the reviewer-assist verification signals
 * a human weighs before activating vendor access — **no auto-grant**
 * (`STAGE_2_SPEC.md` §8.1(1)).
 *
 * The gate + nav SSR via `adminSummaryResolver` (the parent route); this queue
 * paints its shell during SSR and fetches the list client-side in `afterNextRender`
 * — the same-origin `GET /api/admin/claims` carries the session cookie, which the
 * API Worker's `requireAdmin()` verifies. It never reads cookies/session directly.
 *
 * Signals surfaced per claim: email-domain match, whether an auth account already
 * exists (approve LINKS vs PROVISIONS), the claimed vendor's existing seats
 * (second-seat vs first claim), prior/duplicate requests, and a client-built
 * LinkedIn/person search link (a link only — real enrichment providers are a
 * deferred DPA/GDPR decision, §8.3(4)). A signal that couldn't be computed
 * (`null`) renders "unavailable" and the review still proceeds.
 *
 * Approve triggers the AECI-519 grant (`PATCH …/:id {action:'approve'}`). Since
 * AECI-1367 every approval lands on Free, so the form asks for nothing: AECI-1215's
 * plan radios and the Managed arrangement note are gone, and "Confirm grant" is
 * enabled at once. Reject opens the queue's one Reject dialog (AECI-2549), whose
 * optional internal note is the reject path's only field. A successful action drops the row. **Approve returns 503
 * wherever `SUPABASE_SERVICE_ROLE_KEY` is absent — local dev, since
 * AECI-530 CI-pushes it on staging/demo/production** — surfaced as an inline
 * "grant unavailable" message (reject still works). A 409 is
 * an identity conflict (already an admin / claims another vendor).
 *
 * **AECI-922 gave this queue a nav badge** — `pending_claims`, open claims only —
 * so a successful approve or reject decrements `AdminSummaryStore` and the count
 * ticks down without a round-trip, exactly as the reviews queue has always done.
 * That number is one of the three the Operations category sums, which is why
 * `/admin/requests` is corrections-only now: counting claims in both places would
 * double them in the total.
 *
 * AECI-532 (`STAGE_2_PAID_TIERS_SPEC.md` §5) added an ENTITLEMENT column plus an
 * inline set/renew/clear control here. AECI-652 §5.6 moved the control to
 * `/admin/vendors/:id`, and AECI-1375 retired it and the entitlement readout:
 * licenses are the plan now. What is left is the target vendor's name and a
 * "Manage billing" link to its Billing tab.
 *
 * The link points at `entitlement_vendor`, the row's RESOLVED target vendor,
 * because a product claim's licenses belong to that product's primary vendor. It
 * stays visible on RESOLVED and REJECTED rows too, since managing the licenses
 * of a vendor granted months ago is the ordinary case.
 *
 * AECI-739 added three things to the queue. They were built for the PARKED
 * connector claim, which AECI-1367 retired: a pure-connector vendor is approved
 * like anyone else, and its row shows a neutral "Connector vendor: contact them
 * directly" flag instead of a parking banner. The three stay useful:
 *  - the **operator note** renders on the row (its expanded detail since AECI-2111). It lives on the detail page, but
 *    the queue is where the operator actually looks, so the note has to be
 *    legible without opening anything;
 *  - each row links to **`/admin/claims/:id`**, where the note is written and the
 *    duplicate chip is explained;
 *  - the status filter gained **In review**, which the API could not express at all
 *    until AECI-739 widened its enum — so no status is reachable by id but
 *    unfindable in the queue.
 */
@Component({
  selector: 'aec-claim-queue',
  imports: [
    AdminDialogBody,
    AdminDisclosureButton,
    AdminFormDialog,
    AecButton,
    Chip,
    AecIcon,
    ClaimDecision,
    ClaimRejectPanel,
    DatePipe,
    DomainMatchSignal,
    NewTabIcon,
    RouterLink,
  ],
  templateUrl: './claim-queue.html',
})
export class ClaimQueue {
  private readonly api = inject(AdminClaimsApi);
  private readonly summaryStore = inject(AdminSummaryStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly rejectDialog = viewChild.required(AdminFormDialog);

  // AECI-2111: the console recipe (`admin/console/`) and the queues' shared
  // detail-row classes (`admin/reviews/queue-classes.ts`, AECI-2102).
  protected readonly t = CONSOLE_TABLE;
  protected readonly panelClass = CONSOLE_PANEL_CLASS;
  protected readonly f = CONSOLE_FILTER;
  protected readonly labelClass = CONSOLE_LABEL_CLASS;
  protected readonly captionClass = CONSOLE_CAPTION_CLASS;
  protected readonly inlineLinkClass = CONSOLE_FOREST_LINK_CLASS;
  protected readonly detailGridClass = QUEUE_DETAIL_GRID_CLASS;
  protected readonly bodyClass = QUEUE_BODY_CLASS;
  /** The verification signals: one list, every label in one column and every value
   *  in the next, a hairline between rows, so nothing floats out of line. */
  protected readonly signalListClass = 'mt-2 border-b border-(--border-default) text-t-14';
  protected readonly signalRowClass =
    'grid gap-1 border-t border-(--border-default) py-2.5 sm:grid-cols-[11rem_minmax(0,1fr)] sm:gap-4';
  protected readonly signalTermClass = 'text-(--text-secondary)';
  protected readonly signalValueClass = 'min-w-0 text-(--text-primary)';
  /** Disclosure, listing, submitter, email domain, submitted, status. */
  protected readonly columnCount = 6;
  protected readonly tone = adminStatusTone;

  /** The rows whose detail is open. */
  private readonly openIds = signal<ReadonlySet<string>>(new Set());

  /** The loaded claims (server order: newest-first). */
  private readonly claims = signal<readonly AdminClaim[]>([]);
  /** Total matching the current filter reported by the server (may exceed loaded). */
  protected readonly total = signal(0);

  protected readonly loading = signal(true);
  protected readonly loadFailed = signal(false);

  /** Id of the claim whose action is in flight (disables its buttons). */
  protected readonly pendingActionId = signal<string | null>(null);
  /** Id + message of the claim whose last action failed (inline alert). */
  protected readonly failedActionId = signal<string | null>(null);
  protected readonly failedActionMessage = signal('');
  /** Polite live-region message — the row vanishes on success, so announce it. */
  protected readonly liveMessage = signal('');

  /** AECI-2549: the claim the Reject dialog shows. Kept until `(closed)`, so the
   *  dialog's content does not vanish while it closes. */
  private readonly rejectId = signal<string | null>(null);
  protected readonly rejectClaim = computed(
    () => this.claims().find((c) => c.id === this.rejectId()) ?? null,
  );
  /** The dialog's subtitle names the claim, as its row's disclosure does. */
  protected readonly rejectSubtitle = computed(() => {
    const claim = this.rejectClaim();
    return claim ? this.rowLabel(claim) : null;
  });
  /** The Reject dialog's refusal. */
  protected readonly rejectError = signal<string | null>(null);
  /** The rejected row, dropped once the dialog has closed. `decrement` is false
   *  after a lost race: whoever decided it first already ticked the badge down. */
  private removeOnClose: { id: string; decrement: boolean } | null = null;

  protected readonly statusFilter = signal<StatusFilter>('open');

  protected readonly statusOptions: ReadonlyArray<{ key: StatusFilter; label: string }> = [
    { key: 'open', label: $localize`:@@admin.claims.filter.status.open:Open` },
    { key: 'in_review', label: $localize`:@@admin.claims.filter.status.inReview:In review` },
    { key: 'resolved', label: $localize`:@@admin.claims.filter.status.resolved:Approved` },
    { key: 'rejected', label: $localize`:@@admin.claims.filter.status.rejected:Rejected` },
  ];

  protected readonly visibleClaims = computed(() => this.claims());
  protected readonly loadedCount = computed(() => this.claims().length);
  /** True when the server reports more rows than we loaded (note shown). */
  protected readonly truncated = computed(() => this.total() > this.claims().length);

  constructor() {
    afterNextRender(() => {
      void this.load();
    });
  }

  private async load(): Promise<void> {
    this.loadFailed.set(false);
    this.loading.set(true);
    const query: Partial<ListVendorClaimsQuery> = {
      status: this.statusFilter(),
      page: 1,
      perPage: QUEUE_PAGE_SIZE,
    };
    try {
      const res = await this.api.listClaims(query);
      this.claims.set(res.data);
      this.total.set(res.total);
    } catch {
      this.loadFailed.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  protected retry(): void {
    void this.load();
  }

  protected setStatus(status: StatusFilter): void {
    if (this.statusFilter() === status) return;
    this.statusFilter.set(status);
    void this.load();
  }

  /** Relative age (e.g. "3 d", "5 h", "12 min"). Browser-only — the list is empty
   *  during SSR, so `Date.now()` is never read server-side. */
  protected age(createdAt: string): string {
    const minutes = Math.max(0, Math.floor((Date.now() - new Date(createdAt).getTime()) / 60_000));
    if (minutes < 60) return $localize`:@@admin.claims.age.minutes:${minutes}:COUNT: min`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return $localize`:@@admin.claims.age.hours:${hours}:COUNT: h`;
    const days = Math.floor(hours / 24);
    return $localize`:@@admin.claims.age.days:${days}:COUNT: d`;
  }

  protected statusLabel(status: AdminClaim['status']): string {
    switch (status) {
      case 'open':
        return $localize`:@@admin.claims.status.open:Open`;
      case 'in_review':
        return $localize`:@@admin.claims.status.inReview:In review`;
      case 'resolved':
        return $localize`:@@admin.claims.status.resolved:Approved`;
      case 'rejected':
        return $localize`:@@admin.claims.status.rejected:Rejected`;
    }
  }

  /** The chip tone for a claim status. Exhaustive, so a new status is a compile error. */
  protected statusTone(status: AdminClaim['status']) {
    let key: AdminStatusKey;
    switch (status) {
      case 'open':
        key = 'open';
        break;
      case 'in_review':
        key = 'inReview';
        break;
      case 'resolved':
        key = 'approved';
        break;
      case 'rejected':
        key = 'rejected';
        break;
    }
    return adminStatusTone(key);
  }

  protected isOpen(id: string): boolean {
    return this.openIds().has(id);
  }

  protected toggleRow(id: string): void {
    this.openIds.update((ids) => {
      const next = new Set(ids);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  /** The row's name, true open or closed: `aria-expanded` carries the state. */
  protected rowLabel(r: AdminClaim): string {
    const target = r.target?.name ?? this.targetFallbackLabel(r.target_type);
    const claimant = r.submitter_name?.trim() || r.submitter_email;
    return $localize`:@@admin.claims.row.label:Claim on ${target}:target: by ${claimant}:claimant:`;
  }

  /** Non-linked fallback label when the target row is missing (deleted/un-promoted). */
  protected targetFallbackLabel(type: AdminClaim['target_type']): string {
    return type === 'product'
      ? $localize`:@@admin.claims.target.unknownProduct:Unknown product`
      : $localize`:@@admin.claims.target.unknownVendor:Unknown vendor`;
  }

  /** Detail route base for a target — the discriminator picks products vs vendors. */
  protected targetRouterLink(r: AdminClaim): string[] | null {
    if (!r.target) return null;
    return r.target_type === 'product' ? ['/products', r.target.slug] : ['/vendors', r.target.slug];
  }

  /** The AECI-527 "Claimant account" reviewer signal, worded for the claim's
   *  status (AECI-1278). Shared with `/admin/claims/:id`. `null` (unknown) is
   *  common: absent Supabase creds or a failed lookup, never a decision gate. */
  protected readonly accountLabel = claimantAccountLabel;

  /** The §5.2 payer test as one readable line — shared with `/admin/vendors/:id`
   *  so the two screens cannot describe the same vendor differently. */
  protected readonly roleBreakdownLabel = productRolesLabel;

  /** The §5.2 step 1a owner signal (AECI-1041), through the label shared with
   *  `/admin/claims/:id` and `/admin/vendors/:id`. */
  protected readonly ownedLabel = ownedIntegrationsLabel;

  /** Display name, else email (AECI-1277) — the rule shared with the roster. */
  protected readonly seatLabel = seatLabel;
  /** AECI-1063: the "Found us via" channel label, shared with the form. */
  protected readonly foundViaLabel = foundViaLabel;

  /**
   * A pre-built LinkedIn people-search URL from the claimant's name (falling back
   * to their email). A LINK only — the reviewer opens it deliberately; no claimant
   * data is sent anywhere by rendering it (§8.3(4) working decision). Real
   * person-lookup/enrichment providers are a deferred DPA/GDPR decision (§11).
   *
   * Since AECI-847 this is the FALLBACK, shown only when the claimant supplied no
   * profile of their own (`submitter_linkedin_url`). A name search returns many
   * people and confirms nobody; the supplied profile names one. Rendering both
   * would invite the reviewer to treat the guess as corroboration of the claim.
   */
  protected linkedInSearchUrl(r: AdminClaim): string {
    const keywords = r.submitter_name?.trim() ? r.submitter_name.trim() : r.submitter_email;
    return `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(keywords)}`;
  }

  // ── Moderation actions ─────────────────────────────────────────────────────
  // AECI-1947: the openers and Grant's confirm step are `<aec-claim-decision>`,
  // shared with `/admin/claims/:id`. The reject note is the queue's one dialog
  // (AECI-2549). The queue keeps the PATCH and what follows it: drop the row, tick
  // the badge down, announce.

  /** Every approval lands on Free (AECI-1367), so the body names no plan. */
  protected async confirmApprove(id: string): Promise<void> {
    await this.moderate(
      id,
      { action: 'approve' },
      $localize`:@@admin.claims.announce.approvedFree:Claim approved on the Free plan: vendor access was activated.`,
    );
  }

  /** Reject opens the queue's dialog. Runs in the opener's click, never an effect. */
  protected openReject(id: string): void {
    this.rejectId.set(id);
    this.rejectError.set(null);
    this.failedActionId.set(null);
    this.removeOnClose = null;
    this.rejectDialog().open();
  }

  /**
   * The Reject dialog's confirm. `reason` is the trimmed internal note, empty when
   * none was given. On success, or when the claim was already decided, the dialog
   * closes and `onRejectClosed` drops the row and announces. Any other refusal keeps
   * the dialog open with the message inside it.
   */
  protected async confirmReject(id: string, reason: string): Promise<void> {
    if (this.pendingActionId()) return;
    // Read before anything changes: the badge counts `open` claims only.
    const wasOpen = this.claims().find((c) => c.id === id)?.status === 'open';
    this.rejectError.set(null);
    this.pendingActionId.set(id);
    try {
      await this.api.moderate(id, { action: 'reject', ...(reason ? { reason } : {}) });
      this.pendingActionId.set(null);
      this.removeOnClose = { id, decrement: wasOpen };
      this.rejectDialog().finish($localize`:@@admin.claims.announce.rejected:Claim rejected.`);
    } catch (err) {
      this.pendingActionId.set(null);
      const failure = claimModerationFailure(err);
      if (failure.kind === 'alreadyDecided') {
        this.removeOnClose = { id, decrement: false };
        this.rejectDialog().finish(
          $localize`:@@admin.claims.announce.alreadyModerated:That claim was already moderated.`,
        );
      } else {
        this.rejectError.set(failure.message);
      }
    }
  }

  /** The Reject dialog has closed, so the page is visible again (AECI-2126). A
   *  rejected row drops now, which moves focus by the queues' one rule, and the
   *  region announces. Cancel leaves focus on Reject, where the CDK returned it. */
  protected onRejectClosed(result: AdminFormDialogResult): void {
    const removal = this.removeOnClose;
    this.removeOnClose = null;
    this.rejectId.set(null);
    this.rejectError.set(null);
    if (removal) {
      this.removeRow(removal.id);
      if (removal.decrement) this.summaryStore.decrement('claims');
    }
    if (result.message) this.liveMessage.set(result.message);
  }

  /** The approve path: PATCH, then drop the moderated row (it leaves the `open`
   *  view), decrement the nav badge and announce. A refusal is read by the shared
   *  `claimModerationFailure`: "already decided" drops the row WITHOUT
   *  decrementing, since whoever decided it first already did; anything else keeps
   *  the row and its confirm, and shows the message. */
  private async moderate(
    id: string,
    input: ModerateClaimInput,
    announcement: string,
  ): Promise<void> {
    if (this.pendingActionId()) return;
    // Read the status BEFORE the row is dropped. `pending_claims` counts `open`
    // claims only, and the In review tab moderates rows that were never in it —
    // decrementing there would walk the badge below the real backlog with nothing
    // to resync it until the next full visit to /admin.
    const wasOpen = this.claims().find((c) => c.id === id)?.status === 'open';
    this.failedActionId.set(null);
    this.pendingActionId.set(id);
    try {
      await this.api.moderate(id, input);
      this.removeRow(id);
      if (wasOpen) this.summaryStore.decrement('claims');
      this.liveMessage.set(announcement);
    } catch (err) {
      const failure = claimModerationFailure(err);
      if (failure.kind === 'alreadyDecided') {
        this.removeRow(id);
        this.liveMessage.set(
          $localize`:@@admin.claims.announce.alreadyModerated:That claim was already moderated.`,
        );
      } else {
        this.failedActionId.set(id);
        this.failedActionMessage.set(failure.message);
        this.focusFailure(id);
      }
    } finally {
      this.pendingActionId.set(null);
    }
  }

  /** Every failure path above ends here: a failed decision moves focus to its message. */
  private focusFailure(id: string): void {
    this.focusAfterRender(`claim-${id}-failed`);
  }

  /** Drop a decided row, then move focus by the queues' one rule
   *  (`queueFocusAfterRemoval`, AECI-2102): the row that took its place, the new last
   *  row, the heading, or nowhere when the row was not on screen. */
  private removeRow(id: string): void {
    const index = this.visibleClaims().findIndex((r) => r.id === id);
    this.claims.update((list) => list.filter((r) => r.id !== id));
    this.total.update((n) => Math.max(0, n - 1));
    this.openIds.update((ids) => {
      if (!ids.has(id)) return ids;
      const next = new Set(ids);
      next.delete(id);
      return next;
    });
    // The queue is one unpaged list of up to 100, so the page never changes.
    const target = queueFocusAfterRemoval(index, 1, 1, this.visibleClaims());
    if (target.kind === 'none') return;
    this.focusAfterRender(
      target.kind === 'heading' ? 'admin-claims-heading' : undefined,
      target.kind === 'row' ? `[aria-controls="claim-${target.row.id}-detail"]` : undefined,
    );
  }

  /** Focus an element of this queue once the next render lands: by id, or by a
   *  selector when the id is not known. */
  private focusAfterRender(elementId: string | undefined, selector?: string): void {
    const query = selector ?? `[id="${elementId}"]`;
    afterNextRender(
      { write: () => this.host.nativeElement.querySelector<HTMLElement>(query)?.focus() },
      { injector: this.injector },
    );
  }
}
