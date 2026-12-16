import { describe, expect, it } from 'vitest';

import { INDEX_ENTITIES, indexSettingsFor } from './algolia';
import {
  AlgoliaIntegrationRecordSchema,
  AlgoliaProductRecordSchema,
  AlgoliaVendorRecordSchema,
} from './algolia-records';
import { IntegrationSortSchema } from './api/integrations';
import { ProductSortSchema } from './api/products';
import { VendorSortSchema } from './api/vendors';
import {
  CAPABILITIES,
  ENTITLEMENT_STATUSES,
  LICENSE_SOURCES,
  PRODUCT_FIELD_CAPABILITIES,
  TIERS,
  TIER_CAPABILITIES,
  VENDOR_FIELD_CAPABILITIES,
  capabilitiesFor,
  hasCapability,
  licensePlanSnapshot,
  LICENSE_END_REASONS,
  MANAGED_ANNUAL_PRICE_CENTS,
  MANAGED_LIST_PRICE_CENTS,
  isEntitlementTier,
  nextRenewalDay,
  tierFor,
  type Capability,
  type EntitlementTier,
} from './entitlements';
import {
  PRODUCT_LISTING_TIER_INPUTS,
  VENDOR_LISTING_TIER_INPUTS,
  productListingTier,
  vendorListingTier,
} from './listing-tier';

/**
 * The capability registry + **the ranking firewall** (AECI-610 /
 * `docs/STAGE_2_PAID_TIERS_SPEC.md` §3.2).
 *
 * The first three describe blocks are **invariant tests** (§10): they encode a
 * decision, not behaviour. Do not delete or weaken one without reopening the
 * spec. Their job is to make *no pay-for-placement* — an `AGENTS.md` /
 * `SEARCH_RANKING.md` §1 promise that has until now been prose — a property
 * that is **proved**. Both vocabularies are pure data in this package, so the
 * claim is checkable rather than merely documented:
 *
 *   The entitlement vocabulary and the Algolia ranking vocabulary are
 *   disjoint sets, and the disjointness is asserted, not documented.
 *
 * The other half of the firewall is `algolia.spec.ts`, which freezes each
 * entity's `customRanking` to its exact value, so an attempt to add a ranking
 * signal fails there first. That freeze was out of bounds for the AECI-515 epic.
 * AECI-636 reopened it as a decision (PR-B, 2026-09-22): products and vendors
 * now rank on `listing_tier`, so block 3b below checks `customRanking` by
 * substring and block 4 proves `listing_tier` reads content only.
 */

// ---------------------------------------------------------------------------
// 1. Frozen vocabulary — a speed bump. Weak alone; the base of the escalation.
// ---------------------------------------------------------------------------

describe('the entitlement vocabulary is frozen (§3.1) [invariant]', () => {
  it('declares exactly the twelve capability ids, in spec order', () => {
    expect(CAPABILITIES).toEqual([
      'profile.edit',
      'profile.rich_fields',
      'product.edit',
      'product.listing.edit',
      'product.categories.edit',
      'product.taxonomy.edit',
      'product.usefulness.edit',
      'attestation.author',
      'analytics.view',
      'integration.version_diff',
      'review.reply',
      'product.versions.edit',
    ]);
  });

  it('holds attestation.author on every claimed tier and keeps product versions on Managed (AECI-2038)', () => {
    // Ruled 2026-11-24 (ruling 5 on epic AECI-2035): confirming which data an
    // integration moves is accuracy, not promotion. The same one-line move as
    // review.reply. Product versions split off onto their own id and stay Managed.
    expect(TIER_CAPABILITIES.unclaimed).toContain('attestation.author');
    expect(TIER_CAPABILITIES.verified).toContain('attestation.author');
    expect(TIER_CAPABILITIES.unclaimed).not.toContain('product.versions.edit');
    expect(TIER_CAPABILITIES.verified).toContain('product.versions.edit');
  });

  it('holds review.reply on every claimed tier (AECI-1590, STAGE_2_VENDOR_PORTAL_SPEC.md §11c.9)', () => {
    // Opening replies to Free was the §11c.9 one-line move into
    // TIER_CAPABILITIES.unclaimed, ruled 2026-11-03 on AECI-308. Gating a
    // reply behind payment is the "pay to defend" pattern. The ranking
    // firewall (block 6) is what keeps a reply out of position.
    expect(TIER_CAPABILITIES.unclaimed).toContain('review.reply');
    expect(TIER_CAPABILITIES.verified).toContain('review.reply');
  });

  it('is a binary ladder at launch (§8.4)', () => {
    expect(TIERS).toEqual(['unclaimed', 'verified']);
  });

  it('declares the four-value status vocabulary (§2.2 — the DB CHECK)', () => {
    expect(ENTITLEMENT_STATUSES).toEqual(['pending', 'active', 'expired', 'revoked']);
  });

  it('grants everything to verified and only the Free edits to unclaimed (§13.3)', () => {
    expect(TIER_CAPABILITIES.unclaimed).toEqual([
      'profile.edit',
      'product.listing.edit',
      'product.categories.edit',
      'attestation.author',
      'review.reply',
    ]);
    expect(TIER_CAPABILITIES.verified).toEqual([...CAPABILITIES]);
  });

  it('has a TIER_CAPABILITIES row for every tier — the "two objects" guarantee', () => {
    // Adding a rung to TIERS without a row here is already a typecheck failure
    // (TIER_CAPABILITIES is a total Record over EntitlementTier). This asserts
    // the runtime half, so the pair can never drift.
    for (const tier of TIERS) {
      expect(TIER_CAPABILITIES[tier], `no capability row for tier "${tier}"`).toBeDefined();
    }
    expect(Object.keys(TIER_CAPABILITIES).sort()).toEqual([...TIERS].sort());
  });
});

// ---------------------------------------------------------------------------
// 2. Ranking-vocabulary regex — same shape as the `disciplin` guard in
//    `algolia.spec.ts`. Catches a capability that *sounds* like placement even
//    if no such Algolia attribute exists today.
// ---------------------------------------------------------------------------

/** Words that name a search-placement concept in any of its usual spellings. */
const RANKING_VOCABULARY_PATTERN =
  /rank|placement|position|boost|sponsor|feature|priorit|weight|sort|relevance|pin|top/i;

describe('no capability names a ranking concept (§3.2) [invariant]', () => {
  it('rejects placement vocabulary in every capability id', () => {
    for (const capability of CAPABILITIES) {
      expect(capability, `capability "${capability}" names a ranking concept`).not.toMatch(
        RANKING_VOCABULARY_PATTERN,
      );
    }
  });

  it('rejects placement vocabulary in every tier id', () => {
    for (const tier of TIERS) {
      expect(tier, `tier "${tier}" names a ranking concept`).not.toMatch(
        RANKING_VOCABULARY_PATTERN,
      );
    }
  });

  it('the pattern itself catches the ids it exists to reject', () => {
    // Guards against a typo in the regex silently disarming the rule above.
    for (const attempt of ['search.boost', 'ranking.priority', 'listing.pinned', 'sponsored.slot'])
      expect(attempt).toMatch(RANKING_VOCABULARY_PATTERN);
  });
});

// ---------------------------------------------------------------------------
// 3. The disjointness proof — the headline.
// ---------------------------------------------------------------------------

/** `unordered(x)` | `searchable(x)` | `desc(x)` | `asc(x)` → `x`; else unchanged. */
function stripAlgoliaWrapper(attribute: string): string {
  return attribute.replace(/^(?:unordered|searchable|desc|asc)\((.+)\)$/, '$1');
}

/**
 * Every attribute name Algolia ranks, facets, or searches on, across all three
 * indexes — read through `indexSettingsFor()` because `INDEX_SETTINGS` itself is
 * module-private. This is the set an entitlement concept may never enter.
 */
const rankingVocabulary = new Set(
  INDEX_ENTITIES.flatMap((entity) => {
    const settings = indexSettingsFor(entity);
    return [
      ...settings.searchableAttributes,
      ...settings.attributesForFaceting,
      ...settings.customRanking,
    ];
  }).map(stripAlgoliaWrapper),
);

describe('the entitlement and ranking vocabularies are disjoint (§3.2) [invariant]', () => {
  it('builds a real ranking vocabulary — the proof is not vacuous', () => {
    // Without this, a broken strip helper (or an empty settings table) would
    // make every assertion below pass trivially.
    expect(rankingVocabulary.size).toBeGreaterThan(10);
    expect(rankingVocabulary.has('description')).toBe(true); // unordered() stripped
    expect(rankingVocabulary.has('categories')).toBe(true); // searchable() stripped
    expect(rankingVocabulary.has('integration_count')).toBe(true); // desc() stripped
    expect(rankingVocabulary.has('mechanism_rank')).toBe(true);
    expect(rankingVocabulary.has('listing_tier')).toBe(true); // AECI-636 PR-B
    // No wrapper survived the strip.
    for (const attribute of rankingVocabulary) expect(attribute).not.toMatch(/[()]/);
  });

  it('(a) no capability id is an Algolia ranking attribute', () => {
    for (const capability of CAPABILITIES) {
      expect(
        rankingVocabulary.has(capability),
        `capability "${capability}" is also an Algolia ranking attribute`,
      ).toBe(false);
    }
  });

  it('(b) no entitlement concept appears in INDEX_SETTINGS at all', () => {
    // The Algolia vendor RECORD no longer carries `verified` (AECI-1266). Records
    // pushed before then may still hold it until their next push. INDEX_SETTINGS may
    // never name it: not searchable, not a facet, not a custom-ranking signal.
    for (const banned of ['verified', 'tier', 'entitlement', 'status', 'paid', 'plan']) {
      expect(
        rankingVocabulary.has(banned),
        `"${banned}" is an entitlement concept and must not appear in INDEX_SETTINGS`,
      ).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 3b. customRanking names no plan, entitlement or verified attribute (AECI-636).
// ---------------------------------------------------------------------------

/**
 * Block 3 checks the whole ranking vocabulary by EXACT name, so it catches
 * `verified` but not `is_verified`, `plan_rank` or `entitlement_tier`. That was
 * enough while `customRanking` held only counts. AECI-636 PR-B made the first
 * product and vendor `customRanking` signal a COMPUTED tier, so the order-deciding
 * list gets its own, stricter check: a substring match over every entity's
 * `customRanking`, against the plan-shaped words, every capability id, every
 * entitlement tier and every entitlement status.
 *
 * `listing_tier` is the one name allowed to contain "tier". It is admitted by
 * name, not by pattern, because block 4 below proves its inputs are content-only.
 * A second tier-shaped ranking attribute must earn its own entry here, with its
 * own content-only proof.
 */
const CONTENT_PROVEN_RANKING_ATTRIBUTES: ReadonlySet<string> = new Set(['listing_tier']);

const customRankingAttributes = INDEX_ENTITIES.flatMap((entity) =>
  indexSettingsFor(entity).customRanking.map((criterion) => ({
    entity,
    attribute: stripAlgoliaWrapper(criterion),
  })),
);

describe('customRanking names no plan, entitlement or verified attribute (AECI-636) [invariant]', () => {
  it('checks a real customRanking list — the proof is not vacuous', () => {
    const names = customRankingAttributes.map((entry) => entry.attribute);
    expect(names).toContain('listing_tier');
    expect(names).toContain('mechanism_rank');
    for (const name of names) expect(name).not.toMatch(/[()]/);
  });

  it('no customRanking attribute contains a plan-shaped word', () => {
    const planShaped = [
      'verified',
      'tier',
      'entitlement',
      'status',
      'paid',
      'plan',
      'priority',
      'seat',
    ];
    for (const { entity, attribute } of customRankingAttributes) {
      if (CONTENT_PROVEN_RANKING_ATTRIBUTES.has(attribute)) continue;
      for (const banned of planShaped) {
        expect(
          attribute.toLowerCase(),
          `${entity} customRanking "${attribute}" names "${banned}"`,
        ).not.toContain(banned);
      }
    }
  });

  it('no customRanking attribute is or contains a capability, tier or status id', () => {
    const entitlementIds: readonly string[] = [...CAPABILITIES, ...TIERS, ...ENTITLEMENT_STATUSES];
    for (const { entity, attribute } of customRankingAttributes) {
      for (const id of entitlementIds) {
        // Capability ids are dotted (`analytics.view`); compare both spellings.
        const spellings = [id, id.replace(/\./g, '_')];
        for (const spelling of spellings) {
          expect(
            attribute.toLowerCase().includes(spelling.toLowerCase()),
            `${entity} customRanking "${attribute}" contains entitlement id "${id}"`,
          ).toBe(false);
        }
      }
    }
  });

  it('admits listing_tier only because block 4 proves its inputs', () => {
    // If listing_tier ever leaves customRanking, this allowlist entry is dead and
    // should go with it, so a later attribute cannot inherit the exemption.
    for (const admitted of CONTENT_PROVEN_RANKING_ATTRIBUTES) {
      expect(customRankingAttributes.map((entry) => entry.attribute)).toContain(admitted);
    }
    expect(PRODUCT_LISTING_TIER_INPUTS.length).toBeGreaterThan(0);
    expect(VENDOR_LISTING_TIER_INPUTS.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 4. listing_tier reads content only (AECI-636) — the firewall's third half.
// ---------------------------------------------------------------------------

/**
 * Blocks 1–3 prove no entitlement concept is NAMED in `INDEX_SETTINGS`. That stops
 * being enough once a ranking attribute is COMPUTED: `listing_tier` could carry a
 * plan through its inputs while its name stays clean. AECI-636 trap 1 is exactly
 * that ("`listing_tier` keyed on plan status instead of content"). So this block
 * proves the computation's inputs, not just its name.
 *
 * Two checks, because either alone has a hole:
 *   - the DECLARED input lists carry no plan, entitlement or verified concept; and
 *   - the functions READ nothing outside those lists (a recording Proxy), so a
 *     field slipped into the body without being declared fails too.
 */

/** Substrings no listing_tier input may contain. The §3.2 six, plus two neighbours. */
const PLAN_SHAPED = [
  'verified',
  'tier',
  'entitlement',
  'status',
  'paid',
  'plan',
  'priority',
  'seat',
];

describe('LICENSE_END_REASONS (AECI-1352)', () => {
  // AECI-1589 added `banned`: the last-seat ban ends every license at once.
  it('is the four end reasons, in order', () => {
    expect(LICENSE_END_REASONS).toEqual(['lapsed', 'released', 'revoked', 'banned']);
  });

  it('a plan whose latest license ended banned reads as revoked (AECI-1589)', () => {
    expect(
      licensePlanSnapshot(
        [{ endedAt: '2026-11-03T00:00:00.000Z', endReason: 'banned', endsAt: null }],
        '2026-11-04T00:00:00.000Z',
      ),
    ).toEqual({ tier: 'verified', status: 'revoked' });
  });

  it('names why a license ended, never a plan', () => {
    for (const reason of LICENSE_END_REASONS) {
      for (const word of PLAN_SHAPED) expect(reason, `${reason} ⊃ ${word}`).not.toContain(word);
    }
  });
});

describe('LICENSE_SOURCES (AECI-1350)', () => {
  it('is the three sources, in order', () => {
    expect(LICENSE_SOURCES).toEqual(['stripe', 'invoice', 'complimentary']);
  });

  it('names where a license came from, never a plan', () => {
    // A source is provenance. If one ever read like a plan, a caller could rank or
    // gate on it, which is the pay-for-placement door the ranking firewall closes.
    for (const source of LICENSE_SOURCES) {
      for (const word of PLAN_SHAPED) expect(source, `${source} ⊃ ${word}`).not.toContain(word);
    }
  });
});

/** Run `fn` on a Proxy of `input` and return every property name it read. */
function propertiesRead<T extends object>(fn: (input: T) => unknown, input: T): Set<string> {
  const reads = new Set<string>();
  const proxy = new Proxy(input, {
    get(target, property, receiver) {
      if (typeof property === 'string') reads.add(property);
      return Reflect.get(target, property, receiver);
    },
  });
  fn(proxy);
  return reads;
}

const fullProduct = {
  name: 'Procore',
  description: 'Construction management.',
  categories: ['Project Management'],
  website: 'https://procore.example',
  logo_url: 'https://cdn.example/procore.png',
};
const fullVendor = {
  company_name: 'Procore Technologies',
  description: 'Construction software.',
  headquarters: 'Carpinteria, CA',
  website: 'https://procore.example',
  logo_url: 'https://cdn.example/procore.png',
};
/** Every plan-shaped property a careless caller might hand over. */
const planFields = {
  verified: true,
  tier: 'verified',
  entitlement: 'verified',
  entitlementTier: 'verified',
  status: 'active',
  plan: 'manage',
  paid: true,
  priority_tier: 'high',
  logo_source: 'vendor',
};

describe('listing_tier reads content only (AECI-636) [invariant]', () => {
  it('declares no plan, entitlement or verified concept among its inputs', () => {
    for (const field of [...PRODUCT_LISTING_TIER_INPUTS, ...VENDOR_LISTING_TIER_INPUTS]) {
      for (const banned of PLAN_SHAPED) {
        expect(
          field.toLowerCase(),
          `listing_tier input "${field}" names "${banned}"`,
        ).not.toContain(banned);
      }
      expect(CAPABILITIES as readonly string[], `"${field}" is a capability id`).not.toContain(
        field,
      );
      expect(TIERS as readonly string[], `"${field}" is an entitlement tier`).not.toContain(field);
      expect(ENTITLEMENT_STATUSES as readonly string[]).not.toContain(field);
    }
  });

  it('reads exactly its declared product inputs, across every tier outcome', () => {
    const shapes = [
      fullProduct,
      { ...fullProduct, description: null },
      { ...fullProduct, website: null, logo_url: '  ' },
      { ...fullProduct, categories: [], website: null, logo_url: null },
    ];
    for (const shape of shapes) {
      const reads = propertiesRead(productListingTier, { ...shape, ...planFields });
      expect([...reads].sort()).toEqual([...PRODUCT_LISTING_TIER_INPUTS].sort());
    }
  });

  it('reads exactly its declared vendor inputs, across every tier outcome', () => {
    const shapes = [
      fullVendor,
      { ...fullVendor, description: null },
      { ...fullVendor, headquarters: null },
      { ...fullVendor, headquarters: null, website: null, logo_url: null },
    ];
    for (const shape of shapes) {
      const reads = propertiesRead(vendorListingTier, { ...shape, ...planFields });
      expect([...reads].sort()).toEqual([...VENDOR_LISTING_TIER_INPUTS].sort());
    }
  });

  it('gives the same tier whatever plan-shaped fields ride along', () => {
    const flipped = { verified: false, tier: 'unclaimed', status: 'revoked', paid: false };
    expect(productListingTier({ ...fullProduct, ...planFields })).toBe(
      productListingTier({ ...fullProduct, ...flipped }),
    );
    expect(vendorListingTier({ ...fullVendor, ...planFields })).toBe(
      vendorListingTier({ ...fullVendor, ...flipped }),
    );
  });

  it('takes one argument, so a plan cannot arrive as a second parameter', () => {
    expect(productListingTier.length).toBe(1);
    expect(vendorListingTier.length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 5. No listing_tier input may need a plan to edit (AECI-1214, §13.4).
// ---------------------------------------------------------------------------

/**
 * Block 4 proves `listing_tier` reads content only. That leaves one leak: if the
 * content fields it reads are editable only on a paid plan, payment still raises
 * a rank, one step removed. This block closes it. Every `listing_tier` input maps
 * to the vendor-editable wire field that writes it, and that field's capability
 * must be one the Free tier (`unclaimed`) holds.
 *
 * The capability comes from `PRODUCT_FIELD_CAPABILITIES` / `VENDOR_FIELD_CAPABILITIES`,
 * which the API builds its column maps and facet gate from. So this checks the
 * gate the route enforces, not a copy of it.
 *
 * The two maps below are typed as total records over the input lists, so a new
 * `listing_tier` input fails the typecheck until someone says how it is written.
 * `null` means "not vendor-editable at all", which is also plan-free.
 */
const PRODUCT_INPUT_FIELD: Record<
  (typeof PRODUCT_LISTING_TIER_INPUTS)[number],
  keyof typeof PRODUCT_FIELD_CAPABILITIES | null
> = {
  name: null, // a rename stays a correction request
  description: 'description',
  categories: 'category_slugs',
  website: 'website',
  logo_url: 'logo_url',
};
const VENDOR_INPUT_FIELD: Record<
  (typeof VENDOR_LISTING_TIER_INPUTS)[number],
  keyof typeof VENDOR_FIELD_CAPABILITIES | null
> = {
  company_name: null, // a rename stays a correction request
  description: 'description',
  headquarters: 'headquarters',
  website: 'website',
  logo_url: 'logo_url',
};

describe('no listing_tier input needs a plan to edit (§13.4) [invariant]', () => {
  it.each([
    ['product', PRODUCT_LISTING_TIER_INPUTS, PRODUCT_INPUT_FIELD, PRODUCT_FIELD_CAPABILITIES],
    ['vendor', VENDOR_LISTING_TIER_INPUTS, VENDOR_INPUT_FIELD, VENDOR_FIELD_CAPABILITIES],
  ] as const)(
    'every %s listing_tier input is plan-free',
    (_entity, inputs, inputField, fieldCapabilities) => {
      // Runtime half of the total-record guarantee: no input slipped past the map.
      expect(Object.keys(inputField).sort()).toEqual([...inputs].sort());
      const table: Readonly<Record<string, string>> = fieldCapabilities;
      for (const input of inputs) {
        const field = (inputField as Readonly<Record<string, string | null>>)[input] ?? null;
        if (field === null) {
          // Listed as not vendor-editable. Prove it: no edit route can write it.
          expect(table, `"${input}" is said to be read-only but is editable`).not.toHaveProperty(
            input,
          );
          continue;
        }
        const capability = table[field];
        expect(capability, `"${input}" → "${field}" has no capability`).toBeDefined();
        expect(
          TIER_CAPABILITIES.unclaimed as readonly string[],
          `"${input}" → "${field}" needs "${capability}", which the Free tier lacks`,
        ).toContain(capability);
      }
    },
  );

  // AECI-1662 — `connector_kind` is a facet in INDEX_SETTINGS. It is admin-set
  // (ruling 3 on AECI-2035): no vendor edit route writes it, so no plan can reach
  // it. It is also outside `customRanking` (`algolia.spec.ts`), so it orders nothing.
  it('connector_kind, a search facet, is not vendor-editable on any plan', () => {
    expect(rankingVocabulary.has('connector_kind')).toBe(true);
    expect(PRODUCT_FIELD_CAPABILITIES).not.toHaveProperty('connector_kind');
    for (const field of Object.keys(PRODUCT_FIELD_CAPABILITIES)) {
      expect(field).not.toMatch(/connector_kind|kind/);
    }
  });

  it('names the capabilities the spec table names', () => {
    // §13.4's table, verbatim. A change here is a spec change.
    expect(PRODUCT_FIELD_CAPABILITIES.description).toBe('product.listing.edit');
    expect(PRODUCT_FIELD_CAPABILITIES.website).toBe('product.listing.edit');
    expect(PRODUCT_FIELD_CAPABILITIES.logo_url).toBe('product.listing.edit');
    expect(PRODUCT_FIELD_CAPABILITIES.category_slugs).toBe('product.categories.edit');
    for (const field of ['description', 'headquarters', 'website', 'logo_url'] as const) {
      expect(VENDOR_FIELD_CAPABILITIES[field]).toBe('profile.edit');
    }
  });

  it('keeps the Managed-only product fields off the Free tier (decision 4)', () => {
    // The other side of the split. If one of these became Free, that is a pricing
    // decision, and this is where it gets noticed.
    const managedOnly = [
      'tool_integrations_url',
      'api_docs_url',
      'usefulness',
      'audience_slugs',
      'phase_slugs',
      'trade_slugs',
    ] as const;
    for (const field of managedOnly) {
      expect(
        hasCapability('unclaimed', PRODUCT_FIELD_CAPABILITIES[field]),
        `"${field}" is Managed-only`,
      ).toBe(false);
      expect(hasCapability('verified', PRODUCT_FIELD_CAPABILITIES[field])).toBe(true);
    }
  });

  it('every field capability is in the frozen registry', () => {
    // A typo'd id would fail closed and lock the field for every tier.
    for (const capability of [
      ...Object.values(PRODUCT_FIELD_CAPABILITIES),
      ...Object.values(VENDOR_FIELD_CAPABILITIES),
    ]) {
      expect(CAPABILITIES as readonly string[]).toContain(capability);
    }
  });
});

// ---------------------------------------------------------------------------
// 6. A vendor's reply to a review never reaches ranking (AECI-1181).
// ---------------------------------------------------------------------------

/**
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §11c.10. A reply is vendor-authored text under
 * a review, and any claimed vendor may write one (`review.reply`). The firewall
 * is what keeps a reply out of ranking: if any ranking input read it, a vendor
 * could buy position through the side door. So no
 * Algolia searchable, facet or `customRanking` attribute, no Algolia record
 * field, no public sort key and no `listing_tier` input may name the reply
 * table, its public field or a reply column.
 *
 * This block checks those as data. The source half, which scans the files
 * that compute ranking inputs for a JOIN or import of the reply table, is
 * `apps/api/src/lib/review-reply-ranking-firewall.spec.ts`.
 */

/** Reply-shaped substrings. Lowercased, so `vendorResponses` is caught too. */
const REPLY_SHAPED = [
  'review_response',
  'reviewresponse',
  'vendor_response',
  'vendorresponse',
  'repl',
];

/** Every reply-ish name a careless caller might sort or rank on. */
const REPLY_FIELD_CANDIDATES = [
  'review_responses',
  'reviewResponses',
  'vendor_responses',
  'vendorResponses',
  'review_response',
  'responses',
  'response',
  'replies',
  'reply',
  'reply_count',
  'has_reply',
];

function namesAReply(name: string): boolean {
  const lower = name.toLowerCase();
  return REPLY_SHAPED.some((shape) => lower.includes(shape)) || /^responses?$/.test(lower);
}

const RECORD_SCHEMAS = {
  product: AlgoliaProductRecordSchema,
  vendor: AlgoliaVendorRecordSchema,
  integration: AlgoliaIntegrationRecordSchema,
} as const;

describe('a review reply never reaches a ranking input (§11c.10) [invariant]', () => {
  it('the reply matcher catches every candidate, so the checks below are not vacuous', () => {
    for (const candidate of REPLY_FIELD_CANDIDATES) {
      expect(namesAReply(candidate), candidate).toBe(true);
    }
    // ...and spares the review signals that legitimately rank.
    for (const legit of ['review_count', 'rating_overall_avg', 'reviews', 'listing_tier']) {
      expect(namesAReply(legit), legit).toBe(false);
    }
  });

  it('no Algolia searchable, facet or customRanking attribute names a reply', () => {
    for (const attribute of rankingVocabulary) {
      expect(namesAReply(attribute), `INDEX_SETTINGS attribute "${attribute}"`).toBe(false);
    }
  });

  it('no Algolia record field names a reply', () => {
    // A record field is one settings edit away from ranking, so the record
    // shape is held to the same rule as the settings.
    for (const [entity, schema] of Object.entries(RECORD_SCHEMAS)) {
      const fields = Object.keys(schema.shape);
      expect(fields.length, `${entity} record has no fields`).toBeGreaterThan(5);
      for (const field of fields) {
        expect(namesAReply(field), `${entity} record field "${field}"`).toBe(false);
      }
    }
  });

  it('no public sort key is a reply', () => {
    for (const candidate of REPLY_FIELD_CANDIDATES) {
      expect(ProductSortSchema.safeParse(candidate).success, `?sort=${candidate}`).toBe(false);
      expect(VendorSortSchema.safeParse(candidate).success, `?sort=${candidate}`).toBe(false);
      expect(IntegrationSortSchema.safeParse(candidate).success, `?sort=${candidate}`).toBe(false);
    }
  });

  it('no listing_tier input names a reply, and none is read when one rides along', () => {
    for (const field of [...PRODUCT_LISTING_TIER_INPUTS, ...VENDOR_LISTING_TIER_INPUTS]) {
      expect(namesAReply(field), `listing_tier input "${field}"`).toBe(false);
    }
    const replyFields = {
      vendor_responses: [{ vendor_slug: 'acme', vendor_name: 'Acme', body: 'Thanks.' }],
      review_responses: 3,
      reply_count: 3,
    };
    const productReads = propertiesRead(productListingTier, { ...fullProduct, ...replyFields });
    const vendorReads = propertiesRead(vendorListingTier, { ...fullVendor, ...replyFields });
    for (const read of [...productReads, ...vendorReads]) {
      expect(namesAReply(read), `listing_tier read "${read}"`).toBe(false);
    }
    expect(productListingTier({ ...fullProduct, ...replyFields })).toBe(
      productListingTier(fullProduct),
    );
    expect(vendorListingTier({ ...fullVendor, ...replyFields })).toBe(
      vendorListingTier(fullVendor),
    );
  });

  it('the review.reply capability names no ranking concept', () => {
    // Block 2 covers every capability. This pins the one §11c.9 added, by name.
    expect('review.reply').not.toMatch(RANKING_VOCABULARY_PATTERN);
    expect(rankingVocabulary.has('review.reply')).toBe(false);
    expect(rankingVocabulary.has('review_reply')).toBe(false);
  });
});

/**
 * AECI-1613: a reviewer's update to a published review is held to the same rule,
 * with one exception that lives in the API Worker: the latest approved update that
 * carries ratings is that review's rating in the stored averages
 * (`apps/api/src/lib/recompute-counts.ts`). So no Algolia attribute, record field,
 * public sort key or `listing_tier` input may name an update; the averages they
 * already read are the only way an update moves anything.
 */
const UPDATE_SHAPED = ['review_update', 'reviewupdate', 'update_count'];
function namesAnUpdate(name: string): boolean {
  const lower = name.toLowerCase();
  return UPDATE_SHAPED.some((shape) => lower.includes(shape)) || /^updates$/.test(lower);
}

describe('a reviewer update reaches ranking only through the stored averages (AECI-1613) [invariant]', () => {
  it('the matcher is not vacuous, and spares the fields that legitimately rank', () => {
    for (const candidate of ['review_updates', 'reviewUpdates', 'updates', 'update_count']) {
      expect(namesAnUpdate(candidate), candidate).toBe(true);
    }
    for (const legit of ['updated_at', 'review_count', 'rating_overall_avg', 'listing_tier']) {
      expect(namesAnUpdate(legit), legit).toBe(false);
    }
  });

  it('no Algolia attribute or record field names an update', () => {
    for (const attribute of rankingVocabulary) {
      expect(namesAnUpdate(attribute), `INDEX_SETTINGS attribute "${attribute}"`).toBe(false);
    }
    for (const [entity, schema] of Object.entries(RECORD_SCHEMAS)) {
      for (const field of Object.keys(schema.shape)) {
        expect(namesAnUpdate(field), `${entity} record field "${field}"`).toBe(false);
      }
    }
  });

  it('no public sort key is an update', () => {
    for (const candidate of ['updates', 'review_updates', 'update_count', 'latest_rating']) {
      expect(ProductSortSchema.safeParse(candidate).success, `?sort=${candidate}`).toBe(false);
      expect(VendorSortSchema.safeParse(candidate).success, `?sort=${candidate}`).toBe(false);
      expect(IntegrationSortSchema.safeParse(candidate).success, `?sort=${candidate}`).toBe(false);
    }
  });

  it('no listing_tier input names an update, and none is read when one rides along', () => {
    for (const field of [...PRODUCT_LISTING_TIER_INPUTS, ...VENDOR_LISTING_TIER_INPUTS]) {
      expect(namesAnUpdate(field), `listing_tier input "${field}"`).toBe(false);
    }
    const updateFields = {
      updates: [{ body: 'Fixed.', rating_overall: 5, rating_onboarding: 5 }],
      review_updates: 2,
      update_count: 2,
    };
    expect(productListingTier({ ...fullProduct, ...updateFields })).toBe(
      productListingTier(fullProduct),
    );
    expect(vendorListingTier({ ...fullVendor, ...updateFields })).toBe(
      vendorListingTier(fullVendor),
    );
    for (const read of [
      ...propertiesRead(productListingTier, { ...fullProduct, ...updateFields }),
      ...propertiesRead(vendorListingTier, { ...fullVendor, ...updateFields }),
    ]) {
      expect(namesAnUpdate(read), `listing_tier read "${read}"`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Block 7: company facts are display only (AECI-1310, §3.2).
// ---------------------------------------------------------------------------

const COMPANY_FACT_NAME =
  /company_size|funding|ownership_type|public_private|parent_company|_source_url|_checked_at/;

describe('a company fact never reaches a ranking input (§3.2) [invariant]', () => {
  it('no Algolia searchable, facet or customRanking attribute names one', () => {
    for (const attribute of rankingVocabulary) {
      expect(attribute, `INDEX_SETTINGS attribute "${attribute}"`).not.toMatch(COMPANY_FACT_NAME);
    }
  });

  it('no Algolia record field names one', () => {
    for (const [entity, schema] of Object.entries(RECORD_SCHEMAS)) {
      for (const field of Object.keys(schema.shape)) {
        expect(field, `${entity} record field "${field}"`).not.toMatch(COMPANY_FACT_NAME);
      }
    }
  });

  it('no public sort key or listing_tier input names one', () => {
    for (const candidate of ['company_size', 'funding_stage', 'ownership_type']) {
      expect(VendorSortSchema.safeParse(candidate).success, `?sort=${candidate}`).toBe(false);
      expect(ProductSortSchema.safeParse(candidate).success, `?sort=${candidate}`).toBe(false);
    }
    for (const field of [...PRODUCT_LISTING_TIER_INPUTS, ...VENDOR_LISTING_TIER_INPUTS]) {
      expect(field, `listing_tier input "${field}"`).not.toMatch(COMPANY_FACT_NAME);
    }
  });
});

// ---------------------------------------------------------------------------
// Block 8: confirmation state is display only (AECI-2038, §3.2).
// ---------------------------------------------------------------------------

/**
 * Since AECI-2038 every claimed vendor confirms, denies and adds data flows on any
 * plan. A confirmation is still something a vendor chooses to write, so a ranking
 * input that read one would let a vendor confirm its way up. "Confirmed by both
 * companies" stays a row label only (§3.2 block 8, ruling R1). So no Algolia
 * attribute, record field, public sort key or `listing_tier` input may name an
 * attestation, an agreement state or a denial, and `listing_tier` reads none that
 * rides along. The on-page half is the ordering firewall's pair page cases.
 */
const CONFIRMATION_NAME = /attest|agreement|confirm|denial|denied|dispute|vendor_a|vendor_b/;

describe('confirmation state never reaches a ranking input (AECI-2038) [invariant]', () => {
  it('the matcher is not vacuous, and spares the fields that legitimately rank', () => {
    for (const candidate of [
      'attestations',
      'agreement',
      'agreement_state',
      'confirmed_by_both',
      'denied_count',
      'vendor_a_attested',
    ]) {
      expect(candidate).toMatch(CONFIRMATION_NAME);
    }
    for (const legit of ['review_count', 'listing_tier', 'name_sort', 'integration_count']) {
      expect(legit).not.toMatch(CONFIRMATION_NAME);
    }
  });

  it('no Algolia searchable, facet or customRanking attribute names one', () => {
    for (const attribute of rankingVocabulary) {
      expect(attribute, `INDEX_SETTINGS attribute "${attribute}"`).not.toMatch(CONFIRMATION_NAME);
    }
  });

  it('no Algolia record field names one', () => {
    for (const [entity, schema] of Object.entries(RECORD_SCHEMAS)) {
      for (const field of Object.keys(schema.shape)) {
        expect(field, `${entity} record field "${field}"`).not.toMatch(CONFIRMATION_NAME);
      }
    }
  });

  it('no public sort key names one', () => {
    for (const candidate of ['agreement', 'confirmed', 'attestations', 'agreement_state']) {
      expect(ProductSortSchema.safeParse(candidate).success, `?sort=${candidate}`).toBe(false);
      expect(VendorSortSchema.safeParse(candidate).success, `?sort=${candidate}`).toBe(false);
      expect(IntegrationSortSchema.safeParse(candidate).success, `?sort=${candidate}`).toBe(false);
    }
  });

  it('no listing_tier input names one, and none is read when one rides along', () => {
    for (const field of [...PRODUCT_LISTING_TIER_INPUTS, ...VENDOR_LISTING_TIER_INPUTS]) {
      expect(field, `listing_tier input "${field}"`).not.toMatch(CONFIRMATION_NAME);
    }
    const confirmationFields = {
      attestations: [{ source: 'vendor_a', asserts: true }],
      agreement: 'agreed',
      confirmed_count: 9,
      denied_count: 0,
    };
    expect(productListingTier({ ...fullProduct, ...confirmationFields })).toBe(
      productListingTier(fullProduct),
    );
    expect(vendorListingTier({ ...fullVendor, ...confirmationFields })).toBe(
      vendorListingTier(fullVendor),
    );
    for (const read of [
      ...propertiesRead(productListingTier, { ...fullProduct, ...confirmationFields }),
      ...propertiesRead(vendorListingTier, { ...fullVendor, ...confirmationFields }),
    ]) {
      expect(read, `listing_tier read "${read}"`).not.toMatch(CONFIRMATION_NAME);
    }
  });
});

// ---------------------------------------------------------------------------
// Fail-closed resolution (§3.1). Ordinary behaviour coverage.
// ---------------------------------------------------------------------------

describe('tierFor — fail-closed', () => {
  it('resolves an active row to its tier', () => {
    expect(tierFor({ tier: 'verified', status: 'active' })).toBe('verified');
    expect(tierFor({ tier: 'unclaimed', status: 'active' })).toBe('unclaimed');
  });

  it('resolves a missing row to unclaimed', () => {
    expect(tierFor(null)).toBe('unclaimed');
    expect(tierFor(undefined)).toBe('unclaimed');
  });

  it('resolves every non-active status to unclaimed', () => {
    // Derived from the vocabulary, so a status added later is covered here the
    // moment it is declared. Only `active` grants (§2.2).
    for (const status of ENTITLEMENT_STATUSES.filter((s) => s !== 'active')) {
      expect(tierFor({ tier: 'verified', status }), `status "${status}" granted a tier`).toBe(
        'unclaimed',
      );
    }
    expect(tierFor({ tier: 'verified', status: 'nonsense' })).toBe('unclaimed');
  });

  it('resolves an unknown tier to unclaimed, not to verified', () => {
    // A tier can arrive from an unconstrained stored value (the retired entitlement
    // `tier` had no DB CHECK, §2.2), so this is a real runtime input.
    expect(tierFor({ tier: 'enterprise', status: 'active' })).toBe('unclaimed');
    expect(tierFor({ tier: '', status: 'active' })).toBe('unclaimed');
    expect(tierFor({ tier: 'VERIFIED', status: 'active' })).toBe('unclaimed');
  });
});

describe('isEntitlementTier', () => {
  it('accepts the known rungs and rejects everything else', () => {
    expect(isEntitlementTier('verified')).toBe(true);
    expect(isEntitlementTier('unclaimed')).toBe(true);
    expect(isEntitlementTier('enterprise')).toBe(false);
  });
});

describe('capabilitiesFor / hasCapability', () => {
  it('gives verified every capability', () => {
    expect(capabilitiesFor('verified')).toEqual([...CAPABILITIES]);
    for (const capability of CAPABILITIES) expect(hasCapability('verified', capability)).toBe(true);
  });

  it('gives unclaimed the Free edits and nothing else', () => {
    const free = [
      'profile.edit',
      'product.listing.edit',
      'product.categories.edit',
      'attestation.author',
      'review.reply',
    ];
    expect(capabilitiesFor('unclaimed')).toEqual(free);
    for (const capability of CAPABILITIES) {
      expect(hasCapability('unclaimed', capability)).toBe(free.includes(capability));
    }
  });

  it('gives an unrecognized tier zero capabilities rather than undefined', () => {
    const unknown = 'enterprise' as EntitlementTier;
    expect(capabilitiesFor(unknown)).toEqual([]);
    expect(hasCapability(unknown, 'profile.edit')).toBe(false);
  });

  it('rejects a capability this build does not declare', () => {
    expect(hasCapability('verified', 'search.boost' as Capability)).toBe(false);
  });
});

// AECI-1352: the same audit columns, read off license rows.
describe('licensePlanSnapshot', () => {
  const NOW = '2026-10-14T12:00:00.000Z';
  const FUTURE = '2027-10-14T00:00:00.000Z';
  const PAST = '2026-10-01T00:00:00.000Z';
  const live = (endsAt: string | null) => ({ endsAt, endedAt: null, endReason: null });
  const ended = (endedAt: string, endReason: string | null = 'lapsed') => ({
    endsAt: PAST,
    endedAt,
    endReason,
  });

  it('records none on both axes for no license, never null', () => {
    expect(licensePlanSnapshot([], NOW)).toEqual({ tier: 'none', status: 'none' });
    expect(licensePlanSnapshot(null, NOW)).toEqual({ tier: 'none', status: 'none' });
    expect(licensePlanSnapshot(undefined, NOW)).toEqual({ tier: 'none', status: 'none' });
  });

  it('any live license records verified / active, whatever else ended', () => {
    expect(licensePlanSnapshot([live(FUTURE)], NOW)).toEqual({
      tier: 'verified',
      status: 'active',
    });
    expect(licensePlanSnapshot([ended(PAST, 'revoked'), live(FUTURE)], NOW)).toEqual({
      tier: 'verified',
      status: 'active',
    });
  });

  it('a monthly license (ends_at null) never lapses on the clock', () => {
    expect(licensePlanSnapshot([live(null)], NOW).status).toBe('active');
  });

  it('live licenses all past their term record expired (the 2026-10-05 clock rule)', () => {
    expect(licensePlanSnapshot([live(PAST)], NOW)).toEqual({
      tier: 'verified',
      status: 'expired',
    });
    expect(licensePlanSnapshot([live(NOW)], NOW).status).toBe('expired');
    // One live license still in term keeps the plan active.
    expect(licensePlanSnapshot([live(PAST), live(FUTURE)], NOW).status).toBe('active');
  });

  it('compares a date-only ends_at by instant, as UTC midnight', () => {
    expect(licensePlanSnapshot([live('2026-10-15')], NOW).status).toBe('active');
    expect(licensePlanSnapshot([live('2026-10-14')], NOW).status).toBe('expired');
  });

  it('an unparseable ends_at keeps the license live', () => {
    expect(licensePlanSnapshot([live('soon')], NOW).status).toBe('active');
  });

  it('accepts a Date for now', () => {
    expect(licensePlanSnapshot([live(PAST)], new Date(NOW)).status).toBe('expired');
  });

  it('all ended: the latest ended license decides expired or revoked', () => {
    expect(licensePlanSnapshot([ended(PAST)], NOW)).toEqual({
      tier: 'verified',
      status: 'expired',
    });
    expect(licensePlanSnapshot([ended(PAST, 'revoked')], NOW)).toEqual({
      tier: 'verified',
      status: 'revoked',
    });
    // An older revoke under a newer lapse reads expired, and the reverse reads revoked.
    expect(
      licensePlanSnapshot([ended('2026-01-01T00:00:00.000Z', 'revoked'), ended(PAST)], NOW).status,
    ).toBe('expired');
    expect(
      licensePlanSnapshot([ended('2026-01-01T00:00:00.000Z'), ended(PAST, 'revoked')], NOW).status,
    ).toBe('revoked');
  });

  it('a lapsed, released or missing end reason reads expired', () => {
    for (const reason of ['lapsed', 'released', null]) {
      expect(licensePlanSnapshot([ended(PAST, reason)], NOW).status).toBe('expired');
    }
  });

  it('every status it produces is in the §2.2 vocabulary, and pending is never one', () => {
    const produced = [
      licensePlanSnapshot([live(FUTURE)], NOW),
      licensePlanSnapshot([live(PAST)], NOW),
      licensePlanSnapshot([ended(PAST)], NOW),
      licensePlanSnapshot([ended(PAST, 'revoked')], NOW),
    ].map((s) => s.status);
    for (const status of produced) {
      expect(ENTITLEMENT_STATUSES as readonly string[]).toContain(status);
      expect(status).not.toBe('pending');
    }
  });

  it('reads end_reason, never cancel_reason', () => {
    // cancel_reason says why a LIVE license will not renew (a ban). It must not make
    // an ended license read as revoked.
    const row = { endsAt: PAST, endedAt: PAST, endReason: 'lapsed', cancelReason: 'revoked' };
    expect(licensePlanSnapshot([row], NOW).status).toBe('expired');
  });
});

// Moved from the deleted `api/admin-entitlements.spec.ts` (AECI-1358).
describe('Managed list prices', () => {
  it('keeps the monthly list price at $25', () => {
    expect(MANAGED_LIST_PRICE_CENTS).toBe(2500);
  });

  // VENDOR_PROGRAM_PAGE_SPEC.md §1.1 decision 3: $250 a year per product.
  it('keeps the public annual price at $250', () => {
    expect(MANAGED_ANNUAL_PRICE_CENTS).toBe(25000);
  });
});

describe('nextRenewalDay', () => {
  it('adds one year or one month, in UTC', () => {
    const now = new Date('2026-11-04T23:30:00.000Z');
    expect(nextRenewalDay(now, 'year')).toBe('2027-11-04');
    expect(nextRenewalDay(now, 'month')).toBe('2026-12-04');
  });

  it('clamps to the end of a shorter month', () => {
    expect(nextRenewalDay(new Date('2027-01-31T12:00:00.000Z'), 'month')).toBe('2027-02-28');
    expect(nextRenewalDay(new Date('2028-02-29T12:00:00.000Z'), 'year')).toBe('2029-02-28');
  });

  it('rolls December into the next year', () => {
    expect(nextRenewalDay(new Date('2026-12-15T12:00:00.000Z'), 'month')).toBe('2027-01-15');
  });
});
