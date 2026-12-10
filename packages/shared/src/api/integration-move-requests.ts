import { z } from 'zod';

import { IntegrationMoveAnchorSchema, IntegrationMoveProductSchema } from './integration-move';

/**
 * The request to AECi for a move the caller cannot make itself (AECI-2449 /
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.8).
 *
 *   POST /api/vendor/integrations/:id/move-requests   { from_product_id, to_product_id, note? }
 *   POST /api/vendor/move-requests/:id/withdraw
 *   GET  /api/vendor/move-requests                     the vendor's own, for Messages
 *
 * One table (`integration_move_requests`) and one queue serve lane 3
 * (`company_change`), lane 4 (`connector_delivered`) and "Report wrong product"
 * (`not_owner`). The reason comes from the status check (`checkIntegrationMove`),
 * never from the body.
 *
 * i18n note: framework-agnostic package (no `$localize`). The portal renders its own
 * copy from the codes below.
 */

/** The longest note a vendor may add. */
export const MOVE_REQUEST_NOTE_MAX = 2000;

/** The three lane reasons a request can carry (§4.9.4 rows 5 to 7). */
export const INTEGRATION_MOVE_REQUEST_REASONS = [
  'company_change',
  'connector_delivered',
  'not_owner',
] as const;
export const IntegrationMoveRequestReasonSchema = z.enum(INTEGRATION_MOVE_REQUEST_REASONS);
export type IntegrationMoveRequestReason = z.infer<typeof IntegrationMoveRequestReasonSchema>;

/**
 * Where a request stands. `open` until AECi moves it (`moved`) or declines it
 * (`declined`, with a reason the vendor reads), the vendor withdraws it (`withdrawn`),
 * or a retire of the row closes it (`closed`). Validated here, with no CHECK on the
 * column (a CHECK change is a table recreate).
 */
export const INTEGRATION_MOVE_REQUEST_STATUSES = [
  'open',
  'moved',
  'declined',
  'withdrawn',
  'closed',
] as const;
export const IntegrationMoveRequestStatusSchema = z.enum(INTEGRATION_MOVE_REQUEST_STATUSES);
export type IntegrationMoveRequestStatus = z.infer<typeof IntegrationMoveRequestStatusSchema>;

/** The body of `POST /api/vendor/integrations/:id/move-requests`. `.strict()`: an
 *  unknown key, a `reason_code` included, is a `400`. A blank note is no note. */
export const CreateIntegrationMoveRequestSchema = z
  .object({
    from_product_id: z.string().uuid(),
    to_product_id: z.string().uuid(),
    note: z
      .string()
      .trim()
      .max(MOVE_REQUEST_NOTE_MAX)
      .optional()
      .transform((v) => (v ? v : undefined)),
  })
  .strict();
export type CreateIntegrationMoveRequest = z.input<typeof CreateIntegrationMoveRequestSchema>;

/** One request, as the asking vendor reads it. Every seat of the vendor sees it. */
export const VendorIntegrationMoveRequestSchema = z.object({
  id: z.string().uuid(),
  integration_id: z.string(),
  /** `null` when the row no longer exists in either table. */
  anchor: IntegrationMoveAnchorSchema.nullable(),
  integration_name: z.string().nullable(),
  /** The side to change, the new product and the other side, as they are now named.
   *  `null` for a product no longer in the catalog. */
  from_product: IntegrationMoveProductSchema.nullable(),
  to_product: IntegrationMoveProductSchema.nullable(),
  unchanged_product: IntegrationMoveProductSchema.nullable(),
  reason_code: IntegrationMoveRequestReasonSchema,
  note: z.string().nullable(),
  status: IntegrationMoveRequestStatusSchema,
  /** AECi's reason on a decided request. Always present on a decline. */
  decision_reason: z.string().nullable(),
  decided_at: z.string().nullable(),
  /** The row's public pair page now, or `null` when it has none. */
  pair_path: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type VendorIntegrationMoveRequest = z.infer<typeof VendorIntegrationMoveRequestSchema>;

export const IntegrationMoveRequestResponseSchema = z.object({
  request: VendorIntegrationMoveRequestSchema,
});
export type IntegrationMoveRequestResponse = z.infer<typeof IntegrationMoveRequestResponseSchema>;

export const ListVendorIntegrationMoveRequestsResponseSchema = z.object({
  requests: z.array(VendorIntegrationMoveRequestSchema),
});
export type ListVendorIntegrationMoveRequestsResponse = z.infer<
  typeof ListVendorIntegrationMoveRequestsResponseSchema
>;

// ─── The notices (`kind: 'integration_move_request'`) ────────────────────────

/**
 * The three events a request writes to a vendor's feed:
 *
 *   - `submitted`: to the OWNER of a claimed row, when another vendor sends a
 *     `not_owner` request (registry id `portal-move-request-submitted`). It names the
 *     two products and never the note.
 *   - `moved`: to the asking vendor, when AECi moves the row (AECI-2452,
 *     `portal-move-request-moved`).
 *   - `declined`: to the asking vendor, with AECi's reason (AECI-2452,
 *     `portal-move-request-declined`).
 */
export const INTEGRATION_MOVE_REQUEST_EVENTS = ['submitted', 'moved', 'declined'] as const;
export const IntegrationMoveRequestEventSchema = z.enum(INTEGRATION_MOVE_REQUEST_EVENTS);
export type IntegrationMoveRequestEvent = z.infer<typeof IntegrationMoveRequestEventSchema>;

/**
 * A move request notice on `GET /api/vendor/notifications`. A snapshot: names as they
 * were when it was written.
 */
export const VendorIntegrationMoveRequestNotificationSchema = z.object({
  kind: z.literal('integration_move_request'),
  /** The `audit_log` row id. */
  id: z.string().uuid(),
  event: IntegrationMoveRequestEventSchema,
  request_id: z.string().uuid(),
  integration_id: z.string(),
  integration_name: z.string().nullable(),
  from_product: IntegrationMoveProductSchema,
  to_product: IntegrationMoveProductSchema,
  /** On `submitted`: the company that asked. `null` on the other two. */
  requester_name: z.string().nullable(),
  /** On `declined`: AECi's reason. `null` on the other two. */
  reason: z.string().nullable(),
  pair_path: z.string().nullable(),
  created_at: z.string(),
});
export type VendorIntegrationMoveRequestNotification = z.infer<
  typeof VendorIntegrationMoveRequestNotificationSchema
>;
