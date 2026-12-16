/**
 * Telling a vendor about an AECi override, with the reason (AECI-1159 /
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §11d).
 *
 * Three overrides write one `notification.sent` audit row of `metadata.kind =
 * 'aeci_override'` in the SAME batch as the override itself:
 *
 *   - `portal-field-overridden-by-aeci`: an AECi contest accept that overwrote a
 *     field the integration's owner holds. To the displaced owner.
 *   - `portal-logo-overridden-by-aeci`: the admin logo overwrite. To the vendor, or
 *     the product's holding vendor.
 *   - `portal-seat-revoked-by-aeci`: the admin seat revoke. To the vendor, which is
 *     its remaining seats. Not written when no seat remains.
 *
 *   - `portal-field-corrected-by-aeci` and `portal-field-lock-lifted-by-aeci`
 *     (AECI-1237, §11d.5): the admin field correction with a lock, and its lift. To
 *     the vendor that holds the record.
 *
 *   - `portal-listing-hidden-by-aeci` and `portal-listing-restored-by-aeci`
 *     (AECI-1238, §11d.6): the admin listing hide and its restore. To the hidden
 *     company when claimed, and to every other claimed vendor of an affected product.
 *
 *   - `portal-field-hidden-by-aeci` and `portal-field-hide-cleared-by-aeci` (AECI-1238,
 *     §11d.7): the admin value hide, and its end by an admin restore or an AECi
 *     correction. To the vendor named on the hide. A vendor edit that ends a hide writes
 *     no notice: the vendor made it.
 *
 *   - `portal-flow-corrected-by-aeci` and `portal-flow-correction-lifted-by-aeci`
 *     (AECI-2139, `STAGE_2_ATTESTATIONS_SPEC.md` §14.10): AECi's correction of one data
 *     flow on a claimed Sync Service pair, and its lift. To the row's owner.
 *
 *   - `portal-integration-moved-by-aeci` (AECI-2452, §4.9.9): the AECi move of an
 *     integration to another product. To the row's owner. The other vendors of the old
 *     and new pair get the generic `portal-integration-move` row, with no reason.
 *
 *   - `portal-license-revoked-by-aeci` (AECI-1371, E4.2): the admin license revoke.
 *     To the vendor whose billing account held the license, which is its seats.
 *   - `portal-license-release-approved-by-aeci` and
 *     `portal-license-release-declined-by-aeci` (AECI-1373, `VENDOR_SIGNUP_PROCESS.md`
 *     decision 11): the admin decision on an early-unassign request. To the vendor
 *     that asked. Filed under the billing account, like the license rows. On an
 *     approve the `reason` echoes the owner's own request reason, because the approve
 *     takes none. On a decline it is AECi's decline reason.
 *
 * The fourth override, the admin retire and restore, keeps its `integration_retire`
 * row and adds the reason to the owner's row (`lib/integration-retire.ts`).
 *
 * **What the row carries.** The reason, and the `reasonVisibility: 'vendor'` marker
 * that the feed mapper requires before it shows one. Never the internal note.
 * `metadata.vendorId` and the `vendor_id` column name the RECIPIENT, as on every
 * other feed row. Every plan gets these rows: there is no tier rule (ruling
 * 2026-10-04).
 */

import {
  REASON_VISIBILITY_VENDOR,
  orderedPairSlugs,
  type AeciOverrideLogoSubject,
  type AeciOverrideNotificationEvent,
  type AeciOverrideRecordSubject,
  type ListingHideKind,
} from '@aeci/shared';
import type { AuditLogEntry } from '@aeci/shared/audit-log';

import { NOTIFICATION_SENT_ACTION } from './attestation-notify';
import type { PortalNotificationId } from './notifications/registry';

/** `metadata.kind` on every override row. */
export const AECI_OVERRIDE_NOTIFICATION_KIND = 'aeci_override';

/** The registry id each override event records. */
export const AECI_OVERRIDE_NOTIFICATION_IDS = {
  field_overridden: 'portal-field-overridden-by-aeci',
  logo_overridden: 'portal-logo-overridden-by-aeci',
  seat_revoked: 'portal-seat-revoked-by-aeci',
  field_corrected: 'portal-field-corrected-by-aeci',
  field_lock_lifted: 'portal-field-lock-lifted-by-aeci',
  license_revoked: 'portal-license-revoked-by-aeci',
  license_release_approved: 'portal-license-release-approved-by-aeci',
  license_release_declined: 'portal-license-release-declined-by-aeci',
  listing_hidden: 'portal-listing-hidden-by-aeci',
  listing_restored: 'portal-listing-restored-by-aeci',
  field_hidden: 'portal-field-hidden-by-aeci',
  field_hide_cleared: 'portal-field-hide-cleared-by-aeci',
  flow_corrected: 'portal-flow-corrected-by-aeci',
  flow_correction_lifted: 'portal-flow-correction-lifted-by-aeci',
  integration_moved: 'portal-integration-moved-by-aeci',
} as const satisfies Record<AeciOverrideNotificationEvent, PortalNotificationId>;

export type AeciOverridePortalNotificationId =
  (typeof AECI_OVERRIDE_NOTIFICATION_IDS)[AeciOverrideNotificationEvent];

/** What an override row records. Every field is a snapshot taken at the write. */
export interface AeciOverrideNotificationMetadata {
  kind: typeof AECI_OVERRIDE_NOTIFICATION_KIND;
  notificationId: AeciOverridePortalNotificationId;
  event: AeciOverrideNotificationEvent;
  /** The RECIPIENT. */
  vendorId: string;
  reason: string;
  reasonVisibility: typeof REASON_VISIBILITY_VENDOR;
  /** `field_overridden` */
  integrationId?: string;
  integrationName?: string | null;
  field?: string;
  pairSlugs?: readonly [string, string] | null;
  /** `logo_overridden` */
  logoSubject?: AeciOverrideLogoSubject;
  /** `logo_overridden`: true when AECi removed the logo rather than replacing it. */
  logoCleared?: boolean;
  /** `seat_revoked` */
  seatUserId?: string;
  seatName?: string | null;
  /** `field_corrected` / `field_lock_lifted` (AECI-1237) on a company or product. */
  recordSubject?: AeciOverrideRecordSubject;
  /** `field_corrected`: the value AECi set, as text, or `null` for a cleared field. */
  value?: string | null;
  /** `field_corrected` / `field_lock_lifted`: the `field_overrides` row. */
  overrideId?: string;
  /** `license_revoked` (AECI-1371): the license, and the product it was on (`null`
   *  when unassigned). `license_release_*` (AECI-1373): the request and its license.
   *  The product is in `recordSubject`, absent when it is gone. */
  licenseId?: string;
  licenseProduct?: { slug: string; name: string } | null;
  releaseRequestId?: string;
  /** `listing_hidden` / `listing_restored` (AECI-1238): the `listing_hides` row, and
   *  on a hide its kind. The record is in `recordSubject`. */
  listingHideId?: string;
  hideKind?: ListingHideKind;
  /** `field_hidden` / `field_hide_cleared` (AECI-1238 §11d.7): the `field_hides` row,
   *  and on a clear how it ended. The field is in `field`. */
  fieldHideId?: string;
  hideClearKind?: 'restored' | 'corrected';
  /** `flow_corrected` / `flow_correction_lifted` (AECI-2139): the correction row, the
   *  flow's data type, the public source, and whether AECi listed the right direction. */
  flowCorrectionId?: string;
  dataObjectName?: string;
  sourceUrl?: string;
  flowRedirected?: boolean;
  /** `integration_moved` (AECI-2452): the product the row left and the one it joined.
   *  The new pair is in `pairSlugs`. */
  moveFromProduct?: { slug: string; name: string };
  moveToProduct?: { slug: string; name: string };
}

type Actor = { actorId: string | null; actorType: AuditLogEntry['actorType'] };

type EventInput =
  | {
      event: 'field_overridden';
      integrationId: string;
      integrationName: string | null;
      field: string;
      pairSlugs: readonly [string, string] | null;
      /** `'connector_evidenced_pair'` on a pair, as every pair write records it. */
      entityType: string;
    }
  | {
      event: 'logo_overridden';
      logoSubject: AeciOverrideLogoSubject;
      entityId: string;
      /** The write set `logo_url` to null. */
      cleared: boolean;
    }
  | { event: 'seat_revoked'; seatUserId: string; seatName: string | null }
  | ({
      event: 'field_hidden' | 'field_hide_cleared';
      fieldHideId: string;
      field: string;
      /** `field_hide_cleared` only. */
      clearKind?: 'restored' | 'corrected';
    } & (
      | {
          entityType: 'vendor' | 'product';
          entityId: string;
          recordSubject: AeciOverrideRecordSubject;
        }
      | {
          entityType: 'integration' | 'connector_evidenced_pair';
          entityId: string;
          integrationName: string | null;
          pairSlugs: readonly [string, string] | null;
        }
    ))
  | ({
      event: 'field_corrected' | 'field_lock_lifted';
      overrideId: string;
      field: string;
      /** `field_corrected` only. */
      value?: string | null;
    } & (
      | {
          /** `vendor` or `product`. */
          entityType: 'vendor' | 'product';
          entityId: string;
          recordSubject: AeciOverrideRecordSubject;
        }
      | {
          /** `integration` or `connector_evidenced_pair`. */
          entityType: 'integration' | 'connector_evidenced_pair';
          entityId: string;
          integrationName: string | null;
          pairSlugs: readonly [string, string] | null;
        }
    ))
  | {
      event: 'flow_corrected' | 'flow_correction_lifted';
      correctionId: string;
      /** `integration` or `connector_evidenced_pair`. */
      entityType: 'integration' | 'connector_evidenced_pair';
      entityId: string;
      integrationName: string | null;
      pairSlugs: readonly [string, string] | null;
      dataObjectName: string;
      sourceUrl: string;
      /** AECi listed the flow in the right direction (`flow_corrected` only). */
      redirected?: boolean;
    }
  | {
      event: 'integration_moved';
      /** `integration` or `connector_evidenced_pair`. */
      entityType: 'integration' | 'connector_evidenced_pair';
      entityId: string;
      integrationName: string | null;
      /** The NEW pair. */
      pairSlugs: readonly [string, string];
      fromProduct: { slug: string; name: string };
      toProduct: { slug: string; name: string };
    }
  | {
      event: 'license_revoked';
      /** Files under the account, like every license row (`lib/license.ts`). */
      billingAccountId: string;
      licenseId: string;
      /** The product the license was on. `null`: it was unassigned. */
      product: { id: string; slug: string; name: string } | null;
    }
  | {
      event: 'license_release_approved' | 'license_release_declined';
      requestId: string;
      licenseId: string;
      billingAccountId: string;
      /** The product the license was (or still is) on. `null` when it is gone. */
      product: { id: string; slug: string; name: string } | null;
    }
  | {
      event: 'listing_hidden' | 'listing_restored';
      /** The `listing_hides` row: the record's own, or its child row. */
      hideId: string;
      /** `listing_hidden` only. */
      hideKind?: ListingHideKind;
      entityType: 'vendor' | 'product';
      entityId: string;
      recordSubject: AeciOverrideRecordSubject;
    };

/**
 * The `notification.sent` row for one AECi override, to one vendor. Push it into the
 * override's own batch, after the guarded write, so it commits with it.
 */
export function aeciOverrideNotificationAudit(
  notification: AeciOverridePortalNotificationId,
  actor: Actor,
  input: EventInput & { vendorId: string; reason: string },
): AuditLogEntry {
  if (AECI_OVERRIDE_NOTIFICATION_IDS[input.event] !== notification) {
    throw new Error(`${notification} does not record a ${input.event} event`);
  }
  const base = {
    kind: AECI_OVERRIDE_NOTIFICATION_KIND,
    notificationId: notification,
    event: input.event,
    vendorId: input.vendorId,
    reason: input.reason,
    reasonVisibility: REASON_VISIBILITY_VENDOR,
  } as const;
  let metadata: AeciOverrideNotificationMetadata;
  let entity: Pick<AuditLogEntry, 'entityType' | 'entityId'>;
  switch (input.event) {
    case 'field_overridden':
      metadata = {
        ...base,
        integrationId: input.integrationId,
        integrationName: input.integrationName,
        field: input.field,
        pairSlugs: input.pairSlugs ? orderedPairSlugs(...input.pairSlugs) : null,
      };
      entity = { entityType: input.entityType, entityId: input.integrationId };
      break;
    case 'logo_overridden':
      metadata = { ...base, logoSubject: input.logoSubject, logoCleared: input.cleared };
      entity = { entityType: input.logoSubject.type, entityId: input.entityId };
      break;
    case 'seat_revoked':
      metadata = { ...base, seatUserId: input.seatUserId, seatName: input.seatName };
      entity = { entityType: 'profile', entityId: input.seatUserId };
      break;
    case 'field_corrected':
    case 'field_lock_lifted':
      metadata = {
        ...base,
        field: input.field,
        overrideId: input.overrideId,
        ...(input.event === 'field_corrected' ? { value: input.value ?? null } : {}),
        ...('recordSubject' in input
          ? { recordSubject: input.recordSubject }
          : {
              integrationId: input.entityId,
              integrationName: input.integrationName,
              pairSlugs: input.pairSlugs ? orderedPairSlugs(...input.pairSlugs) : null,
            }),
      };
      entity = { entityType: input.entityType, entityId: input.entityId };
      break;
    case 'field_hidden':
    case 'field_hide_cleared':
      metadata = {
        ...base,
        field: input.field,
        fieldHideId: input.fieldHideId,
        ...(input.event === 'field_hide_cleared' && input.clearKind
          ? { hideClearKind: input.clearKind }
          : {}),
        ...('recordSubject' in input
          ? { recordSubject: input.recordSubject }
          : {
              integrationId: input.entityId,
              integrationName: input.integrationName,
              pairSlugs: input.pairSlugs ? orderedPairSlugs(...input.pairSlugs) : null,
            }),
      };
      entity = { entityType: input.entityType, entityId: input.entityId };
      break;
    case 'flow_corrected':
    case 'flow_correction_lifted':
      metadata = {
        ...base,
        flowCorrectionId: input.correctionId,
        integrationId: input.entityId,
        integrationName: input.integrationName,
        pairSlugs: input.pairSlugs ? orderedPairSlugs(...input.pairSlugs) : null,
        dataObjectName: input.dataObjectName,
        sourceUrl: input.sourceUrl,
        ...(input.event === 'flow_corrected' ? { flowRedirected: input.redirected === true } : {}),
      };
      entity = { entityType: input.entityType, entityId: input.entityId };
      break;
    case 'integration_moved':
      metadata = {
        ...base,
        integrationId: input.entityId,
        integrationName: input.integrationName,
        pairSlugs: orderedPairSlugs(...input.pairSlugs),
        moveFromProduct: { slug: input.fromProduct.slug, name: input.fromProduct.name },
        moveToProduct: { slug: input.toProduct.slug, name: input.toProduct.name },
      };
      entity = { entityType: input.entityType, entityId: input.entityId };
      break;
    case 'license_revoked':
      metadata = {
        ...base,
        licenseId: input.licenseId,
        licenseProduct: input.product
          ? { slug: input.product.slug, name: input.product.name }
          : null,
      };
      // Filed under the billing account, beside the license's own audit rows.
      entity = { entityType: 'billing_account', entityId: input.billingAccountId };
      break;
    case 'license_release_approved':
    case 'license_release_declined':
      metadata = {
        ...base,
        releaseRequestId: input.requestId,
        licenseId: input.licenseId,
        ...(input.product
          ? {
              recordSubject: {
                type: 'product' as const,
                slug: input.product.slug,
                name: input.product.name,
              },
            }
          : {}),
      };
      // Filed under the billing account, beside the license's own audit rows.
      entity = { entityType: 'billing_account', entityId: input.billingAccountId };
      break;
    case 'listing_hidden':
    case 'listing_restored':
      metadata = {
        ...base,
        recordSubject: input.recordSubject,
        listingHideId: input.hideId,
        ...(input.event === 'listing_hidden' && input.hideKind ? { hideKind: input.hideKind } : {}),
      };
      entity = { entityType: input.entityType, entityId: input.entityId };
      break;
  }
  return {
    actorId: actor.actorId,
    actorType: actor.actorType,
    action: NOTIFICATION_SENT_ACTION,
    ...entity,
    // AECI-1192: `notification.sent` carries the RECIPIENT in `vendor_id`.
    vendorId: input.vendorId,
    ...(input.event === 'logo_overridden' && input.logoSubject.type === 'product'
      ? { productId: input.entityId }
      : {}),
    ...((input.event === 'field_corrected' ||
      input.event === 'field_lock_lifted' ||
      input.event === 'field_hidden' ||
      input.event === 'field_hide_cleared') &&
    input.entityType === 'product'
      ? { productId: input.entityId }
      : {}),
    ...((input.event === 'license_revoked' ||
      input.event === 'license_release_approved' ||
      input.event === 'license_release_declined') &&
    input.product
      ? { productId: input.product.id }
      : {}),
    ...((input.event === 'listing_hidden' || input.event === 'listing_restored') &&
    input.entityType === 'product'
      ? { productId: input.entityId }
      : {}),
    metadata,
  };
}
