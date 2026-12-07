import type { ContextDirection, ProductIntegrationItem, ProductLink } from '@aeci/shared';
import { CASE_TIE_EXPECTED_IDS, CASE_TIE_ROWS } from '@aeci/shared/text-sort-fixture';
import { describe, expect, it } from 'vitest';

import {
  applyDeferCut,
  countLaneUnderReview,
  routeIntegrationLane,
  splitIntegrationLanes,
  visibleAgreement,
} from './connector-lane-grouping';
import { throughPlatformLanes, throughPlatformRows } from './through-lane-grouping';
import { filterIntegrationRows, NO_INTEGRATION_FILTER } from './integration-filter';

/**
 * Unit tests for the Addendum C lane split (§13.2 routing, §13.3 presentation).
 * Pure functions, so these run under the plain Vitest runner (no TestBed) — the
 * rendering is covered by `product-detail.component.spec.ts`.
 */

const link = (slug: string, name = slug): ProductLink => ({
  id: `id-${slug}`,
  slug,
  name,
  logo_url: null,
});

let seq = 0;
const edge = (
  partial: Partial<ProductIntegrationItem> & {
    source: ProductLink;
    target: ProductLink;
  },
): ProductIntegrationItem => ({
  id: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
  name: `${partial.source.name} ↔ ${partial.target.name}`,
  mechanism_kind: null,
  mechanism_name: null,
  direction: null,
  context_direction: null,
  via: null,
  powered_by_product: null,
  data_object_slugs: [],
  data_objects: [],
  partner_categories: [],
  agreement: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  ...partial,
});

const procore = link('procore', 'Procore');
const sage = link('sage-intacct', 'Sage Intacct');
const acumatica = link('acumatica', 'Acumatica');
const vista = link('viewpoint-vista', 'Viewpoint Vista');
const agave = link('agave-erp-sync', 'Agave ERP Sync');
const aquifer = link('aquifer', 'Aquifer');
const kroo = link('kroo-connector', 'Kroo Connector');

describe('routeIntegrationLane — §13.2', () => {
  it('(a) keeps a Convention-A self-reference in the DIRECT lane', () => {
    // "Procore ships a connector on Aquifer": ONE edge, source Procore, target
    // Aquifer, powered_by Aquifer. Routed on the FK alone it would render a group
    // whose only partner is Aquifer — "Via Aquifer → Aquifer".
    const route = routeIntegrationLane(
      edge({
        source: procore,
        target: aquifer,
        mechanism_kind: 'iPaaS',
        powered_by_product: aquifer,
      }),
    );
    expect(route.lane).toBe('direct');
  });

  it('(a) applies to the SOURCE endpoint too, not just the target', () => {
    const route = routeIntegrationLane(
      edge({
        source: kroo,
        target: procore,
        mechanism_kind: 'iPaaS',
        powered_by_product: kroo,
      }),
    );
    expect(route.lane).toBe('direct');
  });

  it('(b) routes an evidenced pair by `via`', () => {
    const route = routeIntegrationLane(edge({ source: procore, target: sage, via: agave }));
    expect(route).toEqual({ lane: 'via', connector: agave });
  });

  it('(b) routes an un-migrated powered edge by `powered_by_product`', () => {
    // The un-migrated shape — the row is still in `integrations`. On any tier
    // where `0026`/`0027` have not landed, `connector_evidenced_pairs` is empty
    // while the powered edges sit in `integrations`, so without this clause
    // every connector edge there renders as direct. (All four deployed tiers are
    // CI-migrated now — staging since AECI-256, preview since AECI-828.)
    const route = routeIntegrationLane(
      edge({
        source: procore,
        target: sage,
        mechanism_kind: 'marketplace-app',
        powered_by_product: agave,
      }),
    );
    expect(route).toEqual({ lane: 'via', connector: agave });
  });

  it('(c) routes an `iPaaS` edge with no connector to the UNNAMED group', () => {
    // The connector is unpromoted, so it has no `products` row to name. 53 production
    // rows on 2026-08-31 (Zapier / Workato, parked by AECI-700); 7 on 2026-09-24,
    // after AECI-1064 reversed the park (Make, n8n, Boomi and others).
    const route = routeIntegrationLane(
      edge({ source: procore, target: sage, mechanism_kind: 'iPaaS' }),
    );
    expect(route).toEqual({ lane: 'via', connector: null });
  });

  it('(c) keeps an unset-mechanism edge with no connector DIRECT', () => {
    // Unset is not a kind (AECI-698) — filing it under "Via" would invent an
    // attribution the data does not make. 19% of the review catalogue.
    expect(routeIntegrationLane(edge({ source: procore, target: sage })).lane).toBe('direct');
  });

  it('keeps ordinary accountable-party kinds direct', () => {
    for (const kind of ['native', 'marketplace-app', 'api', 'webhook', 'integrator'] as const) {
      expect(
        routeIntegrationLane(edge({ source: procore, target: sage, mechanism_kind: kind })).lane,
      ).toBe('direct');
    }
  });
});

describe('splitIntegrationLanes — §13.3', () => {
  it('returns an empty view for a product with no edges', () => {
    expect(splitIntegrationLanes([], [])).toEqual({ direct: [], via: [], rowCount: 0 });
  });

  it('puts the partner in `other` from whichever bucket the edge arrived in', () => {
    const view = splitIntegrationLanes(
      [edge({ source: procore, target: sage, mechanism_kind: 'native' })],
      [edge({ source: acumatica, target: procore, mechanism_kind: 'native' })],
    );
    expect(view.direct.map((r) => r.other.slug)).toEqual(['acumatica', 'sage-intacct']);
  });

  it('keeps ONE ROW PER EDGE in the direct lane — no collapse', () => {
    // Two mechanisms between the same pair are two accountable answers, and the
    // direct lane's identity is the edge (§13.3).
    const view = splitIntegrationLanes(
      [
        edge({ source: procore, target: sage, mechanism_kind: 'native' }),
        edge({ source: procore, target: sage, mechanism_kind: 'api' }),
      ],
      [],
    );
    expect(view.direct).toHaveLength(2);
    expect(view.rowCount).toBe(2);
  });

  it('collapses a Via group to one row per (connector, partner)', () => {
    const view = splitIntegrationLanes(
      [
        edge({ source: procore, target: sage, via: agave, context_direction: 'outbound' }),
        edge({ source: procore, target: sage, via: agave, context_direction: 'inbound' }),
      ],
      [],
    );
    expect(view.via).toHaveLength(1);
    expect(view.via[0]?.rows).toHaveLength(1);
    expect(view.via[0]?.rows[0]?.edgeCount).toBe(2);
    // Opposing one-ways describe a round trip — the same merge the connector
    // page's grouping applies, from the one shared definition.
    expect(view.via[0]?.rows[0]?.direction).toBe<ContextDirection>('both');
    expect(view.rowCount).toBe(1);
  });

  it("unions the collapsed edges' data objects, counting a shared one once (AECI-711)", () => {
    const view = splitIntegrationLanes(
      [
        edge({
          source: procore,
          target: sage,
          via: agave,
          data_object_slugs: ['invoices', 'vendors'],
        }),
        edge({ source: procore, target: sage, via: agave, data_object_slugs: ['vendors', 'jobs'] }),
      ],
      [],
    );
    expect([...(view.via[0]?.rows[0]?.dataObjectSlugs ?? [])]).toEqual([
      'invoices',
      'vendors',
      'jobs',
    ]);
  });

  it('does NOT collapse two partners under one connector', () => {
    const view = splitIntegrationLanes(
      [
        edge({ source: procore, target: sage, via: agave }),
        edge({ source: procore, target: acumatica, via: agave }),
      ],
      [],
    );
    expect(view.via[0]?.rows.map((r) => r.other.slug)).toEqual(['acumatica', 'sage-intacct']);
    expect(view.rowCount).toBe(2);
  });

  it('keeps an evidenced row with no mechanism kind — the normal Via case', () => {
    // `connector_evidenced_pairs` has no `mechanism_kind` column, so an empty
    // badge set is construction, not a data smell. Never drop the row for it.
    const view = splitIntegrationLanes([edge({ source: procore, target: sage, via: agave })], []);
    expect(view.via[0]?.rows[0]?.mechanismKinds).toEqual([]);
    expect(view.rowCount).toBe(1);
  });

  it('merges distinct mechanism kinds into enum order on a collapsed row', () => {
    const view = splitIntegrationLanes(
      [
        edge({ source: procore, target: sage, mechanism_kind: 'api', powered_by_product: agave }),
        edge({ source: procore, target: sage, mechanism_kind: 'iPaaS', powered_by_product: agave }),
      ],
      [],
    );
    expect(view.via[0]?.rows[0]?.mechanismKinds).toEqual(['iPaaS', 'api']);
  });

  it('orders groups by row count desc, then connector name', () => {
    const view = splitIntegrationLanes(
      [
        edge({ source: procore, target: sage, via: kroo }),
        edge({ source: procore, target: acumatica, via: kroo }),
        edge({ source: procore, target: vista, via: agave }),
      ],
      [],
    );
    expect(view.via.map((g) => g.key)).toEqual(['kroo-connector', 'agave-erp-sync']);
  });

  it('sorts the unnamed group LAST, whatever its size', () => {
    const view = splitIntegrationLanes(
      [
        edge({ source: procore, target: sage, mechanism_kind: 'iPaaS' }),
        edge({ source: procore, target: acumatica, mechanism_kind: 'iPaaS' }),
        edge({ source: procore, target: vista, via: agave }),
      ],
      [],
    );
    expect(view.via.map((g) => g.connector?.slug ?? null)).toEqual(['agave-erp-sync', null]);
    expect(view.via[1]?.rows).toHaveLength(2);
  });

  it('never invents a connector name for the unnamed group', () => {
    const view = splitIntegrationLanes(
      [edge({ source: procore, target: sage, mechanism_kind: 'iPaaS' })],
      [],
    );
    expect(view.via[0]?.connector).toBeNull();
    expect(view.via[0]?.key).toBe('');
  });

  it('sums the sub-counts to the heading count across both lanes', () => {
    const view = splitIntegrationLanes(
      [
        edge({ source: procore, target: sage, mechanism_kind: 'native' }),
        edge({ source: procore, target: acumatica, via: agave }),
        edge({ source: procore, target: vista, mechanism_kind: 'iPaaS' }),
      ],
      [],
    );
    const sum = view.direct.length + view.via.reduce((n, g) => n + g.rows.length, 0);
    expect(view.rowCount).toBe(sum);
    expect(view.rowCount).toBe(3);
  });

  it('keeps every row key unique across both lanes', () => {
    const view = splitIntegrationLanes(
      [
        edge({ source: procore, target: sage, mechanism_kind: 'native' }),
        edge({ source: procore, target: sage, via: agave }),
        edge({ source: procore, target: sage, mechanism_kind: 'iPaaS' }),
      ],
      [],
    );
    const keys = [view.direct, ...view.via.map((g) => g.rows)].flat().map((r) => r.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('files a Convention-A edge into the direct lane, so no self-partner group appears', () => {
    const view = splitIntegrationLanes(
      [],
      [
        edge({
          source: procore,
          target: aquifer,
          mechanism_kind: 'iPaaS',
          powered_by_product: aquifer,
        }),
      ],
    );
    expect(view.via).toEqual([]);
    expect(view.direct.map((r) => r.other.slug)).toEqual(['procore']);
  });
});

describe('applyDeferCut — the FLATTENED §13.3 cut', () => {
  const view = (directCount: number, groupCounts: readonly number[]) =>
    splitIntegrationLanes(
      [
        ...Array.from({ length: directCount }, (_, i) =>
          edge({ source: procore, target: link(`direct-${i}`), mechanism_kind: 'native' }),
        ),
        ...groupCounts.flatMap((count, g) =>
          Array.from({ length: count }, (_, i) =>
            edge({
              source: procore,
              target: link(`p-${g}-${i}`),
              via: link(`c-${g}`, `Connector ${g}`),
            }),
          ),
        ),
      ],
      [],
    );

  it('spends the budget on the direct lane first, then the groups in order', () => {
    // The arithmetic that looks right and is off by a lane: with a 20-row cut a
    // 15-row direct lane leaves FIVE for the first group, not twenty.
    const cut = applyDeferCut(view(15, [8]), 20);
    expect(cut.direct.above).toHaveLength(15);
    expect(cut.direct.deferred).toHaveLength(0);
    expect(cut.via[0]?.above).toHaveLength(5);
    expect(cut.via[0]?.deferred).toHaveLength(3);
  });

  it('defers a lane wholly past the boundary in one piece', () => {
    const cut = applyDeferCut(view(25, [4]), 20);
    expect(cut.direct.above).toHaveLength(20);
    expect(cut.direct.deferred).toHaveLength(5);
    expect(cut.via[0]?.above).toHaveLength(0);
    expect(cut.via[0]?.deferred).toHaveLength(4);
  });

  it('renders everything above the fold when the section is smaller than the cut', () => {
    const cut = applyDeferCut(view(2, [3]), 20);
    expect(cut.direct.deferred).toHaveLength(0);
    expect(cut.via[0]?.deferred).toHaveLength(0);
  });

  it('partitions every row exactly once', () => {
    const v = view(9, [7, 6]);
    const cut = applyDeferCut(v, 20);
    const total =
      cut.direct.above.length +
      cut.direct.deferred.length +
      cut.via.reduce((n, l) => n + l.above.length + l.deferred.length, 0);
    expect(total).toBe(v.rowCount);
  });
});

// AECI-1666 ruling 2: a row carries no caption line any more, so the lane split no longer
// merges captions or corrections. The pair page's panel holds them.
describe('splitIntegrationLanes: no caption plumbing (AECI-1666)', () => {
  it('leaves caption and corrections off a row', () => {
    const caption = { form: 'updated' as const, vendor_names: ['Procore'], date: '2026-01-01' };
    const direct = edge({ source: procore, target: sage, caption });
    const row = splitIntegrationLanes([direct], []).direct[0]!;
    expect('caption' in row).toBe(false);
    expect('corrections' in row).toBe(false);
  });
});

// AECI-1666: the provenance panel's count must equal the row markers the section renders.
describe('countLaneUnderReview (AECI-1666)', () => {
  it('counts each row marker across both lanes', () => {
    const view = splitIntegrationLanes(
      [
        edge({ source: procore, target: sage, under_review: ['description', 'mechanism_url'] }),
        edge({ source: procore, target: acumatica, via: agave, under_review: ['description'] }),
      ],
      [edge({ source: vista, target: procore })],
    );
    expect(countLaneUnderReview(view)).toBe(3);
  });

  it('counts a collapsed Via row by its representative edge only', () => {
    const view = splitIntegrationLanes(
      [
        edge({ source: procore, target: sage, via: agave, name: 'A', under_review: ['x'] }),
        edge({ source: procore, target: sage, via: agave, name: 'B', under_review: ['y', 'z'] }),
      ],
      [],
    );
    expect(view.rowCount).toBe(1);
    expect(countLaneUnderReview(view)).toBe(1);
  });
});

describe('splitIntegrationLanes — card facts (AECI-1782)', () => {
  const invoice = { slug: 'invoice', name: 'Invoices' };
  const rfi = { slug: 'rfi', name: 'RFIs' };

  it('a one-edge row carries the server agreement and data-object names as sent', () => {
    const row = splitIntegrationLanes(
      [
        edge({
          source: procore,
          target: sage,
          agreement: 'single_source',
          data_objects: [rfi, invoice],
          data_object_slugs: ['rfi', 'invoice'],
        }),
      ],
      [],
    ).direct[0]!;
    expect(row.agreement).toBe('single_source');
    expect(row.dataObjects).toEqual([rfi, invoice]);
  });

  it('a collapsed Via row: the weakest flow decides, any conflict wins, names union once', () => {
    const viaRow = (agreements: ProductIntegrationItem['agreement'][]) =>
      splitIntegrationLanes(
        agreements.map((agreement, i) =>
          edge({
            source: procore,
            target: sage,
            via: agave,
            name: `edge ${i}`,
            agreement,
            data_objects: i === 0 ? [invoice] : [invoice, rfi],
            data_object_slugs: i === 0 ? ['invoice'] : ['invoice', 'rfi'],
          }),
        ),
        [],
      ).via[0]!.rows[0]!;
    expect(viaRow(['confirmed', 'single_source']).agreement).toBe('single_source');
    expect(viaRow(['confirmed', 'conflict', 'unverified']).agreement).toBe('conflict');
    expect(viaRow(['confirmed', null]).agreement).toBe('confirmed');
    expect(viaRow([null, null]).agreement).toBeNull();
    expect(viaRow(['confirmed', 'confirmed']).dataObjects).toEqual([invoice, rfi]);
  });

  it('a collapsed Via row never overstates: two one-company edges stay one company, mixed reads the weaker', () => {
    const viaRow = (agreements: ProductIntegrationItem['agreement'][]) =>
      splitIntegrationLanes(
        agreements.map((agreement, i) =>
          edge({ source: procore, target: sage, via: agave, name: `edge ${i}`, agreement }),
        ),
        [],
      ).via[0]!.rows[0]!;
    expect(viaRow(['single_source', 'single_source']).agreement).toBe('single_source');
    expect(viaRow(['confirmed', 'unverified']).agreement).toBe('unverified');
    expect(viaRow(['unverified', 'confirmed']).agreement).toBe('unverified');
    expect(viaRow(['single_source', 'confirmed', 'confirmed']).agreement).toBe('single_source');
    expect(viaRow(['confirmed', 'confirmed']).agreement).toBe('confirmed');
  });
});

describe('visibleAgreement (AECI-2021, ruled 2026-11-23)', () => {
  it('drops "Listed by AEC Integrations" and keeps every other state', () => {
    expect(visibleAgreement('unverified')).toBeNull();
    expect(visibleAgreement(null)).toBeNull();
    expect(visibleAgreement(undefined)).toBeNull();
    expect(visibleAgreement('confirmed')).toBe('confirmed');
    expect(visibleAgreement('single_source')).toBe('single_source');
    expect(visibleAgreement('conflict')).toBe('conflict');
  });
});

describe('case-only name tie (AECI-1840)', () => {
  it('orders the direct lane like SQL: name case-blind, then id', () => {
    // Same partner, so the partner-name term ties and the edge name decides.
    const edges = CASE_TIE_ROWS.map((row) =>
      edge({ ...{ source: procore, target: sage }, id: row.id, name: row.name }),
    );
    const view = splitIntegrationLanes(edges, []);
    expect(view.direct.map((r) => r.integration.id)).toEqual([...CASE_TIE_EXPECTED_IDS]);
  });
});

// AECI-2344 (`STAGE_1_5_SPEC.md` section 14.10): the "Through {platform}" lane's rows.
describe('throughPlatformRows', () => {
  const platform = link('keystone', 'Keystone');
  const sibling = link('keystone-financials', 'Keystone Financials');
  const sitecam = link('sitecam', 'SiteCam');
  const ledger = link('ledgerline', 'LedgerLine');

  const rows = throughPlatformRows(
    [
      {
        ...edge({
          source: sitecam,
          target: platform,
          context_direction: 'inbound',
          data_object_slugs: ['photos'],
        }),
        filed_on: platform,
      },
      {
        ...edge({
          source: sibling,
          target: ledger,
          context_direction: 'outbound',
          data_object_slugs: ['budgets'],
        }),
        filed_on: sibling,
      },
    ],
    platform.id,
  );

  it('frames each row on the record it is filed on, one row per edge, in the server order', () => {
    expect(rows.map((r) => r.other.slug)).toEqual(['sitecam', 'ledgerline']);
    expect(rows.map((r) => r.filedOn?.slug)).toEqual(['keystone', 'keystone-financials']);
    expect(rows.map((r) => r.direction)).toEqual(['inbound', 'outbound']);
    expect(new Set(rows.map((r) => r.key)).size).toBe(2);
  });

  it('marks only a row filed on a sibling', () => {
    expect(rows.map((r) => r.filedOnSibling?.slug ?? null)).toEqual([null, 'keystone-financials']);
  });

  it('filters by the same predicates as a direct row', () => {
    expect(filterIntegrationRows(rows, NO_INTEGRATION_FILTER)).toBe(rows);
    const byData = filterIntegrationRows(rows, {
      ...NO_INTEGRATION_FILTER,
      dataObjects: ['photos'],
    });
    expect(byData.map((r) => r.other.slug)).toEqual(['sitecam']);
    const byDirection = filterIntegrationRows(rows, {
      ...NO_INTEGRATION_FILTER,
      directions: ['outbound'],
    });
    expect(byDirection.map((r) => r.other.slug)).toEqual(['ledgerline']);
    const byName = filterIntegrationRows(rows, { ...NO_INTEGRATION_FILTER, query: 'ledg' });
    expect(byName.map((r) => r.other.slug)).toEqual(['ledgerline']);
  });

  it('renders a connector endpoint row flat, with the connector as the partner (AECI-2406)', () => {
    // Keystone → DataBlend, powered by DataBlend: Convention A, as the platform's own
    // Direct lane holds it (§13.2(a)).
    const datablend = link('datablend', 'DataBlend');
    const conventionA = {
      ...edge({
        source: platform,
        target: datablend,
        powered_by_product: datablend,
        mechanism_kind: 'iPaaS' as const,
        context_direction: 'outbound' as const,
        data_object_slugs: ['budgets'],
      }),
      filed_on: platform,
    };
    // On the platform's page the same edge is a direct row, never "Via DataBlend".
    expect(routeIntegrationLane(conventionA)).toEqual({ lane: 'direct' });
    const [row] = throughPlatformRows([conventionA], platform.id);
    expect(row!.other.slug).toBe('datablend');
    expect(row!.filedOn?.slug).toBe('keystone');
    expect(row!.filedOnSibling).toBeUndefined();
    expect(row!.mechanismKinds).toEqual(['iPaaS']);
    expect(row!.edgeCount).toBe(1);
  });
});

describe('throughPlatformLanes (AECI-2407, ruled 2026-12-07)', () => {
  const platform = link('keystone', 'Keystone');
  const sibling = link('keystone-financials', 'Keystone Financials');
  const sitecam = link('sitecam', 'SiteCam');
  const fieldsnap = link('fieldsnap', 'FieldSnap');
  const costledger = link('costledger', 'CostLedger');
  const relay = link('relaysync', 'RelaySync');
  const tally = link('tallybridge', 'TallyBridge');

  const plainRow = {
    ...edge({ source: sitecam, target: platform, data_object_slugs: ['photos'] }),
    filed_on: platform,
  };
  const pair = (
    from: ProductLink,
    to: ProductLink,
    connector: ProductLink,
    filedOn: ProductLink,
    slugs: string[],
  ) => ({
    ...edge({ source: from, target: to, via: connector, data_object_slugs: slugs }),
    filed_on: filedOn,
  });
  // Server order: partner name, then id.
  const items = [
    pair(costledger, platform, tally, platform, ['commitments']),
    pair(platform, fieldsnap, relay, platform, ['photos']),
    plainRow,
    pair(sitecam, sibling, relay, sibling, ['photos']),
    pair(platform, sitecam, relay, platform, ['photos']),
  ];
  const lane = throughPlatformLanes(items, platform.id);

  it('keeps the plain rows first, flat, in the server order', () => {
    expect(lane.direct.map((r) => r.integration.id)).toEqual([plainRow.id]);
  });

  it('groups pairs by connector as the Via lanes do: row count, then name', () => {
    expect(lane.via.map((g) => g.connector?.slug)).toEqual(['relaysync', 'tallybridge']);
    expect(lane.via[0]!.rows.map((r) => r.other.slug)).toEqual(['fieldsnap', 'sitecam', 'sitecam']);
    expect(lane.rowCount).toBe(5);
  });

  it('never collapses two records’ rows to one partner, and marks the sibling’s', () => {
    const sitecamRows = lane.via[0]!.rows.filter((r) => r.other.slug === 'sitecam');
    expect(sitecamRows.map((r) => r.filedOn?.slug).sort()).toEqual([
      'keystone',
      'keystone-financials',
    ]);
    expect(sitecamRows.every((r) => r.edgeCount === 1)).toBe(true);
    expect(sitecamRows.map((r) => r.filedOnSibling?.slug ?? null).sort()).toEqual([
      'keystone-financials',
      null,
    ]);
  });

  it('frames a pair filed on the target side on its record', () => {
    const cost = lane.via[1]!.rows[0]!;
    expect(cost.other.slug).toBe('costledger');
    expect(cost.filedOn?.slug).toBe('keystone');
  });

  it('track keys are unique and never collide with the section’s own lanes', () => {
    const keys = [...lane.direct, ...lane.via.flatMap((g) => g.rows)].map((r) => r.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.every((k) => k.startsWith('through'))).toBe(true);
  });
});
