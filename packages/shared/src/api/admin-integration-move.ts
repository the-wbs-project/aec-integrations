import { z } from 'zod';

import { AdminInternalNoteSchema, AdminReasonSchema } from './admin-reason';
import { PageQuerySchema, paginatedResponseSchema } from './common';
import {
  IntegrationMoveAnchorSchema,
  IntegrationMoveLaneSchema,
  IntegrationMoveOutcomeSchema,
  IntegrationMoveProductSchema,
  MoveIntegrationNameSchema,
} from './integration-move';
import {
  IntegrationMoveRequestStatusSchema,
  VendorIntegrationMoveRequestSchema,
} from './integration-move-requests';

/**
 * The AECi move and the move request queue (AECI-2452 /
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.9, `ADMIN_PANEL_SPEC.md` §5.17c).
 *
 *   GET   /api/admin/integrations/:id/move-check  the status check, AECi as caller
 *   POST  /api/admin/integrations/:id/move        AECi moves a row promote refuses
 *   GET   /api/admin/move-requests                the queue, by status, newest first
 *   PATCH /api/admin/move-requests/:id            move it, or decline it with a reason
 *
 * The move check reuses the vendor read's query and response
 * (`IntegrationMoveCheckQuerySchema`, `IntegrationMoveCheckResponseSchema`).
 *
 * i18n note: framework-agnostic package (no `$localize`). The console renders its own
 * copy from the codes below.
 */

/**
 * `POST /api/admin/integrations/:id/move`. An AECi override (§11d.2): `reason` is
 * required and shown to the owner, `internalNote` is optional and never shown to a
 * vendor. `.strict()`: an unknown key is a `400`. There is no `expected_lane`: the
 * console confirms the move through its danger form, and the route answers the lane
 * the status check gives at commit. `name` (AECI-2481) renames the row in the move's
 * batch, on the owner edit's rule (`MoveIntegrationNameSchema`). An AECi rename sets
 * no field lock.
 */
export const AdminMoveIntegrationSchema = z
  .object({
    from_product_id: z.string().uuid(),
    to_product_id: z.string().uuid(),
    reason: AdminReasonSchema,
    internalNote: AdminInternalNoteSchema,
    name: MoveIntegrationNameSchema,
  })
  .strict();
export type AdminMoveIntegrationRequest = z.input<typeof AdminMoveIntegrationSchema>;

/** What the AECi move answers: the row after the move, and what it kept, cleared and
 *  re-keyed. */
export const AdminMovedIntegrationSchema = z.object({
  id: z.string(),
  anchor: IntegrationMoveAnchorSchema,
  lane: z.union([z.literal(1), z.literal(2)]),
  from_product_id: z.string(),
  to_product_id: z.string(),
  /** The row's two endpoints after the move. On `integrations` `a` is the source, on
   *  a pair the lower id. */
  products: z.object({ a: IntegrationMoveProductSchema, b: IntegrationMoveProductSchema }),
  frame_reversed: z.boolean(),
  same_company: z.boolean(),
  updated_at: z.string(),
  /** The new public pair page, and the old one that now answers `301` to it. */
  pair_path: z.string(),
  previous_pair_path: z.string(),
  /** The private threads with the leaving company that the move closed (ruling 6). */
  closed_thread_ids: z.array(z.string()),
});
export type AdminMovedIntegration = z.infer<typeof AdminMovedIntegrationSchema>;

export const AdminMoveIntegrationResponseSchema = z.object({
  integration: AdminMovedIntegrationSchema,
  outcome: IntegrationMoveOutcomeSchema,
});
export type AdminMoveIntegrationResponse = z.infer<typeof AdminMoveIntegrationResponseSchema>;

// ─── The queue ──────────────────────────────────────────────────────────────

/**
 * Why an open request can no longer be moved as filed. `null` while it can.
 *
 *   - `row_gone`: the row is in neither table.
 *   - `endpoint_changed`: the product to change is no longer on the row, or the new
 *     product already is, or the row moved since the request was filed (an
 *     `integration_endpoint_moves` row newer than the request).
 *
 * An accept of a stale request answers `409 INTEGRATION_MOVE_REQUEST_STALE`.
 */
export const MOVE_REQUEST_STALE_REASONS = ['row_gone', 'endpoint_changed'] as const;
export const MoveRequestStaleReasonSchema = z.enum(MOVE_REQUEST_STALE_REASONS);
export type MoveRequestStaleReason = z.infer<typeof MoveRequestStaleReasonSchema>;

/** A company named on a request. `null` when it is no longer on record. */
const AdminMoveRequestCompanySchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
});

/**
 * One request, as AECi reads it: the vendor's view (`VendorIntegrationMoveRequestSchema`)
 * plus the asking company, the owner on file, the connector and whether the request is
 * stale. The note is the vendor's own words to AECi.
 */
export const AdminIntegrationMoveRequestSchema = VendorIntegrationMoveRequestSchema.extend({
  vendor: AdminMoveRequestCompanySchema.nullable(),
  /** The owner on file of the row, or `null` when none is or the row is gone. */
  owner: AdminMoveRequestCompanySchema.nullable(),
  /** The connector that delivers the row, or `null` on a direct row. */
  connector: IntegrationMoveProductSchema.nullable(),
  stale_reason: MoveRequestStaleReasonSchema.nullable(),
  /**
   * AECI-2481: AECi locked the row's name (§11d.5), so "Move it" cannot rename it and
   * the console shows the name read-only. `integration_name` is the current name. `false`
   * when the row is gone. Defaulted for deploy skew.
   */
  name_locked: z.boolean().default(false),
});
export type AdminIntegrationMoveRequest = z.infer<typeof AdminIntegrationMoveRequestSchema>;

/** `GET /api/admin/move-requests`: one status, newest first. */
export const ListAdminMoveRequestsQuerySchema = PageQuerySchema.extend({
  status: IntegrationMoveRequestStatusSchema.default('open'),
});
export type ListAdminMoveRequestsQuery = z.infer<typeof ListAdminMoveRequestsQuerySchema>;

export const ListAdminMoveRequestsResponseSchema = paginatedResponseSchema(
  AdminIntegrationMoveRequestSchema,
);
export type ListAdminMoveRequestsResponse = z.infer<typeof ListAdminMoveRequestsResponseSchema>;

/**
 * `PATCH /api/admin/move-requests/:id`. Both decisions need a reason the vendor reads.
 *
 *   - `move`: AECi runs the move the request names and sets the request `moved`, in one
 *     batch. `reason` is the AECi move's own (§11d.2), shown to the owner.
 *     `internalNote` is optional and never shown. `name` (AECI-2481) renames the row in
 *     the same batch, as on the AECi move.
 *   - `decline`: `reason` is shown to the vendor that asked.
 */
export const DecideMoveRequestSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('move'),
      reason: AdminReasonSchema,
      internalNote: AdminInternalNoteSchema,
      name: MoveIntegrationNameSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('decline'),
      reason: AdminReasonSchema,
      internalNote: AdminInternalNoteSchema,
    })
    .strict(),
]);
export type DecideMoveRequest = z.input<typeof DecideMoveRequestSchema>;

export const DecideMoveRequestResponseSchema = z.object({
  request: AdminIntegrationMoveRequestSchema,
  /** The lane the move ran in, on a `move`. `null` on a decline. */
  lane: IntegrationMoveLaneSchema.nullable(),
});
export type DecideMoveRequestResponse = z.infer<typeof DecideMoveRequestResponseSchema>;
