import { describe, expect, it, vi } from 'vitest';

import {
  AlgoliaIntegrationRecordSchema,
  AlgoliaProductRecordSchema,
  AlgoliaVendorRecordSchema,
  algoliaSortKey,
  CONNECTED_PRODUCT_NAMES_MAX_BYTES,
  connectedProductNamesField,
  flattenTradeAliases,
  productSortFields,
} from './algolia-records';

const PRODUCT = {
  objectID: '11111111-1111-4111-8111-111111111111',
  name: 'Procore',
  slug: 'procore',
  description: 'Construction management platform.',
  vendor_name: 'Procore Technologies',
  vendor_slug: 'procore-technologies',
  categories: ['Project Management', 'Document Control'],
  audiences: ['Construction Management'],
  phases: ['Construction', 'Closeout & Operations'],
  trades: ['Paving & Asphalt'],
  trade_aliases: ['Blacktop', 'Asphalt Paving'],
  name_sort: 'procore',
  integration_count: 342,
  review_count: 0,
  rating_overall_avg: null,
  created_at_ts: 1767225600,
  updated_at_ts: 1769904000,
  logo_url: 'https://cdn.brandfetch.io/procore.png',
  product_role: 'connector',
  connector_kind: 'integration_platform',
  connected_product_names: ['AutoCAD'],
};

const VENDOR = {
  objectID: '22222222-2222-4222-8222-222222222222',
  company_name: 'Procore Technologies',
  company_name_sort: 'procore technologies',
  slug: 'procore-technologies',
  description: null,
  headquarters: 'Carpinteria, CA',
  founded_year: 2003,
  product_count: 8,
  integration_count: 412,
  logo_url: null,
};

const INTEGRATION = {
  objectID: '33333333-3333-4333-8333-333333333333',
  source_product_name: 'Procore',
  source_product_slug: 'procore',
  target_product_name: 'Autodesk Construction Cloud',
  target_product_slug: 'autodesk-construction-cloud',
  mechanism_kind: 'native',
  mechanism_name: 'Procore App',
  direction: 'bidirectional',
  description: null,
  mechanism_rank: 6,
};

describe('AlgoliaProductRecordSchema', () => {
  it('accepts a valid denormalized product record (§7.1)', () => {
    expect(AlgoliaProductRecordSchema.parse(PRODUCT)).toEqual(PRODUCT);
  });

  it('allows a null primary vendor and null rating/logo', () => {
    const record = {
      ...PRODUCT,
      vendor_name: null,
      vendor_slug: null,
      rating_overall_avg: null,
      logo_url: null,
    };
    expect(() => AlgoliaProductRecordSchema.parse(record)).not.toThrow();
  });

  it('rejects a non-uuid objectID and a malformed logo_url', () => {
    expect(() => AlgoliaProductRecordSchema.parse({ ...PRODUCT, objectID: 'procore' })).toThrow();
    expect(() => AlgoliaProductRecordSchema.parse({ ...PRODUCT, logo_url: 'not-a-url' })).toThrow();
  });

  it('rejects a negative count', () => {
    expect(() => AlgoliaProductRecordSchema.parse({ ...PRODUCT, integration_count: -1 })).toThrow();
  });

  it('defaults trades / trade_aliases to [] (records indexed before AECI-545)', () => {
    const { trades: _t, trade_aliases: _a, ...stale } = PRODUCT;
    const record = AlgoliaProductRecordSchema.parse(stale);
    expect(record.trades).toEqual([]);
    expect(record.trade_aliases).toEqual([]);
  });

  // AECI-825 — the field the `name_asc` replica ranks on. REQUIRED on purpose:
  // the datatool's raw-SQL builder has no compile-time link to this type, and a
  // default would let it omit the key, sort every product to the top of A–Z, and
  // fail nothing. This parse is the guard, so it has to be able to fail.
  it('REJECTS a record missing name_sort (a forgotten builder field must fail loud)', () => {
    const { name_sort: _n, ...missing } = PRODUCT;
    expect(() => AlgoliaProductRecordSchema.parse(missing)).toThrow();
    expect(() => AlgoliaProductRecordSchema.parse({ ...PRODUCT, name_sort: '' })).toThrow();
  });

  // Same reason as name_sort: the Newest / Recently updated replicas rank on
  // these, so a builder that forgets one must fail, not sort silently wrong.
  it('REJECTS a record missing created_at_ts or updated_at_ts', () => {
    const { created_at_ts: _c, ...noCreated } = PRODUCT;
    const { updated_at_ts: _u, ...noUpdated } = PRODUCT;
    expect(() => AlgoliaProductRecordSchema.parse(noCreated)).toThrow();
    expect(() => AlgoliaProductRecordSchema.parse(noUpdated)).toThrow();
  });

  // AECI-1086 — required for the same reason: a default would let the raw-SQL
  // datatool builder forget it and still parse.
  it('REJECTS a record missing product_role, or carrying an unknown role', () => {
    const { product_role: _r, ...missing } = PRODUCT;
    expect(() => AlgoliaProductRecordSchema.parse(missing)).toThrow();
    expect(() => AlgoliaProductRecordSchema.parse({ ...PRODUCT, product_role: 'ipaas' })).toThrow();
  });

  // AECI-1662 — required and nullable, with no default, so a builder that forgets
  // it fails the parse instead of resetting every kind to NULL on a full reindex.
  it('REJECTS a record missing connector_kind, or carrying an unknown kind', () => {
    const { connector_kind: _k, ...missing } = PRODUCT;
    expect(() => AlgoliaProductRecordSchema.parse(missing)).toThrow();
    expect(() =>
      AlgoliaProductRecordSchema.parse({ ...PRODUCT, connector_kind: 'ipaas' }),
    ).toThrow();
    expect(
      AlgoliaProductRecordSchema.parse({ ...PRODUCT, connector_kind: null }).connector_kind,
    ).toBe(null);
    expect(
      AlgoliaProductRecordSchema.parse({ ...PRODUCT, connector_kind: 'sync_service' })
        .connector_kind,
    ).toBe('sync_service');
  });
});

describe('productSortFields', () => {
  const base = {
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-02-01T00:00:00.000Z',
    reviewCount: 0,
    ratingOverallAvg: null,
  };

  it('turns the ISO timestamps into unix seconds', () => {
    expect(productSortFields(base)).toEqual({
      created_at_ts: 1767225600,
      updated_at_ts: 1769904000,
    });
  });

  it('carries rating_sort only at or above the five-review gate, as /products ranks', () => {
    expect(productSortFields({ ...base, reviewCount: 4, ratingOverallAvg: 5 })).not.toHaveProperty(
      'rating_sort',
    );
    expect(productSortFields({ ...base, reviewCount: 5, ratingOverallAvg: 4.8 }).rating_sort).toBe(
      4.8,
    );
    expect(
      productSortFields({ ...base, reviewCount: 9, ratingOverallAvg: null }),
    ).not.toHaveProperty('rating_sort');
  });

  it('throws on an unparseable timestamp rather than emitting NaN', () => {
    expect(() => productSortFields({ ...base, createdAt: 'not a date' })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// AECI-545 — trade_aliases flattening (shared by BOTH record builders)
// ---------------------------------------------------------------------------

// AECI-2090 — the names of the products a product connects. Required, so a builder
// that forgets it fails the parse instead of making every Sync Service unfindable.
describe('connected_product_names', () => {
  it('REJECTS a record missing connected_product_names', () => {
    const { connected_product_names: _c, ...missing } = PRODUCT;
    expect(() => AlgoliaProductRecordSchema.parse(missing)).toThrow();
    expect(() =>
      AlgoliaProductRecordSchema.parse({ ...PRODUCT, connected_product_names: [''] }),
    ).toThrow();
  });

  it('drops blanks and duplicates, then sorts A to Z ignoring case', () => {
    expect(
      connectedProductNamesField([
        'Procore',
        'acumatica',
        '',
        '  ',
        null,
        undefined,
        'Procore',
        'AutoCAD',
      ]),
    ).toEqual(['acumatica', 'AutoCAD', 'Procore']);
  });

  it('gives the same output whatever the input order (group_concat order is unspecified)', () => {
    expect(connectedProductNamesField(['B', 'a', 'C'])).toEqual(
      connectedProductNamesField(['C', 'B', 'a']),
    );
  });

  it('orders case-only ties independently of input order', () => {
    expect(connectedProductNamesField(['mid bridge', 'Mid bridge'])).toEqual(
      connectedProductNamesField(['Mid bridge', 'mid bridge']),
    );
  });

  it('cuts at the byte budget, keeps the A to Z prefix, and warns', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const names = Array.from(
      { length: 400 },
      (_, i) => `Partner ${String(i).padStart(3, '0')} Ltd`,
    );
    const out = connectedProductNamesField(names, 'p1');
    expect(out.length).toBeLessThan(names.length);
    expect(out).toEqual(names.slice(0, out.length));
    expect(new TextEncoder().encode(JSON.stringify(out)).length).toBeLessThanOrEqual(
      CONNECTED_PRODUCT_NAMES_MAX_BYTES,
    );
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('does not warn under the budget', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    connectedProductNamesField(['Procore', 'Acumatica']);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('flattenTradeAliases', () => {
  it('flattens every linked trade’s aliases in order', () => {
    expect(
      flattenTradeAliases(
        ['Paving & Asphalt', 'Earthwork & Sitework'],
        [
          ['Blacktop', 'Asphalt Paving'],
          ['Dirt Work', 'Earthmoving'],
        ],
      ),
    ).toEqual(['Blacktop', 'Asphalt Paving', 'Dirt Work', 'Earthmoving']);
  });

  it('drops aliases that repeat a canonical trade name (already in `trades`)', () => {
    expect(flattenTradeAliases(['Roofing'], [['Roofing', 'Roofer']])).toEqual(['Roofer']);
  });

  it('dedupes an alias shared by two trades', () => {
    expect(
      flattenTradeAliases(
        ['Glazing & Curtain Wall', 'Framing'],
        [['Curtain Wall'], ['Curtain Wall', 'Carpentry']],
      ),
    ).toEqual(['Curtain Wall', 'Carpentry']);
  });

  it('skips null / undefined / non-array groups (aliases is a nullable JSON column)', () => {
    expect(flattenTradeAliases(['Roofing', 'Concrete'], [null, undefined])).toEqual([]);
    expect(
      flattenTradeAliases(['Roofing'], ['not-an-array' as unknown as string[], ['Roofer']]),
    ).toEqual(['Roofer']);
  });

  it('drops empty strings and non-string entries', () => {
    expect(flattenTradeAliases([], [['', 'Roofer', 7 as unknown as string]])).toEqual(['Roofer']);
  });

  it('returns [] for an untagged product (the sparse-by-design common case)', () => {
    expect(flattenTradeAliases([], [])).toEqual([]);
  });
});

describe('AlgoliaVendorRecordSchema', () => {
  it('accepts a valid denormalized vendor record (§7.1)', () => {
    expect(AlgoliaVendorRecordSchema.parse(VENDOR)).toEqual(VENDOR);
  });

  it('allows null headquarters / founded_year / logo', () => {
    const record = { ...VENDOR, headquarters: null, founded_year: null, logo_url: null };
    expect(() => AlgoliaVendorRecordSchema.parse(record)).not.toThrow();
  });

  it('rejects a missing company_name', () => {
    const { company_name: _omit, ...rest } = VENDOR;
    expect(() => AlgoliaVendorRecordSchema.parse(rest)).toThrow();
  });

  // AECI-825 — same strictness rule as the product record's `name_sort`.
  it('rejects a missing company_name_sort', () => {
    const { company_name_sort: _omit, ...rest } = VENDOR;
    expect(() => AlgoliaVendorRecordSchema.parse(rest)).toThrow();
  });

  // AECI-1266: the plan mirror is not part of the record. A record written before
  // then still parses, and the stale key is stripped.
  it('strips a stale verified flag from a record indexed before AECI-1266', () => {
    const parsed = AlgoliaVendorRecordSchema.parse({ ...VENDOR, verified: true });
    expect(parsed).not.toHaveProperty('verified');
  });
});

describe('listing_tier on the product and vendor records (AECI-636)', () => {
  it.each([
    ['product', AlgoliaProductRecordSchema, PRODUCT],
    ['vendor', AlgoliaVendorRecordSchema, VENDOR],
  ] as const)('accepts 1 and 2 on the %s record', (_label, schema, record) => {
    expect(schema.parse({ ...record, listing_tier: 1 }).listing_tier).toBe(1);
    expect(schema.parse({ ...record, listing_tier: 2 }).listing_tier).toBe(2);
  });

  it.each([
    ['product', AlgoliaProductRecordSchema, PRODUCT],
    ['vendor', AlgoliaVendorRecordSchema, VENDOR],
  ] as const)('keeps the key ABSENT on a %s record with no tier', (_label, schema, record) => {
    // No default: absence is the "no tier" state Algolia sorts last, so parsing
    // must not invent a value.
    expect('listing_tier' in schema.parse(record)).toBe(false);
  });

  it.each([
    ['product', AlgoliaProductRecordSchema, PRODUCT],
    ['vendor', AlgoliaVendorRecordSchema, VENDOR],
  ] as const)('rejects a sentinel on the %s record (0, 3, null)', (_label, schema, record) => {
    for (const bad of [0, 3, null, '2']) {
      expect(() => schema.parse({ ...record, listing_tier: bad })).toThrow();
    }
  });
});

describe('AlgoliaIntegrationRecordSchema', () => {
  it('accepts a valid denormalized integration record (§7.1)', () => {
    expect(AlgoliaIntegrationRecordSchema.parse(INTEGRATION)).toEqual(INTEGRATION);
  });

  it('allows null mechanism_kind / direction (with mechanism_rank 0)', () => {
    const record = { ...INTEGRATION, mechanism_kind: null, direction: null, mechanism_rank: 0 };
    expect(() => AlgoliaIntegrationRecordSchema.parse(record)).not.toThrow();
  });

  it('rejects an out-of-enum mechanism_kind / direction', () => {
    expect(() =>
      AlgoliaIntegrationRecordSchema.parse({ ...INTEGRATION, mechanism_kind: 'sftp' }),
    ).toThrow();
    expect(() =>
      AlgoliaIntegrationRecordSchema.parse({ ...INTEGRATION, direction: 'sideways' }),
    ).toThrow();
  });
});

// AECI-825 — the case-folded sort keys the A–Z replicas rank on. Asserted as a
// pure function here; the two record builders' lockstep is asserted in
// `apps/api/src/lib/algolia-transforms.spec.ts` and
// `apps/datatool/src/algolia-reindex.spec.ts`.
describe('algoliaSortKey', () => {
  it('folds case so a byte sort cannot rank capitals ahead of lowercase', () => {
    const names = ['ADP Workforce Now', 'AEC Stack', 'Access Coins Evo', 'eSUB', 'Zoho'];
    const byRawBytes = [...names].sort();
    const byKey = [...names].sort((a, b) => (algoliaSortKey(a) < algoliaSortKey(b) ? -1 : 1));

    // The defect, reproduced: raw bytes put ADP first and exile eSUB past Zoho.
    expect(byRawBytes).toEqual([
      'ADP Workforce Now',
      'AEC Stack',
      'Access Coins Evo',
      'Zoho',
      'eSUB',
    ]);
    expect(byKey).toEqual(['Access Coins Evo', 'ADP Workforce Now', 'AEC Stack', 'eSUB', 'Zoho']);
  });

  it('leaves an already-lowercase name untouched', () => {
    expect(algoliaSortKey('procore')).toBe('procore');
  });
});
