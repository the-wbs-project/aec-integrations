/**
 * `matchPlatformSharedRows` (AECI-2344, `STAGE_1_5_SPEC.md` §14.8 steps 6 and 7). The
 * vendor portal's hidden-row warning (§14.7b, AECI-2345) reads `hidden`, so its shape is
 * part of the contract.
 */
import type { ProductIntegrationItem, ProductLink, SharedIntegrationItem } from '@aeci/shared';
import { describe, expect, it } from 'vitest';

import { matchPlatformSharedRows, rowConnectorId, sharedRowPartner } from './platform-shared-rows';

const link = (id: string, name = id): ProductLink => ({ id, name, slug: id, logo_url: null });

const MODULE = link('m', 'Module');
const PLATFORM = link('p', 'Platform');
const SIBLING = link('s', 'Sibling');

function item(
  id: string,
  source: ProductLink,
  target: ProductLink,
  slugs: string[],
): ProductIntegrationItem {
  return {
    id,
    name: `${source.name} ↔ ${target.name}`,
    mechanism_kind: 'api',
    mechanism_name: null,
    direction: 'both',
    source,
    target,
    via: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    context_direction: 'both',
    powered_by_product: null,
    data_object_slugs: slugs,
    data_objects: [],
    partner_categories: [],
    agreement: null,
    under_review: [],
  };
}

function shared(id: string, filedOn: ProductLink, partner: ProductLink, slugs: string[]) {
  return { ...item(id, filedOn, partner, slugs), filed_on: filedOn } as SharedIntegrationItem;
}

const base = {
  pageProductId: MODULE.id,
  familyProductIds: [PLATFORM.id, SIBLING.id],
  heldDataObjectSlugs: ['photos', 'punch-lists'],
  directRows: [] as ProductIntegrationItem[],
};

describe('matchPlatformSharedRows', () => {
  it('matches on held data only, and sorts by partner name then id', () => {
    const { shown, hidden } = matchPlatformSharedRows({
      ...base,
      candidates: [
        shared('3', PLATFORM, link('z', 'zeta'), ['photos']),
        shared('2', SIBLING, link('a', 'Alpha'), ['punch-lists', 'budgets']),
        shared('1', PLATFORM, link('a2', 'alpha'), ['photos']),
        shared('4', PLATFORM, link('b', 'Beta'), ['projects']),
        shared('5', PLATFORM, link('c', 'Gamma'), []),
      ],
    });
    // compareText folds case: "Alpha" and "alpha" tie, and the id decides.
    expect(shown.map((r) => r.id)).toEqual(['1', '2', '3']);
    expect(hidden).toEqual([]);
  });

  it('hides a row whose partner has a direct row, naming the lowest direct id (ruling 10)', () => {
    const partner = link('x', 'Partner');
    const { shown, hidden } = matchPlatformSharedRows({
      ...base,
      directRows: [item('d9', MODULE, partner, []), item('d2', partner, MODULE, [])],
      candidates: [shared('1', PLATFORM, partner, ['photos'])],
    });
    expect(shown).toEqual([]);
    expect(hidden).toHaveLength(1);
    expect(hidden[0]!.row.id).toBe('1');
    expect(hidden[0]!.hiddenByIntegrationId).toBe('d2');
  });

  it('never shows a row whose partner is in the family (ruling 13), and keeps a row once', () => {
    const row = shared('1', PLATFORM, link('x'), ['photos']);
    const { shown } = matchPlatformSharedRows({
      ...base,
      candidates: [shared('2', PLATFORM, SIBLING, ['photos']), row, row],
    });
    expect(shown.map((r) => r.id)).toEqual(['1']);
  });

  it('shows two rows to one partner, one per row (§14.17 ruling 2)', () => {
    const partner = link('x', 'Partner');
    const { shown } = matchPlatformSharedRows({
      ...base,
      candidates: [
        shared('2', SIBLING, partner, ['photos']),
        shared('1', PLATFORM, partner, ['photos']),
      ],
    });
    expect(shown.map((r) => r.id)).toEqual(['1', '2']);
  });

  describe('connector rows (ruled by Chris on 2026-12-07, AECI-2407)', () => {
    const partner = link('x', 'Partner');
    const C1 = link('c1', 'Connector One');
    const C2 = link('c2', 'Connector Two');
    const viaPair = (id: string, from: ProductLink, to: ProductLink, connector: ProductLink) => ({
      ...item(id, from, to, ['photos']),
      mechanism_kind: null,
      via: connector,
    });
    const sharedPair = (id: string, connector: ProductLink) =>
      ({
        ...viaPair(id, PLATFORM, partner, connector),
        filed_on: PLATFORM,
      }) as SharedIntegrationItem;

    it("is hidden by the module's own row to the same partner through the same connector", () => {
      const { shown, hidden } = matchPlatformSharedRows({
        ...base,
        directRows: [viaPair('d1', MODULE, partner, C1)],
        candidates: [sharedPair('1', C1)],
      });
      expect(shown).toEqual([]);
      expect(hidden.map((h) => [h.row.id, h.hiddenByIntegrationId])).toEqual([['1', 'd1']]);
    });

    it("is not hidden by the module's native row to the same partner", () => {
      const { shown, hidden } = matchPlatformSharedRows({
        ...base,
        directRows: [item('d1', MODULE, partner, [])],
        candidates: [sharedPair('1', C1)],
      });
      expect(shown.map((r) => r.id)).toEqual(['1']);
      expect(hidden).toEqual([]);
    });

    it("is not hidden by the module's row to the same partner through another connector", () => {
      const { shown } = matchPlatformSharedRows({
        ...base,
        directRows: [viaPair('d1', MODULE, partner, C2)],
        candidates: [sharedPair('1', C1)],
      });
      expect(shown.map((r) => r.id)).toEqual(['1']);
    });

    it("reads a connector-powered integrations row's connector as the page groups it", () => {
      // A row still in `integrations` powered by a third product groups under it (§13.2(b)).
      const poweredOwn = {
        ...item('d1', MODULE, partner, []),
        powered_by_product: C1,
      } as ProductIntegrationItem;
      const { hidden } = matchPlatformSharedRows({
        ...base,
        directRows: [poweredOwn],
        candidates: [sharedPair('1', C1)],
      });
      expect(hidden.map((h) => h.hiddenByIntegrationId)).toEqual(['d1']);
    });

    it('a plain row is still hidden by any own row to the partner, a Via row included', () => {
      const { hidden } = matchPlatformSharedRows({
        ...base,
        directRows: [viaPair('d1', MODULE, partner, C1)],
        candidates: [shared('1', PLATFORM, partner, ['photos'])],
      });
      expect(hidden.map((h) => h.hiddenByIntegrationId)).toEqual(['d1']);
    });

    it('a Convention A row is a plain row: its powering product is an endpoint', () => {
      const conventionA = {
        ...shared('1', PLATFORM, C1, ['photos']),
        powered_by_product: C1,
      } as SharedIntegrationItem;
      expect(rowConnectorId(conventionA)).toBeNull();
      const { hidden } = matchPlatformSharedRows({
        ...base,
        directRows: [item('d1', MODULE, C1, [])],
        candidates: [conventionA],
      });
      expect(hidden.map((h) => h.hiddenByIntegrationId)).toEqual(['d1']);
    });
  });

  it('reads the partner relative to the filed-on record, whichever side it is', () => {
    const partner = link('x');
    const asTarget = { ...item('1', partner, PLATFORM, []), filed_on: PLATFORM };
    expect(sharedRowPartner(asTarget as SharedIntegrationItem).id).toBe('x');
  });
});
