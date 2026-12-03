/**
 * `matchPlatformSharedRows` (AECI-2344, `STAGE_1_5_SPEC.md` §14.8 steps 6 and 7). The
 * vendor portal's hidden-row warning (§14.7b, AECI-2345) reads `hidden`, so its shape is
 * part of the contract.
 */
import type { ProductIntegrationItem, ProductLink, SharedIntegrationItem } from '@aeci/shared';
import { describe, expect, it } from 'vitest';

import { matchPlatformSharedRows, sharedRowPartner } from './platform-shared-rows';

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

  it('reads the partner relative to the filed-on record, whichever side it is', () => {
    const partner = link('x');
    const asTarget = { ...item('1', partner, PLATFORM, []), filed_on: PLATFORM };
    expect(sharedRowPartner(asTarget as SharedIntegrationItem).id).toBe('x');
  });
});
