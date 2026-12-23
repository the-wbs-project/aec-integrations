/**
 * The overview's counting and ordering rules (AECI-983). Plain Vitest: the model
 * is pure, so none of this needs a TestBed.
 */
import { describe, expect, it } from 'vitest';

import type {
  VendorIntegration,
  VendorMeResponse,
  VendorNeedsResponse,
  VendorProduct,
} from '@aeci/shared';

import {
  VENDOR_INTEGRATIONS_FIXTURE,
  VENDOR_ME_DOWNGRADED_FIXTURE,
  VENDOR_ME_FIXTURE,
} from '../vendor-fixtures';

import {
  claimsOnRecord,
  PRODUCT_ROW_CAP,
  buildNeedsItems,
  buildNeedsNow,
  conflictsByProduct,
  needsTabCounts,
  needsTabOf,
  linkCommands,
  linkFragment,
  linkQueryParams,
  openCorrections,
  productGaps,
  profileGaps,
  waitingByProduct,
  type NeedsInput,
} from './vendor-overview-model';

const INTEGRATIONS = VENDOR_INTEGRATIONS_FIXTURE.integrations;
const PRODUCT = VENDOR_ME_FIXTURE.products[0] as VendorProduct;

/** A complete product, so a test adds exactly the gap it is about. */
const complete = (over: Partial<VendorProduct> = {}): VendorProduct => ({
  ...PRODUCT,
  description: 'Described.',
  website: 'https://example.com',
  logo_url: 'https://example.com/logo.png',
  category_slugs: ['bim-authoring'],
  ...over,
});

/**
 * The owns-both case as the API serves it: the same integration, the same claim
 * ids, once per frame. The fixture list carries only one frame, so the mirror is
 * built here.
 */
function ownsBoth(agreement: 'conflict' | 'unverified', mine: boolean): VendorIntegration[] {
  const base = INTEGRATIONS.find((i) => i.slots.length === 2) as VendorIntegration;
  const claims = base.claims.map((c) => ({
    ...c,
    agreement,
    mine: mine ? c.mine : [],
  }));
  const other = {
    id: VENDOR_ME_FIXTURE.products[1]!.id,
    slug: VENDOR_ME_FIXTURE.products[1]!.slug,
    name: VENDOR_ME_FIXTURE.products[1]!.name,
    logo_url: null,
  };
  return [
    { ...base, claims },
    { ...base, context_product: { ...base.context_product, ...other }, claims },
  ];
}

function input(over: Partial<NeedsInput> = {}): NeedsInput {
  return {
    me: VENDOR_ME_FIXTURE,
    integrations: INTEGRATIONS,
    integrationsReady: true,
    seatInviteCount: 0,
    canManageSeats: false,
    contestsToDecide: 0,
    canAttest: true,
    canEditProducts: true,
    canEditProfile: true,
    ...over,
  };
}

describe('conflictsByProduct / waitingByProduct — the claim-id dedupe (AECI-993)', () => {
  it('counts a claim on an owns-both integration once vendor-wide', () => {
    const both = ownsBoth('conflict', true);
    const claimCount = both[0]!.claims.length;

    const tally = conflictsByProduct(both);

    expect(tally.total).toBe(claimCount);
    // One row per frame, each carrying the claim: right per product, which is
    // exactly why the total is not their sum.
    expect(tally.byProduct).toHaveLength(2);
    expect(tally.byProduct.reduce((n, r) => n + r.count, 0)).toBe(claimCount * 2);
  });

  it('counts every claim on record once vendor-wide (the Integrations summary line)', () => {
    const both = ownsBoth('unverified', false);
    const tally = claimsOnRecord(both);
    expect(tally.total).toBe(both[0]!.claims.length);
    expect(tally.byProduct.reduce((n, r) => n + r.count, 0)).toBe(both[0]!.claims.length * 2);
  });

  it('dedupes waiting positions the same way', () => {
    const both = ownsBoth('unverified', false);
    expect(waitingByProduct(both).total).toBe(both[0]!.claims.length);
  });

  it('never counts a connector-powered edge as waiting', () => {
    const powered = INTEGRATIONS.filter((i) => !i.attestable);
    expect(powered.length).toBeGreaterThan(0);
    expect(powered.some((i) => i.claims.some((c) => c.mine.length === 0))).toBe(true);

    expect(waitingByProduct(powered).total).toBe(0);
  });

  it('counts nothing on a retired integration (AECI-1010)', () => {
    const conflicted = ownsBoth('conflict', false);
    const retired = conflicted.map((i) => ({ ...i, retired_at: '2026-09-18T00:00:00.000Z' }));
    expect(claimsOnRecord(conflicted).total).toBeGreaterThan(0);
    expect(claimsOnRecord(retired)).toEqual({ total: 0, byProduct: [] });
    expect(conflictsByProduct(retired).total).toBe(0);
    expect(waitingByProduct(retired).total).toBe(0);
  });

  it('counts only conflict claims as conflicts', () => {
    const expected = new Set(
      INTEGRATIONS.flatMap((i) => i.claims)
        .filter((c) => c.agreement === 'conflict')
        .map((c) => c.id),
    ).size;
    expect(conflictsByProduct(INTEGRATIONS).total).toBe(expected);
  });
});

describe('openCorrections', () => {
  const base = VENDOR_ME_FIXTURE.requests[0]!;

  it('excludes claims, and resolved or rejected corrections', () => {
    const result = openCorrections([
      { ...base, id: 'a', kind: 'correction', status: 'open' },
      { ...base, id: 'b', kind: 'correction', status: 'in_review' },
      { ...base, id: 'c', kind: 'claim', status: 'open' },
      { ...base, id: 'd', kind: 'correction', status: 'resolved' },
      { ...base, id: 'e', kind: 'correction', status: 'rejected' },
    ]);
    expect(result.items.map((r) => r.id).sort()).toEqual(['a', 'b']);
  });

  it('reports the newest created_at, and null when there is none', () => {
    const result = openCorrections([
      { ...base, id: 'old', status: 'open', created_at: '2026-01-01T00:00:00.000Z' },
      { ...base, id: 'new', status: 'open', created_at: '2026-03-01T00:00:00.000Z' },
    ]);
    expect(result.items[0]?.id).toBe('new');
    expect(result.newestCreatedAt).toBe('2026-03-01T00:00:00.000Z');
    expect(openCorrections([]).newestCreatedAt).toBeNull();
  });

  it('breaks a same-timestamp tie on id, newest id first, whatever the input order (AECI-1243)', () => {
    const at = '2026-03-01T00:00:00.000Z';
    const rows = [
      { ...base, id: 'b', kind: 'correction' as const, status: 'open' as const, created_at: at },
      { ...base, id: 'c', kind: 'correction' as const, status: 'open' as const, created_at: at },
      { ...base, id: 'a', kind: 'correction' as const, status: 'open' as const, created_at: at },
    ];
    expect(openCorrections(rows).items.map((r) => r.id)).toEqual(['c', 'b', 'a']);
    expect(openCorrections([...rows].reverse()).items.map((r) => r.id)).toEqual(['c', 'b', 'a']);
  });
});

describe('productGaps / profileGaps', () => {
  it('never treats empty trades, audiences or phases as a gap', () => {
    expect(productGaps(complete({ trade_slugs: [], audience_slugs: [], phase_slugs: [] }))).toEqual(
      [],
    );
  });

  it('flags a blank description, website, logo and categories', () => {
    expect(
      productGaps(
        complete({ description: '  ', website: null, logo_url: null, category_slugs: [] }),
      ),
    ).toEqual(['description', 'website', 'logo', 'categories']);
  });

  it('flags the four company-profile fields and nothing else', () => {
    const vendor = {
      ...VENDOR_ME_FIXTURE.vendor,
      description: null,
      website: '',
      logo_url: null,
      headquarters: null,
      founded_year: null,
      linkedin_url: null,
    };
    expect(profileGaps(vendor)).toEqual(['description', 'website', 'logo', 'headquarters']);
  });
});

describe('buildNeedsItems', () => {
  it('leads Needs you now with conflicts, and lists open corrections under Worth doing (AECI-1952)', () => {
    const { now, worthDoing } = buildNeedsItems(input());
    expect(now[0]?.type).toBe('conflict');
    // Ruled 2026-12-16: AEC Integrations answers a correction, so it is reading.
    expect(now.some((i) => i.type === 'correction')).toBe(false);
    const types = worthDoing.map((i) => i.type);
    expect(types).toContain('correction');
    // After the reply rows and before the product gaps.
    expect(types.lastIndexOf('correction')).toBeLessThan(types.indexOf('productGaps'));
  });

  it('never lists a claim request', () => {
    const { now, worthDoing } = buildNeedsItems(input());
    const requests = [...now, ...worthDoing].flatMap((i) =>
      i.type === 'correction' ? [i.request] : [],
    );
    expect(requests.every((r) => r.kind === 'correction')).toBe(true);
  });

  it('claims no conflict or waiting row before the integrations read lands', () => {
    const { now, worthDoing } = buildNeedsItems(input({ integrationsReady: false }));
    expect(now.some((i) => i.type === 'conflict')).toBe(false);
    expect(worthDoing.some((i) => i.type === 'waiting')).toBe(false);
  });

  it('caps product rows at three and adds an "and N more" row', () => {
    const products = Array.from({ length: PRODUCT_ROW_CAP + 2 }, (_, n) =>
      complete({ id: `p-${n}`, slug: `p-${n}`, name: `P ${n}`, website: null }),
    );
    const me: VendorMeResponse = { ...VENDOR_ME_FIXTURE, products };
    const { worthDoing } = buildNeedsItems(input({ me, canAttest: false }));

    const gaps = worthDoing.filter((i) => i.type === 'productGaps');
    const more = worthDoing.find((i) => i.type === 'productGapsMore');
    expect(gaps).toHaveLength(PRODUCT_ROW_CAP);
    expect(more?.type === 'productGapsMore' && more.products).toBe(2);
  });

  it('sorts waiting rows by count, highest first', () => {
    const { worthDoing } = buildNeedsItems(input());
    const counts = worthDoing.flatMap((i) => (i.type === 'waiting' ? [i.count] : []));
    expect(counts).toEqual(counts.slice().sort((a, b) => b - a));
  });

  it('links a product missing categories to its taxonomy tab, others to its profile', () => {
    const me: VendorMeResponse = {
      ...VENDOR_ME_FIXTURE,
      products: [
        complete({ id: 'a', slug: 'a', category_slugs: [] }),
        complete({ id: 'b', slug: 'b', website: null }),
      ],
    };
    const { worthDoing } = buildNeedsItems(input({ me, canAttest: false }));
    const gapRows = worthDoing.filter((i) => i.type === 'productGaps' || i.type === 'profileGaps');
    expect(gapRows.map((i) => linkCommands(i.link))).toEqual([
      ['..', 'products', 'a', 'categories'],
      ['..', 'products', 'b', 'profile'],
      ...(profileGaps(VENDOR_ME_FIXTURE.vendor).length > 0 ? [['..', 'profile']] : []),
    ]);
  });

  it('counts waiting positions only where the endpoint product can answer (AECI-1355)', () => {
    // Since AECI-2038 a Free plan can answer, so the closed case is a plan block
    // with no capabilities: a tier the build does not know.
    const closed = { ...VENDOR_ME_DOWNGRADED_FIXTURE.entitlement, capabilities: [] };
    const withPlans = (closedIds: readonly string[]): VendorMeResponse => ({
      ...VENDOR_ME_FIXTURE,
      products: VENDOR_ME_FIXTURE.products.map((p) =>
        closedIds.includes(p.id) ? { ...p, plan: closed } : p,
      ),
    });
    const waitingIds = (me: VendorMeResponse) =>
      buildNeedsItems(input({ me }))
        .worthDoing.filter((i) => i.type === 'waiting')
        .map((i) => (i.type === 'waiting' ? i.product.id : ''));

    const [first, second] = VENDOR_ME_FIXTURE.products.map((p) => p.id);
    // Both products have a single-owner row waiting while both are licensed.
    expect(waitingIds(VENDOR_ME_FIXTURE)).toEqual([first, second]);
    // Closed on the first product only: the first product's waiting row drops out.
    expect(waitingIds(withPlans([first!]))).toEqual([second]);
    // Closed everywhere: no waiting row, although the caller passed `canAttest`.
    expect(waitingIds(withPlans(VENDOR_ME_FIXTURE.products.map((p) => p.id)))).toEqual([]);
  });

  it('keeps waiting positions on Free products (AECI-2038)', () => {
    const free = VENDOR_ME_DOWNGRADED_FIXTURE.entitlement;
    const allFree: VendorMeResponse = {
      ...VENDOR_ME_FIXTURE,
      products: VENDOR_ME_FIXTURE.products.map((p) => ({ ...p, plan: free })),
    };
    const waiting = buildNeedsItems(input({ me: allFree })).worthDoing.filter(
      (i) => i.type === 'waiting',
    );
    expect(waiting).toHaveLength(VENDOR_ME_FIXTURE.products.length);
  });

  it('gates each Worth doing item on its own capability', () => {
    const base = input({ seatInviteCount: 2, canManageSeats: true });
    const has = (over: Partial<NeedsInput>, type: string) =>
      buildNeedsItems({ ...base, ...over }).worthDoing.some((i) => i.type === type);

    expect(has({}, 'waiting')).toBe(true);
    expect(has({ canAttest: false }, 'waiting')).toBe(false);

    expect(has({}, 'productGaps')).toBe(true);
    expect(has({ canEditProducts: false }, 'productGaps')).toBe(false);

    expect(has({}, 'profileGaps')).toBe(true);
    expect(has({ canEditProfile: false }, 'profileGaps')).toBe(false);

    expect(has({}, 'seatInvites')).toBe(true);
    expect(has({ canManageSeats: false }, 'seatInvites')).toBe(false);
  });

  it('pauses editing rows without any editing capability, but keeps corrections and seat invites', () => {
    const result = buildNeedsItems(
      input({
        me: VENDOR_ME_DOWNGRADED_FIXTURE,
        canAttest: false,
        canEditProducts: false,
        canEditProfile: false,
        canManageSeats: true,
        seatInviteCount: 3,
      }),
    );
    expect(result.paused).toBe(true);
    // Corrections are reading, never capability-gated, and in Worth doing since AECI-1952.
    expect(result.worthDoing.map((i) => i.type).filter((t) => t !== 'correction')).toEqual([
      'seatInvites',
    ]);
    expect(result.worthDoing.some((i) => i.type === 'correction')).toBe(true);
    expect(result.now.some((i) => i.type === 'correction')).toBe(false);
  });
});

describe('buildNeedsItems — field contests to decide (AECI-1008)', () => {
  it('adds one Needs you now row, linked to Messages, after conflicts', () => {
    const { now } = buildNeedsItems(input({ contestsToDecide: 2 }));
    const row = now.find((i) => i.type === 'contests');
    expect(row).toMatchObject({ count: 2, link: { kind: 'messages' } });
    expect(now.at(-1)?.type).toBe('contests');
  });

  it('is absent at zero', () => {
    expect(buildNeedsItems(input()).now.some((i) => i.type === 'contests')).toBe(false);
  });

  it('is never capability-gated: deciding needs a seat only (§11b.2)', () => {
    const { now, paused } = buildNeedsItems(
      input({
        contestsToDecide: 1,
        canAttest: false,
        canEditProducts: false,
        canEditProfile: false,
      }),
    );
    expect(paused).toBe(true);
    expect(now.some((i) => i.type === 'contests')).toBe(true);
  });
});

describe('buildNeedsItems — reviews with no reply (AECI-1179)', () => {
  const ref = (n: number) => ({
    id: `00000000-0000-4000-8000-00000000590${n}`,
    slug: `p${n}`,
    name: `P${n}`,
  });

  it('adds a Worth doing row per product, most first, linked to its Reviews tab', () => {
    const { worthDoing } = buildNeedsItems(
      input({
        reviewsToAnswer: [
          { product: ref(1), count: 1 },
          { product: ref(2), count: 3 },
          { product: ref(3), count: 0 },
        ],
      }),
    );
    const rows = worthDoing.filter((i) => i.type === 'reviews');
    expect(rows.map((r) => (r.type === 'reviews' ? r.product.slug : null))).toEqual(['p2', 'p1']);
    expect(linkCommands(rows[0]!.link)).toEqual(['..', 'products', 'p2', 'reviews']);
  });

  it('caps the rows and adds a More row', () => {
    const many = [1, 2, 3, 4, 5].map((n) => ({ product: ref(n), count: n }));
    const { worthDoing } = buildNeedsItems(input({ reviewsToAnswer: many }));
    expect(worthDoing.filter((i) => i.type === 'reviews')).toHaveLength(PRODUCT_ROW_CAP);
    expect(worthDoing.find((i) => i.type === 'reviewsMore')).toMatchObject({
      products: 5 - PRODUCT_ROW_CAP,
    });
  });

  it('is absent when omitted', () => {
    expect(buildNeedsItems(input()).worthDoing.some((i) => i.type === 'reviews')).toBe(false);
  });
});

describe('buildNeedsItems — protests to reply to (AECI-1009)', () => {
  it('adds one Needs you now row after the contests row, linked to Messages', () => {
    const { now } = buildNeedsItems(input({ contestsToDecide: 1, protestsToReply: 2 }));
    const row = now.find((i) => i.type === 'protests');
    expect(row).toMatchObject({ count: 2, link: { kind: 'messages' } });
    expect(now.map((i) => i.type).slice(-2)).toEqual(['contests', 'protests']);
  });

  it('is absent at zero and when omitted', () => {
    expect(buildNeedsItems(input()).now.some((i) => i.type === 'protests')).toBe(false);
    expect(
      buildNeedsItems(input({ protestsToReply: 0 })).now.some((i) => i.type === 'protests'),
    ).toBe(false);
  });
});

describe('linkQueryParams and linkFragment (AECI-999, AECI-1149)', () => {
  it('pre-filters integrations links to the §6.17.2 status they count', () => {
    expect(
      linkQueryParams({ kind: 'integrations', productSlug: 'x', status: 'disagreement' }),
    ).toEqual({ status: 'disagreement' });
    expect(linkQueryParams({ kind: 'integrations', productSlug: 'x' })).toBeNull();
    expect(linkQueryParams({ kind: 'messages' })).toBeNull();
  });

  const input = (integrations: readonly VendorIntegration[]) => ({
    me: VENDOR_ME_FIXTURE,
    integrations,
    integrationsReady: true,
    canAttest: true,
    canEditProducts: false,
    canEditProfile: false,
    canManageSeats: false,
    seatInviteCount: 0,
    contestsToDecide: 0,
  });

  it('points a count that names ONE integration at its page and section (§6.17.1)', () => {
    const { now, worthDoing } = buildNeedsItems(input(VENDOR_INTEGRATIONS_FIXTURE.integrations));
    const conflict = now.find((i) => i.type === 'conflict')!;
    expect(conflict.link).toEqual({
      kind: 'integration',
      productSlug: 'summit-model-coordination',
      integrationId: VENDOR_INTEGRATIONS_FIXTURE.integrations[0]!.id,
      fragment: 'change-requests',
    });
    expect(linkCommands(conflict.link)).toEqual([
      '..',
      'products',
      'summit-model-coordination',
      'integrations',
      VENDOR_INTEGRATIONS_FIXTURE.integrations[0]!.id,
    ]);
    expect(linkFragment(conflict.link)).toBe('change-requests');
    const waiting = worthDoing.find((i) => i.type === 'waiting')!;
    expect(waiting.link.kind).toBe('integration');
    expect(linkFragment(waiting.link)).toBe('data-shared');
  });

  it('points a count spread over several integrations at the filtered tab', () => {
    const procore = VENDOR_INTEGRATIONS_FIXTURE.integrations[0]!;
    const twin = { ...procore, id: '00000000-0000-4000-8000-0000000059aa' };
    const { now } = buildNeedsItems(input([procore, twin]));
    const conflict = now.find((i) => i.type === 'conflict')!;
    expect(conflict.link).toEqual({
      kind: 'integrations',
      productSlug: 'summit-model-coordination',
      status: 'disagreement',
    });
    expect(linkQueryParams(conflict.link)).toEqual({ status: 'disagreement' });
  });

  it('leaves the tab unfiltered when the counted integrations are not all in that status', () => {
    const procore = VENDOR_INTEGRATIONS_FIXTURE.integrations[0]!;
    // Two integrations with a row waiting on the caller; one is also in a
    // disagreement, so the needs_answer chip would hide it.
    const withoutConflict = {
      ...procore,
      id: '00000000-0000-4000-8000-0000000059ab',
      claims: procore.claims.filter((c) => c.agreement !== 'conflict'),
    };
    const { worthDoing } = buildNeedsItems(input([procore, withoutConflict]));
    const waiting = worthDoing.find((i) => i.type === 'waiting')!;
    expect(waiting.link).toEqual({
      kind: 'integrations',
      productSlug: 'summit-model-coordination',
    });
    expect(linkQueryParams(waiting.link)).toBeNull();
  });

  it('adds one row for rows another company added, from the server count (§7.6)', () => {
    const procore = VENDOR_INTEGRATIONS_FIXTURE.integrations[0]!;
    const added = {
      ...procore,
      claims: [
        {
          ...procore.claims[0]!,
          added_by: 'counterpart' as const,
          mine: [],
          counterparty: { asserted: true, note: null },
        },
      ],
    };
    const { now } = buildNeedsItems({ ...input([added]), counterpartAddedUnanswered: 1 });
    const row = now.find((i) => i.type === 'addedRows');
    expect(row).toBeDefined();
    expect(row!.link).toEqual({
      kind: 'integration',
      productSlug: 'summit-model-coordination',
      integrationId: procore.id,
      fragment: 'change-requests',
    });
    expect(buildNeedsItems(input([added])).now.some((i) => i.type === 'addedRows')).toBe(false);
  });

  it('links past an added row the other company has withdrawn (AECI-1315)', () => {
    const procore = VENDOR_INTEGRATIONS_FIXTURE.integrations[0]!;
    const claim = { ...procore.claims[0]!, added_by: 'counterpart' as const, mine: [] };
    const live = {
      ...procore,
      claims: [{ ...claim, counterparty: { asserted: true, note: null } }],
    };
    const withdrawn = {
      ...procore,
      id: `${procore.id}-withdrawn`,
      claims: [{ ...claim, id: `${claim.id}-w`, counterparty: null }],
    };
    const { now } = buildNeedsItems({
      ...input([live, withdrawn]),
      counterpartAddedUnanswered: 1,
    });
    expect(now.find((i) => i.type === 'addedRows')!.link).toEqual({
      kind: 'integration',
      productSlug: 'summit-model-coordination',
      integrationId: procore.id,
      fragment: 'change-requests',
    });
  });
});

describe('buildNeedsItems — the GET /api/vendor/needs kinds (AECI-1952)', () => {
  const ref = (n: number) => ({ id: `prod-${n}`, slug: `p${n}`, name: `P${n}` });
  const NEEDS: VendorNeedsResponse = {
    unread_threads: 3,
    reports_to_answer: 1,
    removals_to_object: 2,
    seat_claims: 1,
    license_grants: 1,
    proposals: 2,
    replies_not_published: [{ product: ref(1), count: 1 }],
  };
  const owner: VendorMeResponse = { ...VENDOR_ME_FIXTURE, seat_owner: true, threads_enabled: true };
  const member: VendorMeResponse = { ...owner, seat_owner: false };

  it('adds each kind to its group, in order, after the existing Needs you now rows', () => {
    const { now, worthDoing } = buildNeedsItems(
      input({ me: owner, needs: NEEDS, contestsToDecide: 2 }),
    );
    const types = now.map((i) => i.type);
    expect(types.slice(types.indexOf('contests'))).toEqual([
      'contests',
      'proposals',
      'grants',
      'seatClaims',
      'unreadThreads',
      'reports',
    ]);
    expect(worthDoing.map((i) => i.type)).toEqual(expect.arrayContaining(['removals', 'replies']));
    const w = worthDoing.map((i) => i.type);
    // Removals and replies sit after reviews and before corrections and product gaps.
    expect(w.indexOf('removals')).toBeLessThan(w.indexOf('replies'));
    expect(w.indexOf('replies')).toBeLessThan(w.indexOf('correction'));
  });

  it('links each kind to where it is answered', () => {
    const { now, worthDoing } = buildNeedsItems(input({ me: owner, needs: NEEDS }));
    const at = (type: string) => [...now, ...worthDoing].find((i) => i.type === type)!;
    expect(linkCommands(at('proposals').link)).toEqual(['..', 'proposals']);
    expect(linkCommands(at('grants').link)).toEqual(['..', 'billing']);
    expect(linkCommands(at('seatClaims').link)).toEqual(['..', 'seats']);
    expect(linkCommands(at('unreadThreads').link)).toEqual(['..', 'threads']);
    expect(linkQueryParams(at('unreadThreads').link)).toEqual({ status: 'unread' });
    expect(linkCommands(at('reports').link)).toEqual(['..', 'messages']);
    expect(linkCommands(at('removals').link)).toEqual(['..', 'messages']);
    expect(linkCommands(at('replies').link)).toEqual(['..', 'products', 'p1', 'reviews']);
    expect(linkQueryParams(at('replies').link)).toEqual({ reply: 'rejected' });
  });

  it('never shows an owner-only kind to a member seat, even if the counts say so', () => {
    const { now, worthDoing } = buildNeedsItems(input({ me: member, needs: NEEDS }));
    const types = [...now, ...worthDoing].map((i) => i.type);
    expect(types).not.toContain('proposals');
    expect(types).not.toContain('grants');
    expect(types).not.toContain('seatClaims');
    // The member's own kinds stay.
    expect(types).toEqual(
      expect.arrayContaining(['unreadThreads', 'reports', 'removals', 'replies']),
    );
  });

  it('drops the unread row while the threads switch is off', () => {
    const off: VendorMeResponse = { ...owner, threads_enabled: false };
    const { now } = buildNeedsItems(input({ me: off, needs: NEEDS }));
    expect(now.some((i) => i.type === 'unreadThreads')).toBe(false);
  });

  it('claims nothing before the counts land, and nothing at zero', () => {
    const before = buildNeedsItems(input({ me: owner, needs: null }));
    const zero = buildNeedsItems(
      input({
        me: owner,
        needs: {
          unread_threads: 0,
          reports_to_answer: 0,
          removals_to_object: 0,
          seat_claims: 0,
          license_grants: 0,
          proposals: 0,
          replies_not_published: [],
        },
      }),
    );
    const fresh = ['proposals', 'grants', 'seatClaims', 'unreadThreads', 'reports'];
    for (const r of [before, zero]) {
      expect(r.now.some((i) => fresh.includes(i.type))).toBe(false);
      expect(r.worthDoing.some((i) => i.type === 'removals' || i.type === 'replies')).toBe(false);
    }
  });

  it('caps the reply rows at three, most first, with a More row', () => {
    const many = [1, 2, 3, 4, 5].map((n) => ({ product: ref(n), count: n }));
    const { worthDoing } = buildNeedsItems(
      input({ me: owner, needs: { ...NEEDS, replies_not_published: many } }),
    );
    const rows = worthDoing.filter((i) => i.type === 'replies');
    expect(rows.map((r) => (r.type === 'replies' ? r.count : 0))).toEqual([5, 4, 3]);
    expect(worthDoing.find((i) => i.type === 'repliesMore')).toMatchObject({ products: 2 });
  });
});

describe('needsTabCounts — the tab counts (AECI-1952)', () => {
  const owner: VendorMeResponse = { ...VENDOR_ME_FIXTURE, seat_owner: true, threads_enabled: true };
  const NEEDS: VendorNeedsResponse = {
    unread_threads: 3,
    reports_to_answer: 1,
    removals_to_object: 2,
    seat_claims: 1,
    license_grants: 1,
    proposals: 2,
    replies_not_published: [{ product: { id: 'x', slug: 'x', name: 'X' }, count: 4 }],
  };

  it('equals, per tab, the sum of the Needs you now items the tab answers', () => {
    const list = buildNeedsItems(
      input({
        me: owner,
        needs: NEEDS,
        contestsToDecide: 2,
        protestsToReply: 1,
        counterpartAddedUnanswered: 1,
      }),
    );
    const counts = needsTabCounts(list.now);
    // Derived from the list itself, item by item.
    const expected: Record<string, number> = {};
    for (const item of list.now) {
      const tab = needsTabOf(item);
      if (tab && 'count' in item) expected[tab] = (expected[tab] ?? 0) + item.count;
    }
    expect(counts).toEqual(expected);
    // And the numbers the mock-up shows for this state.
    expect(counts).toMatchObject({
      messages: 2 + 1 + 1,
      threads: 3,
      seats: 1,
      billing: 1,
      proposals: 2,
    });
    const conflicts = conflictsByProduct(INTEGRATIONS).byProduct.reduce((n, r) => n + r.count, 0);
    expect(counts.products).toBe(conflicts + 1);
  });

  it('adds nothing for Worth doing: corrections, removals, replies, gaps and invites', () => {
    const now = buildNeedsNow(input({ me: owner, needs: { ...NEEDS, unread_threads: 0 } }));
    const counts = needsTabCounts(now);
    expect(Object.keys(counts).sort()).toEqual(
      ['billing', 'messages', 'products', 'proposals', 'seats'].filter((k) =>
        now.some((i) => needsTabOf(i) === k),
      ),
    );
    // No count is ever keyed to Overview, Profile or Changes.
    for (const key of ['overview', 'profile', 'history']) expect(counts).not.toHaveProperty(key);
  });

  it('gives a member seat no count on an owner-only tab', () => {
    const member: VendorMeResponse = { ...owner, seat_owner: false };
    const counts = needsTabCounts(buildNeedsNow(input({ me: member, needs: NEEDS })));
    expect(counts.seats).toBeUndefined();
    expect(counts.billing).toBeUndefined();
    expect(counts.proposals).toBeUndefined();
    expect(counts.threads).toBe(3);
  });

  it('builds the Needs you now group the list shows, item for item', () => {
    const i = input({ me: owner, needs: NEEDS, contestsToDecide: 1 });
    expect(buildNeedsNow(i)).toEqual(buildNeedsItems(i).now);
  });
});
