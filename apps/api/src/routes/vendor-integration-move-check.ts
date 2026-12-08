/**
 * The move's pre-check read (AECI-2447 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.6) —
 * Drizzle/D1.
 *
 *   GET /api/vendor/integrations/:id/move-check?from_product_id=&to_product_id=
 *
 * The wizard calls it with no products for step 1, then with the side to change and
 * the new product for steps 2 to 4. It returns the status check, the lane and the
 * outcome. The client holds no lane logic.
 *
 * ── ONE RULE, THE WRITE'S OWN ───────────────────────────────────────────────
 * The answer is `checkIntegrationMove` (`lib/integration-move.ts`), the function the
 * move write (AECI-2448) and the AECi move (AECI-2452) call. So the screen and the
 * save cannot disagree.
 *
 * ── A READ, AND NOTHING NEW EXPOSED ─────────────────────────────────────────
 * `requireVendor()` only. Reads are never rate-limited (`waf-rate-limits.md` §6).
 * No audit row, no purge, no cache tag: `json()` stamps `private, no-store`. A row
 * the caller neither owns nor has an endpoint on is the same `404` as an unknown id,
 * and every count is of records on a row the caller already lists.
 */

import { IntegrationMoveCheckQuerySchema, IntegrationMoveCheckResponseSchema } from '@aeci/shared';

import { getDb } from '../db/client';
import { ApiError } from '../errors';
import { json } from '../http';
import { validateResponseInDev, type DbFactory } from '../lib/handler-utils';
import { checkIntegrationMove, toMoveCheckResponse } from '../lib/integration-move';
import { sessionVendorId, type VendorContext } from './vendor-shared';

export function createIntegrationMoveCheckHandler(
  dbFor: DbFactory = getDb,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const vendorId = sessionVendorId(c);
    const { db } = dbFor(c.env);
    const integrationId = c.req.param('id');
    if (!integrationId) {
      throw new ApiError(400, 'VALIDATION_FAILED', 'Missing id', { field: 'id' });
    }

    // 1. Shape: 400 for a malformed id, an unknown key, or one product without the other.
    const query = IntegrationMoveCheckQuerySchema.parse(c.req.query());
    const proposal =
      query.from_product_id && query.to_product_id
        ? { fromProductId: query.from_product_id, toProductId: query.to_product_id }
        : null;

    // 2. The status check: its 404s and 400, then the facts, the lane and the outcome.
    const check = await checkIntegrationMove(
      db,
      { kind: 'vendor', vendorId },
      integrationId,
      proposal,
    );

    const body = toMoveCheckResponse(check);
    validateResponseInDev(c.env, () => IntegrationMoveCheckResponseSchema.parse(body));
    return json(body);
  };
}
