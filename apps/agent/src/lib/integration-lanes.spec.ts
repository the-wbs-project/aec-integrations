import { describe, expect, it } from 'vitest';

import type { ProductIntegrationItem, ProductLink } from '@aeci/shared';

// The product page's own function. Imported by the SPEC only, so the order this
// Worker returns is checked against the order the page renders.
import { splitIntegrationLanes } from '../../../web/src/app/products/connector-lane-grouping';
import { orderedIntegrationRows } from './integration-lanes';

declare global {
  // The web module calls `$localize` in a helper this spec never runs. The
  // declaration only lets it typecheck here.
  const $localize: (strings: TemplateStringsArray, ...values: unknown[]) => string;
}

const NOW = '2026-01-01T00:00:00.000Z';

function link(slug: string, name: string): ProductLink {
  return {
    id: `00000000-0000-4000-8000-${slug.padEnd(12, '0').slice(0, 12)}`,
    slug,
    name,
    logo_url: null,
  };
}

const SELF = link('procore', 'Procore');
const ZAPIER = link('zapier', 'Zapier');
const WORKATO = link('workato', 'Workato');

let n = 0;
function edge(
  partner: ProductLink,
  over: Partial<ProductIntegrationItem> & { asSource?: boolean } = {},
): ProductIntegrationItem {
  n += 1;
  const { asSource = true, ...rest } = over;
  return {
    id: `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    name: `Edge ${n}`,
    mechanism_kind: 'api',
    mechanism_name: null,
    direction: null,
    source: asSource ? SELF : partner,
    target: asSource ? partner : SELF,
    via: null,
    created_at: NOW,
    updated_at: NOW,
    context_direction: 'outbound',
    powered_by_product: null,
    data_object_slugs: [],
    data_objects: [],
    partner_categories: [],
    partner_vendor_name: null,
    partner_vendor_slug: null,
    agreement: null,
    under_review: [],
    ...rest,
  } as ProductIntegrationItem;
}

/**
 * Names chosen so a BINARY sort and a case-insensitive sort disagree (AECI-825):
 * `ADP` against `Access`, and the lowercase-initial names after `Zoho`.
 */
function fixture(): { asSource: ProductIntegrationItem[]; asTarget: ProductIntegrationItem[] } {
  const adp = link('adp', 'ADP Workforce Now');
  const access = link('access', 'Access Coins Evo');
  const esub = link('esub', 'eSUB');
  const zoho = link('zoho', 'Zoho');
  const isqft = link('isqft', 'iSqFt');
  const openbim = link('openbim', 'openBIM');
  return {
    asSource: [
      edge(zoho, { name: 'b' }),
      edge(adp, { data_objects: [{ slug: 'rfis', name: 'RFIs' }], agreement: 'confirmed' }),
      edge(esub),
      // Two edges to one partner, same name: the id breaks the tie.
      edge(access, { name: 'same' }),
      edge(access, { name: 'same', mechanism_kind: 'webhook' }),
      // Convention-A self-reference: stays direct.
      edge(isqft, { powered_by_product: SELF }),
      // Via Zapier: two edges to one partner collapse to one row.
      edge(openbim, {
        via: ZAPIER,
        mechanism_kind: null,
        context_direction: 'outbound',
        data_objects: [{ slug: 'budgets', name: 'Budgets' }],
      }),
      edge(zoho, { via: ZAPIER, mechanism_kind: null }),
      edge(adp, { via: WORKATO, mechanism_kind: null }),
      // iPaaS with no connector named: the unnamed group, last.
      edge(esub, { mechanism_kind: 'iPaaS' }),
    ],
    asTarget: [
      edge(openbim, {
        asSource: false,
        via: ZAPIER,
        mechanism_kind: null,
        context_direction: 'inbound',
        data_objects: [
          { slug: 'rfis', name: 'RFIs' },
          { slug: 'budgets', name: 'Budgets' },
        ],
        agreement: 'single_source',
      }),
      edge(adp, { asSource: false, name: 'a', context_direction: 'inbound' }),
    ],
  };
}

describe('orderedIntegrationRows', () => {
  it('returns the rows in the product page order', () => {
    // Guards: AECI-2488 "Order matches the site's own order for that list". The
    // web function is the page; this one is the Worker. Same input, same order.
    const { asSource, asTarget } = fixture();
    const page = splitIntegrationLanes(asSource, asTarget);
    const pageRows = [
      ...page.direct.map((row) => ({ row, connector: null as ProductLink | null })),
      ...page.via.flatMap((group) =>
        group.rows.map((row) => ({ row, connector: group.connector })),
      ),
    ];
    const ours = orderedIntegrationRows(asSource, asTarget);

    expect(ours.map((r) => [r.lane, r.connector?.slug ?? null, r.partner.slug])).toEqual(
      pageRows.map(({ row, connector }) => [
        connector === null && page.direct.includes(row) ? 'direct' : 'connector',
        connector?.slug ?? null,
        row.other.slug,
      ]),
    );
    expect(ours.map((r) => r.direction)).toEqual(pageRows.map(({ row }) => row.direction));
    expect(ours.map((r) => r.dataObjects)).toEqual(pageRows.map(({ row }) => row.dataObjects));
    expect(ours.map((r) => r.agreement)).toEqual(pageRows.map(({ row }) => row.agreement));
    expect(ours.map((r) => r.mechanismKinds)).toEqual(
      pageRows.map(({ row }) => row.mechanismKinds),
    );
    expect(ours.map((r) => r.edgeCount)).toEqual(pageRows.map(({ row }) => row.edgeCount));
  });

  it('never lets case decide the order', () => {
    // Guards: AECI-825. A bare sort would put ADP before Access and eSUB after Zoho.
    const { asSource, asTarget } = fixture();
    const direct = orderedIntegrationRows(asSource, asTarget)
      .filter((r) => r.lane === 'direct')
      .map((r) => r.partner.name);
    expect(direct).toEqual([
      'Access Coins Evo',
      'Access Coins Evo',
      'ADP Workforce Now',
      'ADP Workforce Now',
      'eSUB',
      'iSqFt',
      'Zoho',
    ]);
  });

  it('collapses a connector group to one row per partner and puts the unnamed group last', () => {
    const { asSource, asTarget } = fixture();
    const via = orderedIntegrationRows(asSource, asTarget).filter((r) => r.lane === 'connector');
    expect(via.map((r) => [r.connector?.slug ?? null, r.partner.slug, r.edgeCount])).toEqual([
      ['zapier', 'openbim', 2],
      ['zapier', 'zoho', 1],
      ['workato', 'adp', 1],
      [null, 'esub', 1],
    ]);
    expect(via[0]?.direction).toBe('both');
  });
});
