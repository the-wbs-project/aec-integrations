import { fieldOverrideLabel } from './field-override-labels';
import { removalEndReasonLabel, removalReasonLabel } from './removal-labels';
import { DatePipe, formatDate } from '@angular/common';
import {
  Component,
  LOCALE_ID,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  untracked,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import {
  isAttestationNotification,
  DATA_OBJECT_LIST_OVERRIDE_FIELD,
  isFacetOverrideField,
  isHttpsUrl,
  type VendorAeciOverrideNotification,
  type VendorIntegrationMoveNotification,
  type VendorIntegrationMoveRequestNotification,
  type VendorNotification,
  type VendorProductRequestNotification,
  type VendorPairRightNotification,
  type ThreadClosedReason,
  type ThreadCloseCause,
} from '@aeci/shared';

import { AecButton } from '../../shared/button/button';
import { AecCard } from '../../shared/card/card';
import { AecIcon } from '../../shared/icon/icon';
import { NewTabIcon } from '../../shared/new-tab-icon/new-tab-icon';
import { listingHideKindLabel } from '../../shared/listing-hide/listing-hide-kind-label';
import { VendorPortalAnnouncer } from '../vendor-announcer';
import { VendorNotificationBaseline } from '../vendor-notification-baseline';
import { VendorPortalStore } from '../vendor-portal-store';

import { detectorTitle } from './vendor-attestation-labels';
import {
  contestFieldLabelLoose,
  contestNotificationNote,
  contestNotificationTitle,
} from './vendor-contest-labels';

/**
 * The in-portal notification list (AECI-606 rendering AECI-302's
 * `GET /api/vendor/notifications`; `STAGE_2_ATTESTATIONS_SPEC.md` §7.2 —
 * "surfaced on the §6 tab").
 *
 * ── WHY IT IS A COLLAPSED DISCLOSURE ────────────────────────────────────────
 * These rows are not live state. The endpoint reads the §7.3 `audit_log` ledger
 * of nudges the sweep **recorded**, over a 90-day window. Since AECI-1204 a row is
 * recorded even when no seat was emailed because every seat muted the daily digest, so the framing copy no longer says every reminder was emailed. Each row is
 * "a historical record of a nudge, and it stays accurate even after the underlying
 * claim is re-curated". Rendered prominently, a three-week-old "Vendors disagree" row
 * would sit above a lane whose badge now reads `confirmed`, and the surface
 * would visibly contradict itself. Collapsed, with the framing sentence inside,
 * it is a mail archive — which is what it is. Promoting this to a banner
 * reintroduces the contradiction.
 *
 * Reads through {@link VendorPortalStore} (AECI-628, the `vendor-seat-roster.ts`
 * pattern): the list, its load state and its retry are owned there so a
 * revalidation can bring new nudges in without a reload, and so re-opening the
 * tab does not re-request a 90-day archive that has not changed. The endpoint is
 * not account-access-gated, and a failure degrades to a retry rather than taking the
 * tab down.
 *
 * ── "N NEW", AND WHY IT IS ONLY THAT (AECI-631 / §6.2) ──────────────────────
 * The list can now grow under the reader, so it needs to say when it has. The
 * whole of that affordance is a count appended to the summary line:
 * "Recent notifications (5) · 2 new". Explicitly NOT a banner, NOT a badge above
 * the fold, NOT an auto-expand, and NOT a claim about current state, because the
 * paragraphs above are the reason: promoting a historical row to a live
 * assertion is what makes the surface contradict itself. A count of rows that
 * arrived during this session is a fact about this session, which is a claim
 * this component can actually keep. What "new" means, and where the baseline
 * lives so a tab switch cannot reset it, is {@link VendorNotificationBaseline}.
 *
 * The count is appended INSIDE the existing summary line rather than added as a
 * row of its own, which is also what keeps §6.3's no-layout-shift rule: the
 * disclosure's height does not change when the count appears, so nothing below
 * it moves under a pointer that is already on its way to a control.
 *
 * There is deliberately no "mark as read" and no reset when the disclosure is
 * opened. Both would be assertions about what the vendor has READ, which is
 * cross-session state this system has nowhere to keep and no way to keep true.
 */
@Component({
  selector: 'aec-vendor-notifications-list',
  imports: [AecButton, AecCard, AecIcon, DatePipe, NewTabIcon, RouterLink],
  styles: [':host { display: block; }'],
  template: `
    <!-- AECI-1812: the archive disclosure is the shared white card. The summary is
         a full-width 44px row with a focus ring of its own. -->
    <details aecCard [class]="'group/archive p-0'">
      <summary
        class="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 rounded-card px-6 py-4 text-sm font-semibold text-(--text-primary) focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary) [&::-webkit-details-marker]:hidden"
      >
        <!-- The marker is drawn, so it turns with the open state. -->
        <aec-icon
          name="chevron-right"
          decorative
          [size]="4"
          class="shrink-0 text-(--text-secondary) transition-transform group-open/archive:rotate-90 motion-reduce:transition-none"
          [mirrorRtl]="true"
        />
        {{ summaryLabel() }}
        <!--
          The whole of the "new" affordance (§6.2): a count, on the line that is
          already there. It says how many rows arrived during this session, which
          is a fact about the session, and it says nothing about whether any of
          them still describes the current state of a lane.
        -->
        @if (newLabel(); as label) {
          <span class="font-normal text-(--text-secondary)">
            <span aria-hidden="true">·</span>
            {{ label }}
          </span>
        }
      </summary>

      <div
        class="space-y-4 border-t border-(--border-default) px-6 pt-4 pb-6"
        [attr.aria-busy]="loading() ? 'true' : null"
      >
        <p
          class="max-w-prose text-t-13 leading-relaxed text-(--text-secondary)"
          i18n="@@vendor.attest.notify.framing.overrides"
        >
          What we noted in the last 90 days: our reminders, updates on change requests, what owners
          changed on integrations with your products, new reviews of your products, our decisions on
          your replies, and changes AEC Integrations made to what your company holds, with our
          reason. Reminders also go out in the daily reminder email, unless your seat muted it, so a
          reminder here may not have reached your inbox. New reviews are emailed to every seat. Each
          note reflects the state at the time it was recorded.
        </p>

        @if (loading()) {
          <!--
            Not a live region. The surface has exactly one announcement channel
            (the dashboard shell's region, AECI-631); this is the state of one
            disclosure, and aria-busy above is how that is expressed.
          -->
          <p class="text-sm text-(--text-secondary)" i18n="@@vendor.attest.notify.loading">
            Loading notifications…
          </p>
        } @else if (failed()) {
          <div class="space-y-2">
            <p class="text-sm text-(--text-primary)" i18n="@@vendor.attest.notify.failed">
              Could not load your notifications.
            </p>
            <button
              aecButton
              variant="secondary"
              compact
              type="button"
              (click)="reload()"
              i18n="@@vendor.attest.notify.retry"
            >
              Try again
            </button>
          </div>
        } @else if (visible().length === 0) {
          <p class="text-sm text-(--text-secondary)" i18n="@@vendor.attest.notify.empty">
            No notifications in the last 90 days.
          </p>
        } @else {
          <ul class="m-0 list-none divide-y divide-(--border-default) p-0">
            @for (notification of visible(); track notification.id) {
              <li class="py-4 first:pt-0 last:pb-0">
                <p class="text-sm font-semibold break-words text-(--text-primary)">
                  {{ titleFor(notification) }}
                </p>
                @if (noteFor(notification); as note) {
                  <p class="mt-1 max-w-prose text-t-13 break-words text-(--text-primary)">
                    {{ note }}
                  </p>
                }
                <p class="mt-1 text-t-13 text-(--text-secondary)">
                  @for (part of detailParts(notification); track $index) {
                    <span>{{ part }}</span>
                    <span aria-hidden="true"> · </span>
                  }
                  <span>{{ notification.created_at | date: 'mediumDate' }}</span>
                </p>
                @if (pageLink(notification); as link) {
                  <a
                    [routerLink]="link"
                    fragment="change-requests"
                    [class]="linkClass + ' me-3'"
                    data-testid="notification-page-link"
                    i18n="@@vendor.claimAdded.notify.answer"
                    >Answer it on the integration page</a
                  >
                }
                @if (threadLink(notification); as link) {
                  <a
                    [routerLink]="link"
                    [class]="linkClass + ' me-3'"
                    data-testid="notification-thread-link"
                    i18n="@@vendor.thread.closedNotify.read"
                    >Read the conversation</a
                  >
                }
                @if (reviewsLink(notification); as link) {
                  <a
                    [routerLink]="link"
                    [class]="linkClass + ' me-3'"
                    data-testid="notification-reviews-link"
                    i18n="@@vendor.reviews.notify.open"
                    >Open the product's reviews</a
                  >
                }
                @if (requestLink(notification); as link) {
                  <a
                    [routerLink]="link.path"
                    [queryParams]="link.queryParams"
                    [class]="linkClass + ' me-3'"
                    data-testid="notification-request-link"
                    i18n="@@vendor.productRequest.notify.add"
                    >Add your integration</a
                  >
                }
                @if (sourceHref(notification); as href) {
                  <!-- AECI-2139: the public source AECi read for a data flow correction.
                       A third party's page: the new-tab cue and the full external rel. -->
                  <a
                    [href]="href"
                    target="_blank"
                    rel="noopener nofollow"
                    [class]="linkClass + ' me-3 inline-flex items-center gap-1'"
                    data-testid="notification-source-link"
                    ><span i18n="@@vendor.override.notify.flowSource">Read the source</span
                    ><aec-new-tab-icon
                  /></a>
                }
                @if (pairPath(notification); as path) {
                  <a [routerLink]="path" [class]="linkClass" i18n="@@vendor.attest.notify.viewPair"
                    >View the integration page</a
                  >
                }
              </li>
            }
          </ul>
        }
      </div>
    </details>
  `,
})
export class VendorNotificationsList {
  private readonly store = inject(VendorPortalStore);
  private readonly baseline = inject(VendorNotificationBaseline);
  private readonly announcer = inject(VendorPortalAnnouncer);
  private readonly locale = inject(LOCALE_ID);

  protected readonly notifications = this.store.notifications;
  protected readonly loading = this.store.notificationsLoading;
  protected readonly failed = this.store.notificationsFailed;

  /**
   * Every row with a title, which since AECI-961 is every row the endpoint can
   * return.
   *
   * This used to drop `aeci-denied` defensively: that detector was ops-only, its
   * ledger rows carried `vendorId: null`, and a row reaching a vendor would have
   * rendered with an empty title. AECI-961 renamed it `claim-denied` and gave it
   * a **counterparty** finding, so its vendor-addressed rows are now a real,
   * expected part of this list and `detectorTitle` has real copy for it. The ops
   * row still carries `vendorId: null` and still cannot match a caller, which is
   * a server-side property, not something this filter was ever enforcing.
   *
   * The empty-title guard is kept rather than removed. It is the one thing that
   * stops a detector added later, before its copy is written, from rendering a
   * blank row here.
   *
   * Contest rows (AECI-1008) are rendered too, titled by {@link titleFor} from
   * their event, and so are claim rows (AECI-1005). Only an attestation row can
   * have an empty title, so the guard applies to that member alone.
   */
  protected readonly visible = computed(() =>
    this.notifications().filter((n) => !isAttestationNotification(n) || titleOf(n) !== ''),
  );

  protected readonly summaryLabel = computed(() => {
    const count = this.visible().length;
    return count === 0
      ? $localize`:@@vendor.attest.notify.summary.empty:Recent notifications`
      : $localize`:@@vendor.attest.notify.summary:Recent notifications (${count}:count:)`;
  });

  /**
   * Which vendor the baseline belongs to. `me` is seeded synchronously by the
   * surface owner, so this is populated before the first load can complete; the
   * fallback only exists so the type is not nullable, and a baseline captured
   * under it would be replaced the moment a real vendor id appeared.
   */
  private readonly vendorKey = computed(() => this.store.me()?.vendor.id ?? 'unknown-vendor');

  /**
   * Rows that were not there when the list first loaded this session. Zero until
   * the baseline exists, which is the honest answer while the first load is
   * still in flight: with nothing to compare against, everything would otherwise
   * count as new.
   */
  protected readonly newCount = computed(() => {
    const seen = this.baseline.ids(this.vendorKey());
    if (seen === null) return 0;
    return this.visible().reduce((total, row) => (seen.has(row.id) ? total : total + 1), 0);
  });

  /** The count as it appears on the summary line; `null` when there is nothing
   *  to say, so the line is unchanged rather than carrying a "0 new". */
  protected readonly newLabel = computed<string | null>(() => {
    const count = this.newCount();
    if (count === 0) return null;
    return $localize`:@@vendor.attest.notify.new:${count}:count: new`;
  });

  /** A row's follow-up link: the standalone link role at 13px, Forest, underlined. */
  protected readonly linkClass =
    'mt-1 inline-block rounded-mark text-t-13 font-semibold text-(--accent-primary) underline underline-offset-2 focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-(--accent-primary)';

  /** `false` where the list renders without a route of its own (the single-page
   *  concept), so the page link resolves from the portal root. */
  readonly routed = input(true);

  /**
   * AECI-1153 (`STAGE_2_ATTESTATIONS_SPEC.md` §7.6): a row the other company added
   * links to its integration's page, at Change requests, when the integration is
   * on the caller's list. Relative to the Messages route, or the portal root when
   * unrouted. A thread message links to the thread's own page instead
   * ({@link threadLink}, AECI-1551).
   */
  protected pageLink(notification: VendorNotification): readonly string[] | null {
    if (notification.kind !== 'claim_added') return null;
    const entry = this.store.integrations().find((i) => i.id === notification.integration_id);
    if (!entry) return null;
    const path = ['products', entry.context_product.slug, 'integrations', entry.id];
    // Routed under Messages, the portal root is one level up. On the single-page
    // concept the list is not routed, and its route IS the portal root.
    return this.routed() ? ['..', ...path] : path;
  }

  /**
   * AECI-1548, AECI-1551 (§15.8): a thread message and a thread close both link to
   * the thread's one permanent page, by thread id. It works after the row is
   * deleted, and the row's integration need not be on the caller's list. Relative
   * like {@link pageLink}.
   */
  protected threadLink(notification: VendorNotification): readonly string[] | null {
    if (notification.kind !== 'thread_message' && notification.kind !== 'thread_closed') {
      return null;
    }
    const path = ['threads', notification.thread_id];
    return this.routed() ? ['..', ...path] : path;
  }

  /**
   * AECI-1180 (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11c.12, §11c.16): a review row and
   * a reply-decision row link to the product's Reviews tab, built from the slug
   * snapshotted on the row. Relative like {@link pageLink}.
   */
  protected reviewsLink(notification: VendorNotification): readonly string[] | null {
    if (
      notification.kind !== 'review' &&
      notification.kind !== 'review_response' &&
      notification.kind !== 'review_update'
    ) {
      return null;
    }
    const path = ['products', notification.product.slug, 'reviews'];
    return this.routed() ? ['..', ...path] : path;
  }

  /**
   * AECI-1377 (§4.7.6): an Added or Already listed decision links to the context
   * product's Integrations tab with the create form open and the product chosen,
   * `?create=open&counterpart={slug}`. A decline has no call to action, and neither
   * does a row whose product snapshot is missing.
   */
  protected requestLink(
    notification: VendorNotification,
  ): { path: readonly string[]; queryParams: Record<string, string> } | null {
    if (notification.kind !== 'product_request' || notification.event === 'declined') return null;
    const { product, context_product: context } = notification;
    if (!product || !context) return null;
    const path = ['products', context.slug, 'integrations'];
    return {
      path: this.routed() ? ['..', ...path] : path,
      queryParams: { create: 'open', counterpart: product.slug },
    };
  }

  /** AECI-2139: a data flow correction's public source. https only, else no link. */
  protected sourceHref(notification: VendorNotification): string | null {
    if (notification.kind !== 'aeci_override') return null;
    const url = notification.source_url ?? null;
    return url && isHttpsUrl(url) ? url : null;
  }

  /** The pair page, on every member that carries one. The review members
   *  (AECI-1180) are about a product, not a pair, so they have none. */
  protected pairPath(notification: VendorNotification): string | null {
    return 'pair_path' in notification ? notification.pair_path : null;
  }

  constructor() {
    afterNextRender(() => {
      void this.store.ensure('notifications');
      // For the claim_added row's page link (AECI-1153).
      void this.store.ensure('integrations');
    });

    // Capture the session baseline the first time a real list lands. Gated on
    // the store's status rather than on the array being non-empty, so a vendor
    // whose archive is genuinely empty still gets a baseline (and therefore a
    // count when the first nudge arrives) instead of waiting forever.
    effect(() => {
      if (this.store.notificationsStatus() !== 'loaded') return;
      untracked(() =>
        this.baseline.capture(
          this.vendorKey(),
          this.visible().map((row) => row.id),
        ),
      );
    });
  }

  protected titleFor(notification: VendorNotification): string {
    return titleOf(notification);
  }

  protected noteFor(notification: VendorNotification): string | null {
    return noteOf(notification, (iso) => formatDate(iso, 'medium', this.locale));
  }

  /** The secondary line before the date. An attestation row names the data flow
   *  and the counterpart; a contest row names the field and the integration. */
  protected detailParts(notification: VendorNotification): readonly string[] {
    if (isAttestationNotification(notification)) {
      return [notification.data_object?.name, notification.counterpart_product?.name].filter(
        (part): part is string => !!part,
      );
    }
    // AECI-1153: a row the other company added names the data and its product.
    if (notification.kind === 'claim_added') {
      return [notification.integration_name, notification.counterpart_product?.name].filter(
        (part): part is string => !!part,
      );
    }
    // AECI-1539: a thread message names the data row. The text is never on the row.
    if (notification.kind === 'thread_message') return [notification.data_object.name];
    // AECI-1548: the title already names the company and the row.
    if (notification.kind === 'thread_closed') return [];
    // AECI-2453: a move names who moved it and the integration.
    if (notification.kind === 'integration_move') {
      return [
        notification.by_aeci ? null : notification.owner_name,
        notification.integration_name,
      ].filter((part): part is string => !!part);
    }
    // AECI-2449: a move request names the integration. The title names the products.
    if (notification.kind === 'integration_move_request') {
      return [notification.integration_name].filter((part): part is string => !!part);
    }
    // AECI-1180: a review row names the product and quotes the headline. A
    // reply-decision row names the product; its reason is the note.
    if (notification.kind === 'review') {
      // AECI-2339: a withdrawn review is named by its product only. Its reviewer
      // took it down, so the feed does not keep quoting it.
      if (notification.event === 'withdrawn') return [notification.product.name];
      const title = notification.review_title;
      return [
        notification.product.name,
        $localize`:@@vendor.reviews.notify.quotedTitle:“${title}:title:”`,
      ];
    }
    if (notification.kind === 'review_response') return [notification.product.name];
    // AECI-1613: a reviewer update names the review it belongs to, like a new review.
    if (notification.kind === 'review_update') {
      const title = notification.review_title;
      return [
        notification.product.name,
        $localize`:@@vendor.reviews.notify.quotedTitle:“${title}:title:”`,
      ];
    }
    // AECI-1377: a product request decision names the product it was asked from.
    if (notification.kind === 'product_request') {
      return [notification.context_product?.name].filter((part): part is string => !!part);
    }
    // AECI-1159: an AECi override names what it changed. Its reason is the note.
    if (notification.kind === 'aeci_override') {
      const parts =
        notification.event === 'field_overridden'
          ? [
              notification.field ? contestFieldLabelLoose(notification.field) : null,
              notification.integration_name,
            ]
          : notification.event === 'logo_overridden'
            ? [notification.logo_subject?.name]
            : notification.event === 'seat_revoked'
              ? [notification.seat_name]
              : // AECI-1371: a license revoke names the product it was on.
                notification.event === 'license_revoked'
                ? [notification.license_product?.name]
                : notification.event === 'license_release_approved' ||
                    notification.event === 'license_release_declined'
                  ? // AECI-1373: an early-unassign decision names the product.
                    [notification.record_subject?.name]
                  : notification.event === 'listing_hidden'
                    ? // AECI-1238: the title names the record, so the meta line says why.
                      [
                        notification.hide_kind
                          ? listingHideKindLabel(
                              notification.hide_kind,
                              notification.record_subject?.type ?? 'vendor',
                            )
                          : null,
                      ]
                    : notification.event === 'listing_restored'
                      ? []
                      : // AECI-2452: a move names the integration. The note names both products.
                        notification.event === 'integration_moved'
                        ? [notification.integration_name]
                        : // AECI-2139: a data flow correction names the data type and the row.
                          notification.event === 'flow_corrected' ||
                            notification.event === 'flow_correction_lifted'
                          ? [notification.data_object_name, notification.integration_name]
                          : // AECI-1237: a correction or a lift names the field and the record.
                            [
                              notification.field ? fieldOverrideLabel(notification.field) : null,
                              notification.record_subject?.name ?? notification.integration_name,
                            ];
      return parts.filter((part): part is string => !!part);
    }
    // AECI-1046: an AECi retire names AEC Integrations in the title, so the owner name
    // is not repeated as if the owner had acted.
    if (notification.kind === 'integration_retire' && notification.retired_by === 'aeci') {
      return [notification.integration_name].filter((part): part is string => !!part);
    }
    if (
      notification.kind === 'integration_claim' ||
      notification.kind === 'integration_retire' ||
      notification.kind === 'integration_create'
    ) {
      return [notification.owner_name, notification.integration_name].filter(
        (part): part is string => !!part,
      );
    }
    if (notification.kind === 'integration_update') {
      const fields = notification.fields.map(contestFieldLabelLoose).join(', ');
      return [notification.owner_name, notification.integration_name, fields].filter(
        (part): part is string => !!part,
      );
    }
    // AECI-2042: a veto or a report names the integration and who acted.
    if (notification.kind === 'pair_right') {
      return [notification.by_vendor_name, notification.integration_name].filter(
        (part): part is string => !!part,
      );
    }
    return [contestFieldLabelLoose(notification.field), notification.integration_name].filter(
      (part): part is string => !!part,
    );
  }

  /**
   * The retry beside the failure state. It announces its outcome through the
   * surface's one live region (§6.3): the loading and failure paragraphs are
   * deliberately not live regions, so without this a keyboard or screen-reader
   * user pressing "Try again" would get no feedback at all.
   */
  protected reload(): void {
    void this.store.reload('notifications').then(() => {
      this.announcer.announce(
        this.failed()
          ? $localize`:@@vendor.attest.notify.live.failed:Your notifications could not be loaded.`
          : $localize`:@@vendor.attest.notify.live.reloaded:Notifications updated.`,
      );
    });
  }
}

/** One title rule for every union member. The ownership rows (AECI-1005,
 *  AECI-1006, AECI-1010) are written from the other endpoint vendor's seat, which
 *  is the only seat they reach; the wording is AECI-1023's. */
function titleOf(notification: VendorNotification): string {
  if (isAttestationNotification(notification)) return detectorTitle(notification.detector);
  if (notification.kind === 'integration_claim') {
    return $localize`:@@vendor.claim.notify.claimed:The owner claimed an integration on your product`;
  }
  if (notification.kind === 'integration_retire' && notification.retired_by === 'aeci') {
    return notification.event === 'retired'
      ? $localize`:@@vendor.retire.notify.aeciRetired:AEC Integrations retired an integration on your product`
      : $localize`:@@vendor.retire.notify.aeciRestored:AEC Integrations restored an integration on your product`;
  }
  if (notification.kind === 'integration_retire') {
    return notification.event === 'retired'
      ? $localize`:@@vendor.retire.notify.retired:The owner retired an integration on your product`
      : $localize`:@@vendor.retire.notify.restored:The owner restored an integration on your product`;
  }
  if (notification.kind === 'integration_update') {
    return $localize`:@@vendor.integrationEdit.notify.updated:The owner edited an integration on your product`;
  }
  if (notification.kind === 'integration_create') {
    return $localize`:@@vendor.integrationCreate.notify.created:Another company added an integration with your product`;
  }
  if (notification.kind === 'claim_added') {
    // AECI-1153 / `STAGE_2_ATTESTATIONS_SPEC.md` §7.6 archive copy.
    const company =
      notification.added_by_name ??
      $localize`:@@vendor.claimAdded.notify.anotherCompany:Another company`;
    const data = notification.data_object.name;
    return $localize`:@@vendor.claimAdded.notify.title:${company}:company: added ${data}:data: to an integration on your product`;
  }
  if (notification.kind === 'thread_closed') {
    // AECI-1548 / `STAGE_2_ATTESTATIONS_SPEC.md` §15.8.
    const company = notification.other_vendor_name;
    const data = notification.data_object?.name;
    if (company && data) {
      return $localize`:@@vendor.thread.closedNotify.title:Your conversation with ${company}:company: about ${data}:data: closed`;
    }
    if (data) {
      return $localize`:@@vendor.thread.closedNotify.titleNoCompany:A conversation about ${data}:data: closed`;
    }
    return $localize`:@@vendor.thread.closedNotify.titleBare:A conversation about a data row closed`;
  }
  if (notification.kind === 'thread_message') {
    // AECI-1539 / `STAGE_2_ATTESTATIONS_SPEC.md` §15.8.
    const company =
      notification.from_vendor_name ??
      $localize`:@@vendor.claimAdded.notify.anotherCompany:Another company`;
    const data = notification.data_object.name;
    return $localize`:@@vendor.thread.notify.title:${company}:company: sent a message about ${data}:data:`;
  }
  if (notification.kind === 'review') {
    // AECI-1180 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §11c.12. AECI-2339: or withdrawn.
    return notification.event === 'withdrawn'
      ? $localize`:@@vendor.reviews.notify.withdrawn.title:A reviewer withdrew their review of your product`
      : $localize`:@@vendor.reviews.notify.title:A new review of your product was published`;
  }
  if (notification.kind === 'review_update') {
    // AECI-1613: the reviewer's update was approved and shows under the review.
    return $localize`:@@vendor.reviews.notify.update.title:A reviewer added an update to a review of your product`;
  }
  if (notification.kind === 'aeci_override') {
    // AECI-1159 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.
    switch (notification.event) {
      case 'field_overridden':
        // An accepted Owner contest moved the integration away from this vendor.
        return notification.field === 'owner'
          ? $localize`:@@vendor.override.notify.ownerReassigned:AEC Integrations gave an integration you owned to another vendor`
          : $localize`:@@vendor.override.notify.field:AEC Integrations changed a detail on an integration you own`;
      case 'logo_overridden':
        if (notification.logo_cleared) {
          return notification.logo_subject?.type === 'product'
            ? $localize`:@@vendor.override.notify.productLogoRemoved:AEC Integrations removed a product logo`
            : $localize`:@@vendor.override.notify.companyLogoRemoved:AEC Integrations removed your company logo`;
        }
        return notification.logo_subject?.type === 'product'
          ? $localize`:@@vendor.override.notify.productLogo:AEC Integrations replaced a product logo`
          : $localize`:@@vendor.override.notify.companyLogo:AEC Integrations replaced your company logo`;
      case 'seat_revoked':
        return $localize`:@@vendor.override.notify.seat:AEC Integrations removed a seat from your vendor account`;
      // AECI-1237 / §11d.5.
      case 'field_corrected':
        return $localize`:@@vendor.override.notify.corrected:AEC Integrations corrected a detail and locked it`;
      case 'field_lock_lifted':
        return $localize`:@@vendor.override.notify.lifted:AEC Integrations lifted a lock on a detail`;
      // AECI-1371 (E4.2).
      case 'license_revoked':
        return $localize`:@@vendor.override.notify.licenseRevoked:AEC Integrations ended a Managed subscription`;
      // AECI-1373: the decision on an early-unassign request.
      case 'license_release_approved':
        return $localize`:@@vendor.override.notify.releaseApproved:AEC Integrations took a subscription off a product early, as you asked`;
      case 'license_release_declined':
        return $localize`:@@vendor.override.notify.releaseDeclined:AEC Integrations declined your request to free a subscription early`;
      // AECI-1238 (§11d.6): the listing hide and its restore name the record.
      case 'listing_hidden': {
        const name = listingRecordName(notification);
        return $localize`:@@vendor.override.notify.listingHidden:AEC Integrations hid ${name}:record: from the public site`;
      }
      case 'listing_restored': {
        const name = listingRecordName(notification);
        return $localize`:@@vendor.override.notify.listingRestored:AEC Integrations put ${name}:record: back on the public site`;
      }
      // AECI-1238 (§11d.7): one value hidden while AECi checks it, and its end. The
      // meta line names the field and the record.
      case 'field_hidden':
        return $localize`:@@vendor.override.notify.fieldHidden:AEC Integrations hid a detail from your public page while it checks it`;
      case 'field_hide_cleared':
        return notification.hide_clear_kind === 'corrected'
          ? $localize`:@@vendor.override.notify.fieldHideCorrected:AEC Integrations corrected a detail it had under review`
          : $localize`:@@vendor.override.notify.fieldHideRestored:AEC Integrations put a detail back on your public page`;
      // AECI-2139: one data flow on a Sync Service integration the vendor owns.
      case 'flow_corrected':
        return notification.flow_redirected
          ? $localize`:@@vendor.override.notify.flowRedirected:AEC Integrations corrected the direction of a data flow on your integration`
          : $localize`:@@vendor.override.notify.flowRemoved:AEC Integrations removed a data flow from your integration`;
      case 'flow_correction_lifted':
        return $localize`:@@vendor.override.notify.flowLifted:AEC Integrations lifted its correction of a data flow`;
      // AECI-2452 (§4.9.9): AECi moved an integration the vendor maintains.
      case 'integration_moved':
        return $localize`:@@vendor.override.notify.integrationMoved:AEC Integrations moved one of your integrations to another product`;
    }
  }
  if (notification.kind === 'review_response') {
    switch (notification.event) {
      case 'approved':
        return $localize`:@@vendor.reviews.notify.reply.approved:Your reply to a review was published`;
      case 'rejected':
        return $localize`:@@vendor.reviews.notify.reply.rejected:Your reply to a review was not approved`;
      case 'removed':
        return $localize`:@@vendor.reviews.notify.reply.removed:Your reply to a review was removed`;
    }
  }
  if (notification.kind === 'product_request') return productRequestTitle(notification);
  if (notification.kind === 'pair_right') return pairRightTitle(notification);
  if (notification.kind === 'integration_move') return moveTitle(notification);
  if (notification.kind === 'integration_move_request') return moveRequestTitle(notification);
  return contestNotificationTitle(notification);
}

/**
 * The title of a move (AECI-2453, `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.7), written
 * from the recipient's seat: the product it left, joined, or kept.
 */
function moveTitle(notification: VendorIntegrationMoveNotification): string {
  const from = notification.from_product.name;
  const to = notification.to_product.name;
  const unchanged = notification.unchanged_product.name;
  if (notification.by_aeci) {
    return $localize`:@@vendor.move.notify.aeci:AEC Integrations moved an integration with ${unchanged}:unchanged: from ${from}:from: to ${to}:to:`;
  }
  switch (notification.role) {
    case 'left':
      return $localize`:@@vendor.move.notify.left:An integration moved off ${from}:from:, to ${to}:to:`;
    case 'joined':
      return $localize`:@@vendor.move.notify.joined:An integration moved onto ${to}:to:, from ${from}:from:`;
    case 'unchanged':
      return $localize`:@@vendor.move.notify.unchanged:An integration with ${unchanged}:unchanged: moved from ${from}:from: to ${to}:to:`;
  }
}

/**
 * The title of a move request notice (AECI-2449, `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.8).
 * `submitted` reaches the owner when another company asks. `moved` and `declined`
 * reach the company that asked.
 */
function moveRequestTitle(notification: VendorIntegrationMoveRequestNotification): string {
  const from = notification.from_product.name;
  const to = notification.to_product.name;
  switch (notification.event) {
    case 'submitted': {
      const who =
        notification.requester_name ??
        $localize`:@@vendor.moveRequest.notify.someone:Another company`;
      return $localize`:@@vendor.moveRequest.notify.submitted:${who}:company: asked AEC Integrations to move an integration you own from ${from}:from: to ${to}:to:`;
    }
    case 'moved':
      return $localize`:@@vendor.moveRequest.notify.moved:AEC Integrations moved the integration you asked about from ${from}:from: to ${to}:to:`;
    case 'declined':
      return $localize`:@@vendor.moveRequest.notify.declined:AEC Integrations did not move the integration you asked about from ${from}:from: to ${to}:to:`;
  }
}

/** The note under a move request notice. A decline carries AECi's reason. */
function moveRequestNote(notification: VendorIntegrationMoveRequestNotification): string | null {
  switch (notification.event) {
    case 'submitted':
      return $localize`:@@vendor.moveRequest.notify.submitted.note:AEC Integrations decides it and tells you if it moves.`;
    case 'moved':
      return $localize`:@@vendor.moveRequest.notify.moved.note:Its old page address sends readers to the new page.`;
    case 'declined':
      return notification.reason ? reasonSentence(notification.reason) : null;
  }
}

/** The note under a move: what of the recipient's own it cleared, in plain words. */
function moveNote(notification: VendorIntegrationMoveNotification): string {
  const c = notification.cleared;
  const parts: string[] = [];
  if (c.confirmations > 0) {
    const n = c.confirmations;
    parts.push(
      n === 1
        ? $localize`:@@vendor.move.notify.cleared.confirmationsOne:1 of your answers`
        : $localize`:@@vendor.move.notify.cleared.confirmationsMany:${n}:count: of your answers`,
    );
  }
  if (c.contests > 0) {
    const n = c.contests;
    parts.push(
      n === 1
        ? $localize`:@@vendor.move.notify.cleared.contestsOne:1 open change request`
        : $localize`:@@vendor.move.notify.cleared.contestsMany:${n}:count: open change requests`,
    );
  }
  if (c.reports > 0) {
    const n = c.reports;
    parts.push(
      n === 1
        ? $localize`:@@vendor.move.notify.cleared.reportsOne:1 open data flow report`
        : $localize`:@@vendor.move.notify.cleared.reportsMany:${n}:count: open data flow reports`,
    );
  }
  if (c.links > 0) {
    const n = c.links;
    parts.push(
      n === 1
        ? $localize`:@@vendor.move.notify.cleared.linksOne:1 of your links`
        : $localize`:@@vendor.move.notify.cleared.linksMany:${n}:count: of your links`,
    );
  }
  const address = $localize`:@@vendor.move.notify.address:Its old page address sends readers to the new page.`;
  if (parts.length === 0) {
    return (
      $localize`:@@vendor.move.notify.nothingCleared:Nothing of yours on it was cleared.` +
      ` ${address}`
    );
  }
  const list = parts.join(', ');
  return $localize`:@@vendor.move.notify.cleared:The move cleared ${list}:list:.` + ` ${address}`;
}

/**
 * The title of a veto or Sync Service pair report event (AECI-2042, §11e.7), written
 * from the recipient's seat.
 */
function pairRightTitle(notification: VendorPairRightNotification): string {
  const by = notification.by_vendor_name ?? $localize`:@@vendor.pairRights.notify.someone:A vendor`;
  switch (notification.event) {
    case 'vetoed':
      return $localize`:@@vendor.pairRights.notify.vetoed:${by}:vendor: removed an integration from its product. It is off the public site.`;
    case 'veto_withdrawn':
      return $localize`:@@vendor.pairRights.notify.vetoWithdrawn:${by}:vendor: withdrew its removal of an integration`;
    case 'veto_lifted':
      return $localize`:@@vendor.pairRights.notify.vetoLifted:AEC Integrations ended a removal of an integration`;
    case 'report_submitted':
      return $localize`:@@vendor.pairRights.notify.reportSubmitted:${by}:vendor: reported a wrong data flow on your integration`;
    case 'report_withdrawn':
      return $localize`:@@vendor.pairRights.notify.reportWithdrawn:A data flow report on your integration was withdrawn`;
    case 'report_accepted':
      return $localize`:@@vendor.pairRights.notify.reportAccepted:Your report on an integration was accepted`;
    case 'report_declined':
      return $localize`:@@vendor.pairRights.notify.reportDeclined:Your report on an integration was declined`;
    case 'protest_filed':
      return $localize`:@@vendor.pairRights.notify.protestFiled:AEC Integrations was asked to review your answer on a data flow`;
    case 'protest_replied':
      return $localize`:@@vendor.pairRights.notify.protestReplied:The owner replied to your review request on a data flow`;
    case 'protest_withdrawn':
      return $localize`:@@vendor.pairRights.notify.protestWithdrawn:A review request on a data flow of your integration was withdrawn`;
    case 'protest_decided':
      return $localize`:@@vendor.pairRights.notify.protestDecided:AEC Integrations answered a review of a data flow. Its answer is advice.`;
    case 'objection_declined':
      return $localize`:@@vendor.pairRights.notify.objectionDeclined:AEC Integrations did not agree with your objection. The removal stands.`;
  }
}

/** The vendor-facing sentence for a product request decision (AECI-1377, §4.7.6
 *  "Three outcomes"). The call to action is the link, not part of the title. */
function productRequestTitle(notification: VendorProductRequestNotification): string {
  const name = notification.request_name;
  switch (notification.event) {
    case 'added': {
      const product = notification.product?.name ?? name;
      return $localize`:@@vendor.productRequest.notify.added:${product}:product: is now listed.`;
    }
    case 'already_listed': {
      const listed = notification.product?.name ?? name;
      return $localize`:@@vendor.productRequest.notify.alreadyListed:${name}:product: was already listed as ${listed}:listed:.`;
    }
    case 'declined':
      return $localize`:@@vendor.productRequest.notify.declined:We will not add ${name}:product:.`;
  }
}

/**
 * The sentence under an ownership or contest title that says what the event means
 * for the recipient (AECI-1023), or `null`. Attestation rows have none: their
 * detector titles already carry the ask. Every sentence here is true of every row
 * of its kind, which is why `accepted` has no note (see
 * {@link contestNotificationNote}).
 */
function noteOf(
  notification: VendorNotification,
  formatDay: (iso: string) => string,
): string | null {
  if (isAttestationNotification(notification)) return null;
  switch (notification.kind) {
    case 'integration_claim':
      return $localize`:@@vendor.claim.notify.note:The owner now keeps this integration's details, and AEC Integrations no longer updates them. If the owner on file is wrong, request a change to the Owner field on the integration.`;
    case 'integration_retire':
      if (notification.retired_by === 'aeci') {
        const note =
          notification.event === 'retired'
            ? $localize`:@@vendor.retire.notify.note.aeciRetired:It is no longer shown on the public site. Nothing was deleted, and only AEC Integrations can restore it.`
            : $localize`:@@vendor.retire.notify.note.restored:It is back on the public site as it was before it was retired.`;
        // AECI-1159: the owner's row carries AECi's reason. Other rows carry none.
        const reason = notification.reason;
        const withReason = reason ? `${note} ${reasonSentence(reason)}` : note;
        // AECI-2170: the owner's row says when the retire carried out a confirmed
        // report that the integration is not offered.
        if (!notification.existence_report_id) return withReason;
        const report = $localize`:@@vendor.retire.notify.note.existenceReport:This followed a report that the integration is not offered.`;
        return `${withReason} ${report}`;
      }
      return notification.event === 'retired'
        ? $localize`:@@vendor.retire.notify.note.retired:It is no longer shown on the public site. Nothing was deleted, and the owner can restore it.`
        : $localize`:@@vendor.retire.notify.note.restored:It is back on the public site as it was before it was retired.`;
    case 'integration_create':
      return $localize`:@@vendor.integrationCreate.notify.note:It is already live on the public site, and the company that added it owns it. If a detail is wrong, request a change to that field on the integration.`;
    case 'integration_update':
      return $localize`:@@vendor.integrationEdit.notify.note:The changes are already live on the public integration page. If one is wrong, request a change to that field on the integration.`;
    case 'claim_added':
      return $localize`:@@vendor.claimAdded.notify.note:Tell them whether it is right on the integration page.`;
    case 'review':
      return notification.event === 'withdrawn'
        ? $localize`:@@vendor.reviews.notify.withdrawn.note:It is off your product's public page and no longer counts in its ratings. Any reply you posted to it is no longer shown.`
        : $localize`:@@vendor.reviews.notify.note:It is live on your product's public page.`;
    case 'review_update':
      return notification.rerated
        ? $localize`:@@vendor.reviews.notify.update.note.rerated:It shows under the original review with its own date. Its new ratings now count in your product's averages.`
        : $localize`:@@vendor.reviews.notify.update.note:It shows under the original review with its own date.`;
    case 'review_response': {
      if (notification.event === 'approved') {
        return $localize`:@@vendor.reviews.notify.reply.note.approved:It now shows under the review on your product's public page.`;
      }
      const reason = notification.reason;
      if (!reason) return null;
      return notification.event === 'removed'
        ? $localize`:@@vendor.reviews.notify.reply.note.removed:It no longer shows on the public page. Reason: ${reason}:reason:`
        : $localize`:@@vendor.reviews.notify.reply.note.rejected:It was not published. Reason: ${reason}:reason:`;
    }
    case 'aeci_override':
      return overrideNote(notification);
    case 'contest':
      return contestNotificationNote(notification, formatDay);
    case 'product_request':
      // AECI-1377: the decline reason is shown to the vendor (ruled 2026-10-15).
      return notification.event === 'declined' && notification.reason
        ? reasonSentence(notification.reason)
        : null;
    case 'thread_message':
      return $localize`:@@vendor.thread.notify.note:Only your two companies and AEC Integrations can read it.`;
    case 'thread_closed':
      // AECI-1548 (§15.10): why it closed. The messages stay readable by its link.
      return threadClosedNote(notification.closed_reason, notification.cause);
    case 'pair_right':
      return pairRightNote(notification);
    case 'integration_move':
      return moveNote(notification);
    case 'integration_move_request':
      return moveRequestNote(notification);
  }
}

/**
 * The note under a veto or report event (AECI-2042). Since AECI-2192 (ruling 66) a
 * removal to the Sync Service carries the fixed reason and how to object, and an
 * AECi end carries its ground and note. An older removal's own words still show.
 */
function pairRightNote(notification: VendorPairRightNotification): string | null {
  if (notification.event === 'vetoed' && notification.reason_code) {
    // The vendor's statement, not our finding (the legal agent's read of ruling 66).
    const vendor =
      notification.by_vendor_name ?? $localize`:@@vendor.pairRights.notify.someone:A vendor`;
    const reason = removalReasonLabel(notification.reason_code);
    return $localize`:@@vendor.pairRights.notify.vetoedNote.v2:${vendor}:vendor: gave this reason: ${reason}:reason:. The public page shows nothing about it. You can object to AEC Integrations, from Change requests, on three grounds only: the removal came from an account that should not have had access, it named the wrong product, or its reason is plainly false on its face.`;
  }
  if (notification.event === 'veto_lifted' && notification.end_reason) {
    const why = removalEndReasonLabel(notification.end_reason);
    const note = notification.reason ? ` ${reasonSentence(notification.reason)}` : '';
    return $localize`:@@vendor.pairRights.notify.liftedNote:Why: ${why}:why:.` + note;
  }
  // The lift note, a declined objection's note, or an older removal's own words.
  return notification.reason ? reasonSentence(notification.reason) : null;
}

/** One sentence on why a thread closed (AECI-1548, §15.10). No message text. */
function threadClosedNote(reason: ThreadClosedReason, cause: ThreadCloseCause | null): string {
  // AECI-2452 (§4.9.9, ruling 6): the claim stayed, but one company left the integration.
  if (cause === 'integration_moved') {
    return $localize`:@@vendor.thread.closedNotify.note.moved:AEC Integrations moved the integration to another product, and one of your two companies is no longer on it. The conversation is read-only, and its messages are kept.`;
  }
  switch (reason) {
    case 'retired':
      return $localize`:@@vendor.thread.closedNotify.note.retired:The integration was retired. The conversation is read-only, and its messages are kept.`;
    case 'withdrawn':
      return $localize`:@@vendor.thread.closedNotify.note.withdrawn:The company that added this row withdrew it. The conversation is read-only, and its messages are kept.`;
    case 'claim_removed':
      return $localize`:@@vendor.thread.closedNotify.note.removed:The row was removed from the directory. The conversation is read-only, and its messages are kept.`;
    case 'not_attestable':
      return $localize`:@@vendor.thread.closedNotify.note.notAttestable.v3:The integration moved to a connector product, so neither product vendor can answer its data. The conversation is read-only, and its messages are kept.`;
  }
}

/** The company or product a listing notice is about (AECI-1238). */
function listingRecordName(notification: VendorAeciOverrideNotification): string {
  return (
    notification.record_subject?.name ??
    $localize`:@@vendor.override.notify.listingFallback:a listing`
  );
}

/** "Reason: …", AECi's vendor-visible reason (AECI-1159). */
function reasonSentence(reason: string): string {
  return $localize`:@@vendor.override.notify.reason:Reason: ${reason}:reason:`;
}

/**
 * What an AECi override means for the vendor, then AECi's reason (AECI-1159). The
 * last sentence names the dispute route (§11d.4).
 */
function overrideNote(notification: VendorAeciOverrideNotification): string {
  // AECI-1373: an early-unassign decision is an answer to the vendor's own request,
  // not a change AECi made unasked, so it carries no dispute line. The approve echoes
  // the vendor's own reason, so it is not repeated back as AECi's.
  if (notification.event === 'license_release_approved') {
    return $localize`:@@vendor.override.notify.note.releaseApproved:The subscription is back in your pool, still live, with its term dates unchanged. The product is on the Free plan until you put a subscription on it.`;
  }
  if (notification.event === 'license_release_declined') {
    const stays = $localize`:@@vendor.override.notify.note.releaseDeclined:The subscription stays on the product until it renews.`;
    return `${stays} ${reasonSentence(notification.reason)}`;
  }
  // AECI-1238: a restore gives the listing back, so there is nothing to dispute.
  if (notification.event === 'listing_restored') {
    const back = $localize`:@@vendor.override.notify.note.listingRestored:It is back on the public site and in search, as it was.`;
    return `${back} ${reasonSentence(notification.reason)}`;
  }
  // AECI-1238 (§11d.7): the value is back, as it was, so there is nothing to dispute.
  if (notification.event === 'field_hide_cleared' && notification.hide_clear_kind !== 'corrected') {
    const back = $localize`:@@vendor.override.notify.note.fieldHideRestored:The value is back on your public page, as you entered it.`;
    return `${back} ${reasonSentence(notification.reason)}`;
  }
  let meaning: string;
  switch (notification.event) {
    case 'field_hidden':
      meaning = $localize`:@@vendor.override.notify.note.fieldHidden:Your public page shows this detail as under review while AEC Integrations checks it. Hiding it is not a finding that it is wrong. You can still edit the field, and saving a change to it ends the hide.`;
      break;
    case 'field_hide_cleared':
      meaning = $localize`:@@vendor.override.notify.note.fieldHideCorrected:The detail is no longer under review. AEC Integrations replaced it with a corrected value, which is now live.`;
      break;
    case 'listing_hidden':
      meaning = $localize`:@@vendor.override.notify.note.listingHidden:It is off the public site and out of search. Nothing was deleted. Your portal still works and your edits still save.`;
      break;
    case 'field_overridden':
      if (notification.field === 'owner') {
        meaning = $localize`:@@vendor.override.notify.note.ownerReassigned:We accepted a change request to transfer this integration to another vendor. You no longer maintain it.`;
      } else if (notification.field) {
        meaning = $localize`:@@vendor.override.notify.note.field:We accepted a change request to the ${contestFieldLabelLoose(notification.field)}:field: field. The new value is now live.`;
      } else {
        meaning = $localize`:@@vendor.override.notify.note.fieldUnnamed:We accepted a change request to this integration. The new value is now live.`;
      }
      break;
    case 'logo_overridden':
      meaning = notification.logo_cleared
        ? $localize`:@@vendor.override.notify.note.logoRemoved:The public site no longer shows a logo for it.`
        : $localize`:@@vendor.override.notify.note.logo:The new logo is live on the public site.`;
      break;
    case 'seat_revoked':
      meaning = $localize`:@@vendor.override.notify.note.seat:That person no longer has access to your vendor portal.`;
      break;
    case 'field_corrected': {
      // AECI-1382: a facet's value is its term names joined by ", ", so it gets its
      // own sentence. A list inside "The new value, …, is live" reads as clauses.
      // AECI-2353: the data list reads as a list of data, not of terms.
      if (notification.field === DATA_OBJECT_LIST_OVERRIDE_FIELD) {
        meaning = notification.value
          ? $localize`:@@vendor.override.notify.note.correctedDataList:The list of data it holds is now ${notification.value}:data:. You cannot change it until AEC Integrations lifts the lock.`
          : $localize`:@@vendor.override.notify.note.correctedNoDataList:AEC Integrations cleared the list of data it holds. You cannot add to it until AEC Integrations lifts the lock.`;
        break;
      }
      if (notification.field && isFacetOverrideField(notification.field)) {
        meaning = notification.value
          ? $localize`:@@vendor.override.notify.note.correctedTerms:The terms are now ${notification.value}:terms:. You cannot change them until AEC Integrations lifts the lock.`
          : $localize`:@@vendor.override.notify.note.correctedNoTerms:AEC Integrations removed every term. You cannot add one until AEC Integrations lifts the lock.`;
        break;
      }
      const value =
        notification.value ?? $localize`:@@vendor.override.notify.note.cleared:(cleared)`;
      meaning = $localize`:@@vendor.override.notify.note.corrected:The new value, ${value}:value:, is live. You cannot change this field until AEC Integrations lifts the lock.`;
      break;
    }
    case 'field_lock_lifted':
      meaning = $localize`:@@vendor.override.notify.note.lifted:You can edit this field again. Its value is still the one AEC Integrations set.`;
      break;
    // AECI-2139 (§14.10): the rest of the integration stays listed.
    case 'flow_corrected':
      meaning = notification.flow_redirected
        ? $localize`:@@vendor.override.notify.note.flowRedirected:A public source shows this data moves the other way. Your integration page now lists it in the right direction. The rest of your integration stays listed. You cannot change this data flow until AEC Integrations lifts the correction.`
        : $localize`:@@vendor.override.notify.note.flowRemoved:A public source shows this data flow is wrong, so your integration page no longer lists it. The rest of your integration stays listed. You cannot change this data flow until AEC Integrations lifts the correction.`;
      break;
    case 'flow_correction_lifted':
      meaning = $localize`:@@vendor.override.notify.note.flowLifted:You maintain this data flow again. Your own answer on it applies again.`;
      break;
    // AECI-2452 (§4.9.9): what stays with it, and where it went.
    case 'integration_moved': {
      const from = notification.move_from_product?.name;
      const to = notification.move_to_product?.name;
      const moved =
        from && to
          ? $localize`:@@vendor.override.notify.note.movedNamed:It moved from ${from}:from: to ${to}:to:.`
          : $localize`:@@vendor.override.notify.note.movedUnnamed:It moved to another product.`;
      const kept = $localize`:@@vendor.override.notify.note.movedKept:Who maintains it does not change, and its data flows and your answers stay. Its old page sends readers to the new one.`;
      meaning = `${moved} ${kept}`;
      break;
    }
    // AECI-1371: decision 14, the hand-back. Nothing the vendor entered is removed.
    case 'license_revoked': {
      const product = notification.license_product?.name;
      meaning = product
        ? $localize`:@@vendor.override.notify.note.licenseRevokedProduct:${product}:product: is on the Free plan now. Everything you entered stays live, and you can no longer edit its Managed fields.`
        : $localize`:@@vendor.override.notify.note.licenseRevoked:The subscription was not on a product, so no product changed plan.`;
      break;
    }
  }
  const dispute = $localize`:@@vendor.override.notify.dispute:If you think this is wrong, email support@aecintegrations.com and quote this message.`;
  return `${meaning} ${reasonSentence(notification.reason)} ${dispute}`;
}
