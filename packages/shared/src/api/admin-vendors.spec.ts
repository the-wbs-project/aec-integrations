import { describe, expect, it } from 'vitest';

import {
  ADMIN_VENDOR_SORT_DEFAULT_ORDER,
  AdminRevokeSeatSchema,
  AdminReturnRecordsResponseSchema,
  AdminReturnRecordsSchema,
  AdminAuditRowSchema,
  AdminVendorAuditQuerySchema,
  AdminVendorDetailSchema,
  AdminVendorProductRowSchema,
  AdminVendorRowSchema,
  AdminVendorSortSchema,
  AdminVendorsListQuerySchema,
  VendorProductRolesSchema,
} from './admin-vendors';

/**
 * The AECI-652 wire contracts. One of these cases guards a decision that is easy
 * to "simplify" back into a defect:
 *
 *  - `before_state` is `z.unknown().nullable()`, which in Zod 4 still REJECTS a
 *    missing key while accepting any present value. `z.record(...)` would reject
 *    a historical scalar snapshot; a plain `.optional()` would let a missed
 *    construction site ship as `undefined` (R10).
 */

const VENDOR_ID = '00000000-0000-4000-8000-000000000010';

describe('AdminVendorsListQuerySchema', () => {
  it('applies the shared page defaults', () => {
    const parsed = AdminVendorsListQuerySchema.parse({});
    expect(parsed.page).toBe(1);
    expect(parsed.perPage).toBe(24);
    // `name`, not the public list's `created`: this is a lookup surface, and
    // `created_at` is not even on `AdminVendorRowSchema` to sort by.
    expect(parsed.sort).toBe('name');
  });

  it('accepts a sort key for every column the operator table renders', () => {
    for (const key of ['name', 'slug', 'verified', 'licenses', 'products', 'updated', 'claimed']) {
      expect(AdminVendorSortSchema.safeParse(key).success, key).toBe(true);
    }
  });

  it('rejects the entitlement and term keys AECI-1375 retired', () => {
    expect(AdminVendorSortSchema.safeParse('entitlement').success).toBe(false);
    expect(AdminVendorSortSchema.safeParse('term').success).toBe(false);
  });

  it('rejects the public sort keys it does not implement', () => {
    // The admin enum is deliberately not `VendorSortSchema`. `created` has no
    // column on the row, so a header could not state its direction honestly.
    expect(AdminVendorSortSchema.safeParse('created').success).toBe(false);
    expect(AdminVendorsListQuerySchema.safeParse({ sort: 'created' }).success).toBe(false);
  });

  it('rejects perPage above the shared cap', () => {
    expect(AdminVendorsListQuerySchema.safeParse({ perPage: '101' }).success).toBe(false);
  });

  it('no longer carries a verified filter (AECI-1375)', () => {
    expect(AdminVendorsListQuerySchema.parse({ verified: 'true' })).not.toHaveProperty('verified');
  });

  it('parses the claimed filter as a real boolean, never coercing "false" to true (AECI-1934)', () => {
    expect(AdminVendorsListQuerySchema.parse({ claimed: 'true' }).claimed).toBe(true);
    expect(AdminVendorsListQuerySchema.parse({ claimed: 'false' }).claimed).toBe(false);
    expect(AdminVendorsListQuerySchema.parse({}).claimed).toBeUndefined();
  });

  it('rejects a claimed value that is not true or false', () => {
    for (const claimed of ['yes', '1', '', 'TRUE']) {
      expect(AdminVendorsListQuerySchema.safeParse({ claimed }).success, claimed).toBe(false);
    }
  });

  it('sorts claimed most recent first by default', () => {
    expect(ADMIN_VENDOR_SORT_DEFAULT_ORDER.claimed).toBe('desc');
  });
});

describe('AdminVendorRowSchema', () => {
  const base = {
    id: VENDOR_ID,
    slug: 'acme-corp',
    company_name: 'Acme Corp',
    verified: true,
    live_license_count: 2,
    product_count: 3,
    updated_at: '2026-08-20T00:00:00.000Z',
    owned_at: '2026-11-01T09:30:00.000Z',
  };

  it('accepts a fully populated row', () => {
    expect(AdminVendorRowSchema.parse(base).slug).toBe('acme-corp');
  });

  it('accepts a null owned_at for an unclaimed vendor', () => {
    expect(AdminVendorRowSchema.parse({ ...base, owned_at: null }).owned_at).toBeNull();
  });

  it('rejects a MISSING owned_at (R10 — required-nullable, never optional)', () => {
    const { owned_at: _owned, ...without } = base;
    expect(AdminVendorRowSchema.safeParse(without).success).toBe(false);
  });

  it('accepts zero live licenses', () => {
    expect(AdminVendorRowSchema.parse({ ...base, live_license_count: 0 }).live_license_count).toBe(
      0,
    );
  });

  it('rejects a negative or fractional live license count', () => {
    expect(AdminVendorRowSchema.safeParse({ ...base, live_license_count: -1 }).success).toBe(false);
    expect(AdminVendorRowSchema.safeParse({ ...base, live_license_count: 1.5 }).success).toBe(
      false,
    );
  });

  it('rejects a MISSING live_license_count (R10)', () => {
    const { live_license_count: _count, ...without } = base;
    expect(AdminVendorRowSchema.safeParse(without).success).toBe(false);
  });
});

describe('AdminVendorDetailSchema', () => {
  const base = {
    id: VENDOR_ID,
    slug: 'acme-corp',
    company_name: 'Acme Corp',
    description: null,
    website: null,
    headquarters: null,
    logo_url: null,
    verified: false,
    promotion_status: 'promoted',
    maintained_by: 'aeci',
    last_reviewed_at: null,
    owned_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-08-20T00:00:00.000Z',
    seats: [],
    seat_emails_available: true,
    pending_invites: [],
    product_count: 0,
    product_roles: { application: 0, connector: 0, hybrid: 0, total: 0 },
    is_pure_connector_vendor: false,
    owned_integrations: { integrations: 0, connector_evidenced: 0, total: 0 },
    integration_count: 0,
    claim_counts: { open: 0, in_review: 0, resolved: 0, rejected: 0 },
    open_proposal_count: 0,
    listing_hide: null,
    listing_hide_products: [],
  };

  it('accepts a vendor with no seats', () => {
    expect(AdminVendorDetailSchema.parse(base).seats).toEqual([]);
  });

  it('distinguishes seats: null (unavailable) from [] (none)', () => {
    // The whole tri-state discipline in one assertion: both parse, and they mean
    // different things. An `[]` when the roster query failed would tell an
    // operator the vendor has no seats, which is a wrong answer, not a degraded
    // one.
    expect(AdminVendorDetailSchema.parse({ ...base, seats: null }).seats).toBeNull();
    expect(AdminVendorDetailSchema.parse(base).seats).toEqual([]);
  });

  it('accepts a seat row with role and work_email_verified', () => {
    const parsed = AdminVendorDetailSchema.parse({
      ...base,
      seats: [
        {
          user_id: '00000000-0000-4000-8000-000000000020',
          display_name: 'Ada',
          email: null,
          banned: false,
          owner: true,
          role: 'vendor_admin',
          work_email_verified: true,
          created_at: '2026-02-01T00:00:00.000Z',
        },
      ],
    });
    expect(parsed.seats?.[0].role).toBe('vendor_admin');
  });

  it('rejects a seat that still carries the portal-only is_self flag', () => {
    // Omitted deliberately: an admin holds no seat, so `is_self` would always be
    // `false` and would invite the reader to wonder whose page this is.
    const parsed = AdminVendorDetailSchema.parse({
      ...base,
      seats: [
        {
          user_id: '00000000-0000-4000-8000-000000000020',
          display_name: null,
          email: null,
          banned: false,
          owner: false,
          role: 'vendor_admin',
          work_email_verified: false,
          created_at: '2026-02-01T00:00:00.000Z',
          is_self: true,
        },
      ],
    });
    expect(parsed.seats?.[0]).not.toHaveProperty('is_self');
  });

  it('requires all four claim-count buckets', () => {
    expect(
      AdminVendorDetailSchema.safeParse({
        ...base,
        claim_counts: { open: 0, resolved: 0, rejected: 0 },
      }).success,
    ).toBe(false);
  });
});

describe('AdminVendorAuditQuerySchema', () => {
  it('defaults scope to `all`', () => {
    expect(AdminVendorAuditQuerySchema.parse({}).scope).toBe('all');
  });

  it('accepts the two narrowed scopes', () => {
    expect(AdminVendorAuditQuerySchema.parse({ scope: 'entity' }).scope).toBe('entity');
    expect(AdminVendorAuditQuerySchema.parse({ scope: 'actor' }).scope).toBe('actor');
  });

  it('rejects an unknown scope', () => {
    expect(AdminVendorAuditQuerySchema.safeParse({ scope: 'everything' }).success).toBe(false);
  });
});

describe('AdminAuditRowSchema', () => {
  const base = {
    id: '00000000-0000-4000-8000-000000000100',
    action: 'vendor_entitlement.set',
    actor: null,
    actor_type: 'admin',
    entity_type: 'vendor_entitlement',
    entity_id: VENDOR_ID,
    created_at: '2026-08-20T00:00:00.000Z',
    before_state: null,
    after_state: { status: 'active' },
  };

  it('accepts an object snapshot', () => {
    expect(AdminAuditRowSchema.parse(base).after_state).toEqual({ status: 'active' });
  });

  it('accepts a SCALAR snapshot without throwing', () => {
    // Written by code that may no longer exist, in a table nothing prunes. A
    // `z.record(...)` here would make `validateResponseInDev` throw on a row the
    // viewer should simply render.
    expect(AdminAuditRowSchema.parse({ ...base, before_state: 'a bare string' }).before_state).toBe(
      'a bare string',
    );
    expect(AdminAuditRowSchema.parse({ ...base, before_state: 42 }).before_state).toBe(42);
    expect(AdminAuditRowSchema.safeParse({ ...base, before_state: [1, 2] }).success).toBe(true);
  });

  it('REJECTS a missing before_state key', () => {
    // The non-obvious half of `z.unknown().nullable()`: Zod 4 made `unknown`
    // non-optional, so a construction site that forgets the field still fails
    // `validateResponseInDev` rather than shipping `undefined` (R10).
    const { before_state: _before, ...withoutBefore } = base;
    expect(AdminAuditRowSchema.safeParse(withoutBefore).success).toBe(false);
  });

  it('accepts a null entity_type — it carries no CHECK and old rows omit it', () => {
    expect(
      AdminAuditRowSchema.parse({ ...base, entity_type: null, entity_id: null }).entity_type,
    ).toBeNull();
  });

  it('accepts an unrecognised action and entity_type as plain strings', () => {
    // An enum here would turn a NEW writer elsewhere in the codebase into a 500
    // on this screen.
    expect(
      AdminAuditRowSchema.safeParse({
        ...base,
        action: 'something.invented_next_year',
        entity_type: 'brand_new_thing',
      }).success,
    ).toBe(true);
  });

  it('accepts an actor with a null display name and email', () => {
    const parsed = AdminAuditRowSchema.parse({
      ...base,
      actor: {
        id: '00000000-0000-4000-8000-000000000020',
        display_name: null,
        email: null,
      },
    });
    expect(parsed.actor?.display_name).toBeNull();
  });
});

// ─── VendorProductRoles (AECI-738 / §5.2) ────────────────────────────────────

describe('VendorProductRolesSchema', () => {
  it('requires every bucket AND the total — total is not derived by the reader', () => {
    // `total` is on the wire rather than summed client-side because `total === 0`
    // is a distinct state ("owns nothing" = unknown, not exempt) that a caller
    // must be able to test without knowing the bucket list is exhaustive.
    expect(
      VendorProductRolesSchema.safeParse({ application: 1, connector: 0, hybrid: 0 }).success,
    ).toBe(false);
    expect(
      VendorProductRolesSchema.safeParse({
        application: 1,
        connector: 0,
        hybrid: 0,
        total: 1,
      }).success,
    ).toBe(true);
  });

  it('rejects negative and fractional counts', () => {
    const base = { application: 0, connector: 0, hybrid: 0, total: 0 };
    expect(VendorProductRolesSchema.safeParse({ ...base, connector: -1 }).success).toBe(false);
    expect(VendorProductRolesSchema.safeParse({ ...base, connector: 1.5 }).success).toBe(false);
  });
});

describe('AdminVendorDetailSchema — the payer-test fields', () => {
  const detail = {
    id: '00000000-0000-4000-8000-000000000001',
    slug: 'acme',
    company_name: 'Acme',
    description: null,
    website: null,
    headquarters: null,
    logo_url: null,
    verified: false,
    promotion_status: 'promoted',
    maintained_by: 'aeci',
    last_reviewed_at: null,
    owned_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    seats: [],
    seat_emails_available: true,
    pending_invites: [],
    product_count: 0,
    product_roles: { application: 0, connector: 0, hybrid: 0, total: 0 },
    is_pure_connector_vendor: false,
    owned_integrations: { integrations: 0, connector_evidenced: 0, total: 0 },
    integration_count: 0,
    claim_counts: { open: 0, in_review: 0, resolved: 0, rejected: 0 },
    open_proposal_count: 0,
    listing_hide: null,
    listing_hide_products: [],
  };

  it('parses with the breakdown present', () => {
    expect(AdminVendorDetailSchema.parse(detail).is_pure_connector_vendor).toBe(false);
  });

  it('rejects a NULL breakdown — unlike the claim queue, this read cannot degrade', () => {
    // The vendor-detail breakdown comes out of the request's own `db.batch`, so
    // there is no "unavailable" state to represent; the claim-queue copy is
    // nullable precisely because its enrichment is fail-soft.
    expect(AdminVendorDetailSchema.safeParse({ ...detail, product_roles: null }).success).toBe(
      false,
    );
    expect(
      AdminVendorDetailSchema.safeParse({ ...detail, is_pure_connector_vendor: null }).success,
    ).toBe(false);
  });

  it('rejects a NULL or OMITTED owned-integration count (AECI-1041)', () => {
    expect(AdminVendorDetailSchema.safeParse({ ...detail, owned_integrations: null }).success).toBe(
      false,
    );
    const { owned_integrations: _o, ...without } = detail;
    expect(AdminVendorDetailSchema.safeParse(without).success).toBe(false);
  });

  it('rejects an OMITTED breakdown (R10 — required, not optional)', () => {
    const { product_roles: _p, ...without } = detail;
    expect(AdminVendorDetailSchema.safeParse(without).success).toBe(false);
  });
});

describe('AdminVendorProductRowSchema', () => {
  const row = {
    logo_url: null,
    id: '00000000-0000-4000-8000-000000000030',
    slug: 'revit',
    name: 'Revit',
    product_role: 'application',
    connector_kind: null,
    is_primary: true,
    promotion_status: 'promoted',
    integration_count: 12,
    review_count: 7,
    rating_overall_avg: 4.2,
    updated_at: '2026-08-20T00:00:00.000Z',
    category_slugs: ['bim'],
    audience_slugs: [],
    phase_slugs: [],
    trade_slugs: ['mep'],
    data_object_slugs: [],
    in_product_family: false,
    listing_hide: null,
  };

  it('accepts a row and keeps a withheld average as null', () => {
    expect(AdminVendorProductRowSchema.parse(row).rating_overall_avg).toBe(4.2);
    expect(
      AdminVendorProductRowSchema.parse({ ...row, rating_overall_avg: null }).rating_overall_avg,
    ).toBeNull();
  });

  it('rejects an OMITTED average (R10 — required-nullable, never optional)', () => {
    // A missed construction site must fail `validateResponseInDev` rather than
    // ship as `undefined` and render as "no rating".
    const { rating_overall_avg: _r, ...without } = row;
    expect(AdminVendorProductRowSchema.safeParse(without).success).toBe(false);
  });

  it('rejects a role outside the closed enum', () => {
    // Unlike a seat's `role`, `products_product_role_check` is a closed list and
    // the payer test reads it — an unrecognised value must not render as if it
    // were understood.
    expect(AdminVendorProductRowSchema.safeParse({ ...row, product_role: 'iPaaS' }).success).toBe(
      false,
    );
  });

  it('accepts an unrecognised promotion_status — a reader must survive a widened CHECK', () => {
    expect(
      AdminVendorProductRowSchema.safeParse({ ...row, promotion_status: 'something_new' }).success,
    ).toBe(true);
  });
});

describe('AdminRevokeSeatSchema (AECI-1191)', () => {
  it('takes a trimmed reason', () => {
    expect(AdminRevokeSeatSchema.parse({ reason: ' Left the company ' })).toEqual({
      reason: 'Left the company',
    });
  });

  it.each([{}, { reason: '' }, { reason: '  ' }, { reason: 'ok', extra: 1 }])(
    'refuses %j',
    (body) => {
      expect(AdminRevokeSeatSchema.safeParse(body).success).toBe(false);
    },
  );
});

describe('AdminReturnRecordsSchema (AECI-1415)', () => {
  it('takes a trimmed reason and an optional internal note', () => {
    expect(
      AdminReturnRecordsSchema.parse({ reason: ' Approved by mistake ', internalNote: 'n' }),
    ).toEqual({ reason: 'Approved by mistake', internalNote: 'n' });
  });

  it.each([{}, { reason: '' }, { reason: '  ' }, { reason: 'ok', extra: 1 }])(
    'refuses %j',
    (body) => {
      expect(AdminReturnRecordsSchema.safeParse(body).success).toBe(false);
    },
  );

  it('the response states owned_at as null', () => {
    const body = {
      vendor_id: '11111111-1111-4111-8111-111111111111',
      owned_at: null,
      product_ids: ['p'],
      integration_ids: [],
      evidenced_pair_ids: [],
      contests_rerouted: 0,
      discarded_proposal_ids: ['pp1'],
    };
    expect(AdminReturnRecordsResponseSchema.parse(body)).toEqual(body);
    expect(
      AdminReturnRecordsResponseSchema.safeParse({ ...body, owned_at: '2026-10-01' }).success,
    ).toBe(false);
  });
});
