/**
 * The move's status check (AECI-2447 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.3–§4.9.5).
 *
 * The lane table is pure, so each row has its own case. The facts run on real
 * migrations over in-memory SQLite, one case per lane and reason code on real rows,
 * plus the Rivets Sync case of §4.9.4.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  attestations,
  claims,
  claimThreads,
  connectorEvidencedPairs,
  integrationFieldChallenges,
  integrations,
  integrationVendorLinks,
  productDataObjects,
  productExtensions,
  products,
  productVendors,
  syncServicePairContests,
  syncServicePairVetoes,
  taxonomyDataObjects,
  vendors,
} from '../db/schema';
import { ApiError } from '../errors';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  checkIntegrationMove,
  decideMoveLane,
  toMoveCheckResponse,
  type IntegrationMoveCaller,
  type MoveLaneInput,
} from './integration-move';
import { buildMoveBatch } from './integration-move-write';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// Vendors.
const V_PROCORE = uuid(1);
const V_RIVETS = uuid(2);
const V_SAGE = uuid(3);
const V_AUTODESK = uuid(4);
const V_BENTLEY = uuid(5);
const V_ZAPIER = uuid(6);
const V_OUTSIDER = uuid(7);

// Products. Ids sort by number, which the pair frame depends on.
const P_PROCORE = uuid(10);
const P_PPF = uuid(11); // Procore Project Financials, a module of Procore
const P_QUALITY = uuid(12); // another module of Procore
const P_RIVETS = uuid(13); // a Sync Service
const P_SAGE = uuid(14);
const P_REVIT = uuid(15);
const P_ACC = uuid(16);
const P_MS = uuid(17);
const P_ZAPIER = uuid(18); // an Integration platform
const P_HIDDEN = uuid(19);
const P_PENDING = uuid(20);
const P_OUT = uuid(21);

// Rows.
const E_RIVETS = uuid(30); // Rivets Sync: PPF ↔ Sage, claimed by Rivets
const E_ZAPIER = uuid(31); // Zapier: Revit ↔ MS, claimed by Zapier
const I_DIRECT = uuid(40); // Revit → MS, owner Autodesk, claimed
const I_PROCORE = uuid(41); // PPF → Revit, owner Procore, claimed
const I_UNCLAIMED_MINE = uuid(42); // Revit → MS, owner Autodesk, not claimed
const I_NO_OWNER = uuid(43); // Revit → MS, no owner
const I_SS = uuid(44); // Revit → MS through Rivets, owner Rivets, claimed
const I_IPAAS = uuid(45); // Revit → MS, kind iPaaS, no connector, owner Autodesk

const DO = uuid(60);
const CLAIM_DIRECT = uuid(70);
const CLAIM_PROCORE = uuid(71);
const CLAIM_SS = uuid(72);
const CLAIM_RIVETS = uuid(73);

const NOW = '2026-12-08T00:00:00.000Z';

let t: TestDb;

beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(vendors).values([
    { id: V_PROCORE, slug: 'procore', companyName: 'Procore Technologies' },
    { id: V_RIVETS, slug: 'rivets', companyName: 'Rivets Sync' },
    { id: V_SAGE, slug: 'sage', companyName: 'Sage' },
    { id: V_AUTODESK, slug: 'autodesk', companyName: 'Autodesk' },
    { id: V_BENTLEY, slug: 'bentley', companyName: 'Bentley' },
    { id: V_ZAPIER, slug: 'zapier', companyName: 'Zapier' },
    { id: V_OUTSIDER, slug: 'outsider', companyName: 'Outsider' },
  ]);
  const promoted = { promotionStatus: 'promoted' } as const;
  await t.db.insert(products).values([
    { id: P_PROCORE, slug: 'procore', name: 'Procore', ...promoted },
    { id: P_PPF, slug: 'procore-pf', name: 'Procore Project Financials', ...promoted },
    { id: P_QUALITY, slug: 'procore-quality', name: 'Procore Quality', ...promoted },
    {
      id: P_RIVETS,
      slug: 'rivets-sync',
      name: 'Rivets Sync',
      productRole: 'connector',
      connectorKind: 'sync_service',
      ...promoted,
    },
    { id: P_SAGE, slug: 'sage-300', name: 'Sage 300', ...promoted },
    { id: P_REVIT, slug: 'revit', name: 'Revit', ...promoted },
    { id: P_ACC, slug: 'acc', name: 'ACC', ...promoted },
    { id: P_MS, slug: 'microstation', name: 'MicroStation', ...promoted },
    {
      id: P_ZAPIER,
      slug: 'zapier',
      name: 'Zapier',
      productRole: 'connector',
      connectorKind: 'integration_platform',
      ...promoted,
    },
    { id: P_HIDDEN, slug: 'hidden', name: 'Hidden', hiddenAt: NOW, ...promoted },
    { id: P_PENDING, slug: 'pending', name: 'Pending' },
    { id: P_OUT, slug: 'outside', name: 'Outside', ...promoted },
  ]);
  await t.db.insert(productVendors).values([
    { productId: P_PROCORE, vendorId: V_PROCORE },
    { productId: P_PPF, vendorId: V_PROCORE },
    { productId: P_QUALITY, vendorId: V_PROCORE },
    { productId: P_RIVETS, vendorId: V_RIVETS },
    { productId: P_SAGE, vendorId: V_SAGE },
    { productId: P_REVIT, vendorId: V_AUTODESK },
    { productId: P_ACC, vendorId: V_AUTODESK },
    { productId: P_MS, vendorId: V_BENTLEY },
    { productId: P_HIDDEN, vendorId: V_AUTODESK },
    { productId: P_PENDING, vendorId: V_AUTODESK },
    { productId: P_ZAPIER, vendorId: V_ZAPIER },
    { productId: P_OUT, vendorId: V_OUTSIDER },
  ]);
  await t.db.insert(productExtensions).values([
    { productId: P_PPF, hostProductId: P_PROCORE, kind: 'module' },
    { productId: P_QUALITY, hostProductId: P_PROCORE, kind: 'module' },
  ]);
  await t.db.insert(connectorEvidencedPairs).values([
    {
      id: E_RIVETS,
      connectorProductId: P_RIVETS,
      productAId: P_PPF,
      productBId: P_SAGE,
      name: 'Rivets Sync: Procore Project Financials and Sage 300',
      direction: 'a_to_b',
      builtByVendorId: V_RIVETS,
      claimedAt: NOW,
    },
    {
      id: E_ZAPIER,
      connectorProductId: P_ZAPIER,
      productAId: P_REVIT,
      productBId: P_MS,
      builtByVendorId: V_ZAPIER,
      claimedAt: NOW,
    },
  ]);
  const revitToMs = { sourceProductId: P_REVIT, targetProductId: P_MS } as const;
  await t.db.insert(integrations).values([
    {
      id: I_DIRECT,
      ...revitToMs,
      name: 'Revit to MicroStation',
      mechanismKind: 'native',
      builtByVendorId: V_AUTODESK,
      claimedAt: NOW,
    },
    {
      id: I_PROCORE,
      sourceProductId: P_PPF,
      targetProductId: P_REVIT,
      mechanismKind: 'api',
      builtByVendorId: V_PROCORE,
      claimedAt: NOW,
    },
    { id: I_UNCLAIMED_MINE, ...revitToMs, mechanismKind: 'api', builtByVendorId: V_AUTODESK },
    { id: I_NO_OWNER, ...revitToMs, mechanismKind: 'marketplace-app' },
    {
      id: I_SS,
      ...revitToMs,
      mechanismKind: 'iPaaS',
      poweredByProductId: P_RIVETS,
      builtByVendorId: V_RIVETS,
      claimedAt: NOW,
    },
    { id: I_IPAAS, ...revitToMs, mechanismKind: 'iPaaS', builtByVendorId: V_AUTODESK },
  ]);
  await t.db.insert(taxonomyDataObjects).values({
    id: DO,
    slug: 'invoices',
    name: 'Invoices',
    displayOrder: 1,
  });
  await t.db.insert(claims).values([
    { id: CLAIM_DIRECT, integrationId: I_DIRECT, dataObjectId: DO, direction: 'a_to_b' },
    { id: CLAIM_PROCORE, integrationId: I_PROCORE, dataObjectId: DO, direction: 'a_to_b' },
    { id: CLAIM_SS, integrationId: I_SS, dataObjectId: DO, direction: 'a_to_b' },
    {
      id: CLAIM_RIVETS,
      connectorEvidencedPairId: E_RIVETS,
      dataObjectId: DO,
      direction: 'a_to_b',
    },
  ]);
});
afterEach(() => t.dispose());

const vendor = (vendorId: string): IntegrationMoveCaller => ({ kind: 'vendor', vendorId });
const admin: IntegrationMoveCaller = { kind: 'admin' };
const move = (fromProductId: string, toProductId: string) => ({ fromProductId, toProductId });

async function confirmBy(claimId: string, vendorId: string, source = 'vendor_b'): Promise<void> {
  await t.db.insert(attestations).values({ claimId, source, attestedByVendorId: vendorId });
}

async function contestBy(
  anchor: { integrationId: string } | { evidencedPairId: string },
  vendorId: string,
  ownerVendorId: string,
): Promise<void> {
  await t.db.insert(integrationFieldChallenges).values({
    ...anchor,
    field: 'name',
    proposedValue: 'Another name',
    reason: 'The listing says so.',
    submitterVendorId: vendorId,
    routedTo: 'owner',
    ownerVendorId,
    status: 'open',
  });
}

async function reportBy(
  anchor: { integrationId: string } | { evidencedPairId: string },
  vendorId: string,
  ownerVendorId: string,
): Promise<void> {
  await t.db.insert(syncServicePairContests).values({
    ...anchor,
    kind: 'existence',
    reason: 'We do not support this.',
    submitterVendorId: vendorId,
    routedTo: 'owner',
    ownerVendorId,
    status: 'open',
  });
}

async function refusal(promise: Promise<unknown>): Promise<number> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error.status;
    throw error;
  }
  return 200;
}

// ─── The lane table, row by row ─────────────────────────────────────────────

describe('decideMoveLane — §4.9.4 in table order', () => {
  const clear: MoveLaneInput = {
    retired: false,
    vetoed: false,
    destinationVetoed: false,
    duplicateCount: 0,
    delivery: 'direct',
    callerRole: 'owner',
    sameCompany: true,
    inFamily: false,
    otherConfirmationCount: 0,
    leavingStatementCount: 0,
    leavingRequestCount: 0,
  };

  it.each([
    [{ retired: true, vetoed: true }, 5, 'retired'],
    [{ vetoed: true, destinationVetoed: true }, 5, 'vetoed'],
    [{ destinationVetoed: true, duplicateCount: 1 }, 5, 'destination_vetoed'],
    [{ duplicateCount: 2, delivery: 'other_connector' }, 5, 'duplicate'],
    [{ delivery: 'other_connector', callerRole: 'endpoint' }, 4, 'connector_delivered'],
    [{ callerRole: 'endpoint', sameCompany: false, leavingStatementCount: 1 }, 4, 'not_owner'],
    [
      { sameCompany: false, leavingStatementCount: 1, otherConfirmationCount: 1 },
      3,
      'company_change',
    ],
    [{ otherConfirmationCount: 1 }, 2, 'items_cleared'],
    [{ delivery: 'sync_service', sameCompany: false, leavingRequestCount: 1 }, 2, 'items_cleared'],
    [{}, 1, null],
  ] as const)('%o → lane %i, %s', (over, lane, reason) => {
    expect(decideMoveLane({ ...clear, ...over })).toEqual({ lane, reason });
  });

  it('an in-family move with confirmations is lane 1', () => {
    expect(decideMoveLane({ ...clear, otherConfirmationCount: 3, inFamily: true })).toEqual({
      lane: 1,
      reason: null,
    });
  });

  it('a change of company with nothing attached is lane 1', () => {
    expect(decideMoveLane({ ...clear, sameCompany: false })).toEqual({ lane: 1, reason: null });
  });

  it('a Sync Service row never reaches lane 3', () => {
    expect(
      decideMoveLane({
        ...clear,
        delivery: 'sync_service',
        sameCompany: false,
        leavingStatementCount: 2,
      }),
    ).toEqual({ lane: 1, reason: null });
  });

  it('AECi as caller skips not_owner and company_change, and keeps every other test', () => {
    const aeci = { ...clear, callerRole: 'aeci' } as const;
    expect(decideMoveLane({ ...aeci, sameCompany: false, leavingStatementCount: 1 })).toEqual({
      lane: 1,
      reason: null,
    });
    expect(decideMoveLane({ ...aeci, delivery: 'other_connector' })).toEqual({
      lane: 4,
      reason: 'connector_delivered',
    });
    expect(decideMoveLane({ ...aeci, retired: true })).toEqual({ lane: 5, reason: 'retired' });
  });
});

// ─── The facts on real rows ─────────────────────────────────────────────────

describe('checkIntegrationMove — the Rivets Sync case (§4.9.4)', () => {
  it('a Sync Service owner holding neither product moves a module pair to its platform: lane 1', async () => {
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_RIVETS),
      E_RIVETS,
      move(P_PPF, P_PROCORE),
    );
    expect(check.lane).toBe(1);
    expect(check.reason).toBeNull();
    expect(check.callerRole).toBe('owner');
    expect(check.delivery).toBe('sync_service');
    expect(check.row.anchor).toBe('evidenced_pair');
    expect(check.move).toMatchObject({
      sameCompany: true,
      inFamily: true,
      duplicates: [],
      destinationVetoed: false,
      frameReversed: false,
      newProductAId: P_PROCORE,
      newProductBId: P_SAGE,
      leavingVendorIds: [],
    });
    expect(check.dataFlowCount).toBe(1);
    expect(check.otherConfirmations).toEqual([]);
    expect(check.outcome).toEqual({
      kept: [
        { item: 'record', count: null },
        { item: 'data_flows', count: 1 },
      ],
      cleared: [],
      rekeyed: [{ item: 'pair_address', count: null }],
    });
  });

  it('the outcome names the module page "Through" note when the module holds a flow’s data (AECI-2453)', async () => {
    await t.db.insert(productDataObjects).values({ productId: P_PPF, dataObjectId: DO });
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_RIVETS),
      E_RIVETS,
      move(P_PPF, P_PROCORE),
    );
    expect(check.move?.moduleThrough).toEqual({
      module: { id: P_PPF, name: 'Procore Project Financials', slug: 'procore-pf' },
      platform: { id: P_PROCORE, name: 'Procore', slug: 'procore' },
    });
    expect(toMoveCheckResponse(check).status.module_through).toEqual(check.move?.moduleThrough);
  });

  it('no "Through" note when the data is the platform’s too, or the move is to a sibling', async () => {
    await t.db.insert(productDataObjects).values([
      { productId: P_PPF, dataObjectId: DO },
      { productId: P_PROCORE, dataObjectId: DO },
    ]);
    const toPlatform = await checkIntegrationMove(
      t.db,
      vendor(V_RIVETS),
      E_RIVETS,
      move(P_PPF, P_PROCORE),
    );
    expect(toPlatform.move?.moduleThrough).toBeNull();
    const toSibling = await checkIntegrationMove(
      t.db,
      vendor(V_RIVETS),
      E_RIVETS,
      move(P_PPF, P_QUALITY),
    );
    expect(toSibling.move?.moduleThrough).toBeNull();
    expect(toMoveCheckResponse(toSibling).status.module_through).toBeNull();
  });

  it('two modules of one platform are one family', async () => {
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_RIVETS),
      E_RIVETS,
      move(P_PPF, P_QUALITY),
    );
    expect(check.move?.inFamily).toBe(true);
    expect(check.lane).toBe(1);
  });
});

describe('checkIntegrationMove — the stops (lane 5)', () => {
  it('retired', async () => {
    await t.db.update(integrations).set({ retiredAt: NOW, vetoedAt: NOW });
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_AUTODESK),
      I_DIRECT,
      move(P_REVIT, P_ACC),
    );
    expect([check.lane, check.reason, check.retired]).toEqual([5, 'retired', true]);
  });

  it('vetoed', async () => {
    await t.db.update(connectorEvidencedPairs).set({ vetoedAt: NOW });
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_RIVETS),
      E_RIVETS,
      move(P_PPF, P_PROCORE),
    );
    expect([check.lane, check.reason, check.vetoed]).toEqual([5, 'vetoed', true]);
  });

  it('destination_vetoed: a removal in force on the new pair key, on either table', async () => {
    await t.db.insert(syncServicePairVetoes).values([
      {
        connectorProductId: P_RIVETS,
        productAId: P_PROCORE,
        productBId: P_SAGE,
        vendorId: V_SAGE,
        reason: 'Not supported',
        filedAt: NOW,
      },
      {
        connectorProductId: P_RIVETS,
        productAId: P_SAGE,
        productBId: P_REVIT,
        vendorId: V_SAGE,
        reason: 'Not supported',
        filedAt: NOW,
      },
    ]);
    const pair = await checkIntegrationMove(
      t.db,
      vendor(V_RIVETS),
      E_RIVETS,
      move(P_PPF, P_PROCORE),
    );
    expect([pair.lane, pair.reason]).toEqual([5, 'destination_vetoed']);
    expect(pair.move?.duplicates).toEqual([]);

    const row = await checkIntegrationMove(t.db, vendor(V_RIVETS), I_SS, move(P_MS, P_SAGE));
    expect([row.lane, row.reason]).toEqual([5, 'destination_vetoed']);
  });

  it('a removal that has ended does not stop the move', async () => {
    await t.db.insert(syncServicePairVetoes).values({
      connectorProductId: P_RIVETS,
      productAId: P_PROCORE,
      productBId: P_SAGE,
      vendorId: V_SAGE,
      reason: 'Not supported',
      filedAt: NOW,
      endedAt: NOW,
      endedHow: 'withdrawn',
    });
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_RIVETS),
      E_RIVETS,
      move(P_PPF, P_PROCORE),
    );
    expect(check.lane).toBe(1);
  });

  it('duplicate on a direct row: findPossibleDuplicates on the new pair, less this row', async () => {
    await t.db.insert(integrations).values({
      id: uuid(46),
      sourceProductId: P_SAGE,
      targetProductId: P_REVIT,
      mechanismKind: 'api',
      retiredAt: NOW,
    });
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_AUTODESK),
      I_DIRECT,
      move(P_MS, P_SAGE),
    );
    expect([check.lane, check.reason]).toEqual([5, 'duplicate']);
    expect(check.move?.duplicates).toEqual([
      { id: uuid(46), anchor: 'integration', claimed: false, retired: true, retired_by: 'owner' },
    ]);
  });

  it('a strong match is the owner rule: another owner’s row on the new pair is not a duplicate', async () => {
    await t.db.insert(integrations).values({
      id: uuid(46),
      sourceProductId: P_REVIT,
      targetProductId: P_SAGE,
      mechanismKind: 'api',
      builtByVendorId: V_SAGE,
    });
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_AUTODESK),
      I_DIRECT,
      move(P_MS, P_SAGE),
    );
    expect(check.move?.duplicates).toEqual([]);
  });

  it('duplicate on a Sync Service row: findSyncServicePairBlock on the new key', async () => {
    await t.db.insert(connectorEvidencedPairs).values({
      id: uuid(32),
      connectorProductId: P_RIVETS,
      productAId: P_PROCORE,
      productBId: P_SAGE,
    });
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_RIVETS),
      E_RIVETS,
      move(P_PPF, P_PROCORE),
    );
    expect([check.lane, check.reason]).toEqual([5, 'duplicate']);
    expect(check.move?.duplicates).toEqual([
      { id: uuid(32), anchor: 'evidenced_pair', claimed: false, retired: false, retired_by: null },
    ]);
  });
});

describe('checkIntegrationMove — ask AECi (lane 4)', () => {
  it('connector_delivered: an Integration platform’s pair', async () => {
    const check = await checkIntegrationMove(t.db, vendor(V_ZAPIER), E_ZAPIER, move(P_MS, P_SAGE));
    expect(check.delivery).toBe('other_connector');
    expect([check.lane, check.reason]).toEqual([4, 'connector_delivered']);
  });

  it('connector_delivered: an `integrations` row of kind iPaaS with no connector', async () => {
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_AUTODESK),
      I_IPAAS,
      move(P_REVIT, P_ACC),
    );
    expect(check.delivery).toBe('other_connector');
    expect([check.lane, check.reason]).toEqual([4, 'connector_delivered']);
  });

  it('not_owner: an endpoint vendor that is not the owner', async () => {
    const check = await checkIntegrationMove(t.db, vendor(V_BENTLEY), I_DIRECT, move(P_MS, P_SAGE));
    expect(check.callerRole).toBe('endpoint');
    expect([check.lane, check.reason]).toEqual([4, 'not_owner']);
  });

  it('not_owner: an endpoint vendor of a Sync Service pair', async () => {
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_SAGE),
      E_RIVETS,
      move(P_PPF, P_PROCORE),
    );
    expect([check.lane, check.reason]).toEqual([4, 'not_owner']);
  });

  it('not_owner: an unclaimed row with no owner on file', async () => {
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_AUTODESK),
      I_NO_OWNER,
      move(P_REVIT, P_ACC),
    );
    expect(check.owner).toBeNull();
    expect(check.claimAndMove).toBe(false);
    expect([check.lane, check.reason]).toEqual([4, 'not_owner']);
  });
});

describe('checkIntegrationMove — company change, items cleared, clear', () => {
  it('company_change (lane 3): a direct row whose leaving company confirmed a flow', async () => {
    await confirmBy(CLAIM_DIRECT, V_BENTLEY);
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_AUTODESK),
      I_DIRECT,
      move(P_MS, P_SAGE),
    );
    expect(check.move).toMatchObject({ sameCompany: false, leavingVendorIds: [V_BENTLEY] });
    expect([check.lane, check.reason]).toEqual([3, 'company_change']);
  });

  it('company_change: an open contest the leaving company filed', async () => {
    await contestBy({ integrationId: I_DIRECT }, V_BENTLEY, V_AUTODESK);
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_AUTODESK),
      I_DIRECT,
      move(P_MS, P_SAGE),
    );
    expect([check.lane, check.reason]).toEqual([3, 'company_change']);
  });

  it('company_change: an open thread with the leaving company', async () => {
    await t.db
      .insert(claimThreads)
      .values({ claimId: CLAIM_DIRECT, vendorAId: V_AUTODESK, vendorBId: V_BENTLEY });
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_AUTODESK),
      I_DIRECT,
      move(P_MS, P_SAGE),
    );
    expect(check.openThreads).toHaveLength(1);
    expect([check.lane, check.reason]).toEqual([3, 'company_change']);
  });

  it('a change of company with nothing attached is lane 1', async () => {
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_AUTODESK),
      I_DIRECT,
      move(P_MS, P_SAGE),
    );
    expect(check.move?.sameCompany).toBe(false);
    expect([check.lane, check.reason]).toEqual([1, null]);
  });

  it('items_cleared (lane 2): same company, not in family, another vendor confirmed', async () => {
    await confirmBy(CLAIM_DIRECT, V_BENTLEY);
    await confirmBy(CLAIM_DIRECT, V_AUTODESK, 'vendor_a');
    await t.db.insert(integrationVendorLinks).values([
      { integrationId: I_DIRECT, productId: P_REVIT, kind: 'docs', url: 'https://a.test/d' },
      { integrationId: I_DIRECT, productId: P_MS, kind: 'docs', url: 'https://b.test/d' },
    ]);
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_AUTODESK),
      I_DIRECT,
      move(P_REVIT, P_ACC),
    );
    expect(check.move).toMatchObject({ sameCompany: true, inFamily: false });
    expect([check.lane, check.reason]).toEqual([2, 'items_cleared']);
    expect(check.outcome).toEqual({
      kept: [
        { item: 'record', count: null },
        { item: 'data_flows', count: 1 },
        { item: 'owner_confirmations', count: 1 },
        { item: 'unchanged_side_links', count: 1 },
        { item: 'hides_and_locks', count: null },
      ],
      cleared: [{ item: 'other_confirmations', count: 1 }],
      rekeyed: [
        { item: 'changed_side_links', count: 1 },
        { item: 'pair_address', count: null },
      ],
    });
  });

  it('an in-family move with another vendor’s confirmations is lane 1, and they stay', async () => {
    await confirmBy(CLAIM_PROCORE, V_AUTODESK);
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_PROCORE),
      I_PROCORE,
      move(P_PPF, P_PROCORE),
    );
    expect(check.move).toMatchObject({ sameCompany: true, inFamily: true });
    expect([check.lane, check.reason]).toEqual([1, null]);
    expect(check.outcome?.kept).toContainEqual({ item: 'other_confirmations', count: 1 });
    expect(check.outcome?.cleared).toEqual([]);
  });

  // Ruling 9 (§4.9.1, ruled 2026-12-09): in family, confirmations stay on a change of
  // company too. Sage also holds the module, so moving off it to the platform changes
  // the company. Only the AECi move reaches it: lane 3 stops the owner first.
  it('an in-family change of company keeps every confirmation, the leaving company’s too', async () => {
    await t.db.insert(productVendors).values({ productId: P_PPF, vendorId: V_SAGE });
    await confirmBy(CLAIM_PROCORE, V_SAGE, 'vendor_a');
    await confirmBy(CLAIM_PROCORE, V_AUTODESK);
    const check = await checkIntegrationMove(t.db, admin, I_PROCORE, move(P_PPF, P_PROCORE));
    expect(check.move).toMatchObject({ sameCompany: false, inFamily: true });
    expect(check.move?.leavingVendorIds).toEqual([V_SAGE]);
    // Nothing is cleared, so the AECi caller lands in lane 1.
    expect(check.lane).toBe(1);
    expect(check.outcome?.kept).toContainEqual({ item: 'other_confirmations', count: 2 });
    expect(check.outcome?.cleared).not.toContainEqual(
      expect.objectContaining({ item: 'other_confirmations' }),
    );

    const batch = buildMoveBatch(t.db, {
      check,
      actor: { actorId: null, actorType: 'system' },
      source: 'admin',
      now: NOW,
      connectorHolderVendorId: null,
      ownerStamps: false,
      metadata: {},
      stampEntry: (entry) => entry,
      aeci: true,
    });
    expect(batch.retractedConfirmationIds).toEqual([]);
    expect(batch.audits.map((a) => a.action)).not.toContain('attestation.retracted');
  });

  it('items_cleared on a Sync Service row: a change of company with a report the leaving company filed', async () => {
    await reportBy({ integrationId: I_SS }, V_BENTLEY, V_RIVETS);
    await contestBy({ integrationId: I_SS }, V_AUTODESK, V_RIVETS);
    const check = await checkIntegrationMove(t.db, vendor(V_RIVETS), I_SS, move(P_MS, P_SAGE));
    expect(check.delivery).toBe('sync_service');
    expect(check.row.anchor).toBe('integration');
    expect([check.lane, check.reason]).toEqual([2, 'items_cleared']);
    expect(check.outcome).toEqual({
      kept: [
        { item: 'record', count: null },
        { item: 'data_flows', count: 1 },
        { item: 'open_contests', count: 1 },
      ],
      cleared: [{ item: 'open_reports', count: 1 }],
      rekeyed: [{ item: 'pair_address', count: null }],
    });
  });

  it('a Sync Service row: other vendors’ confirmations always count zero', async () => {
    await confirmBy(CLAIM_SS, V_BENTLEY);
    const check = await checkIntegrationMove(t.db, vendor(V_RIVETS), I_SS, move(P_MS, P_ACC));
    expect(check.otherConfirmations).toEqual([]);
    expect(toMoveCheckResponse(check).status.other_confirmations).toBe(0);
  });

  it('a Sync Service row with a same-company move keeps its reports', async () => {
    await reportBy({ evidencedPairId: E_RIVETS }, V_SAGE, V_RIVETS);
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_RIVETS),
      E_RIVETS,
      move(P_PPF, P_PROCORE),
    );
    expect([check.lane, check.reason]).toEqual([1, null]);
    expect(check.outcome?.kept).toContainEqual({ item: 'open_reports', count: 1 });
  });

  it('claim and move: an unclaimed row whose owner on file is the caller follows the table', async () => {
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_AUTODESK),
      I_UNCLAIMED_MINE,
      move(P_REVIT, P_ACC),
    );
    expect(check.claimed).toBe(false);
    expect(check.claimAndMove).toBe(true);
    expect([check.lane, check.reason]).toEqual([1, null]);
  });
});

describe('checkIntegrationMove — the frame', () => {
  it('a pair whose new product sorts past the unchanged one reverses A and B', async () => {
    // Sage (b) → Procore: the new pair is (Procore, PPF), so PPF moves from A to B.
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_RIVETS),
      E_RIVETS,
      move(P_SAGE, P_PROCORE),
    );
    expect(check.move).toMatchObject({
      changedSlot: 'b',
      frameReversed: true,
      newProductAId: P_PROCORE,
      newProductBId: P_PPF,
      sameCompany: false,
      leavingVendorIds: [V_SAGE],
    });
  });

  it('an `integrations` row keeps the side in its slot and never reverses', async () => {
    const check = await checkIntegrationMove(
      t.db,
      vendor(V_AUTODESK),
      I_DIRECT,
      move(P_REVIT, P_ACC),
    );
    expect(check.move).toMatchObject({
      changedSlot: 'a',
      frameReversed: false,
      newProductAId: P_ACC,
      newProductBId: P_MS,
    });
  });
});

describe('checkIntegrationMove — AECi as caller (§4.9.9)', () => {
  it('passes company_change, and the outcome clears the leaving company’s statements', async () => {
    await confirmBy(CLAIM_DIRECT, V_BENTLEY);
    await contestBy({ integrationId: I_DIRECT }, V_BENTLEY, V_AUTODESK);
    await t.db
      .insert(claimThreads)
      .values({ claimId: CLAIM_DIRECT, vendorAId: V_AUTODESK, vendorBId: V_BENTLEY });
    await t.db
      .insert(integrationVendorLinks)
      .values({ integrationId: I_DIRECT, productId: P_MS, kind: 'listing', url: 'https://b.test' });
    const check = await checkIntegrationMove(t.db, admin, I_DIRECT, move(P_MS, P_SAGE));
    expect(check.callerRole).toBe('aeci');
    expect([check.lane, check.reason]).toEqual([2, 'items_cleared']);
    expect(check.outcome?.cleared).toEqual([
      { item: 'other_confirmations', count: 1 },
      { item: 'open_contests', count: 1 },
      { item: 'open_threads', count: 1 },
      { item: 'changed_side_links', count: 1 },
    ]);
  });

  it('reads a row with no holder check', async () => {
    const check = await checkIntegrationMove(t.db, admin, E_ZAPIER, null);
    expect(check.callerRole).toBe('aeci');
  });
});

describe('checkIntegrationMove — the row’s facts with no move named', () => {
  it('answers the facts only, with lane, reason, outcome and the move null', async () => {
    const check = await checkIntegrationMove(t.db, vendor(V_RIVETS), E_RIVETS, null);
    expect(check.move).toBeNull();
    expect([check.lane, check.reason, check.outcome]).toEqual([null, null, null]);
    const wire = toMoveCheckResponse(check);
    expect(wire.status).toMatchObject({
      anchor: 'evidenced_pair',
      delivery: 'sync_service',
      caller_role: 'owner',
      products: {
        a: { id: P_PPF, name: 'Procore Project Financials', slug: 'procore-pf' },
        b: { id: P_SAGE, name: 'Sage 300', slug: 'sage-300' },
      },
      connector: { id: P_RIVETS, name: 'Rivets Sync', slug: 'rivets-sync' },
      owner: { id: V_RIVETS, name: 'Rivets Sync' },
      claimed: true,
      data_flows: 1,
      promote_writable: false,
      same_company: null,
      duplicates: null,
      frame_reversed: null,
    });
  });

  it('promote_writable: an unclaimed AECi row with no owned company is still promote’s', async () => {
    const check = await checkIntegrationMove(t.db, admin, I_NO_OWNER, null);
    expect(check.promoteWritable).toBe(true);
    await t.db.update(vendors).set({ ownedAt: NOW });
    expect((await checkIntegrationMove(t.db, admin, I_NO_OWNER, null)).promoteWritable).toBe(false);
  });
});

describe('checkIntegrationMove — refusals (§4.9.6)', () => {
  it('404: unknown id, and a row the caller neither owns nor has an endpoint on', async () => {
    expect(await refusal(checkIntegrationMove(t.db, vendor(V_AUTODESK), uuid(999), null))).toBe(
      404,
    );
    expect(await refusal(checkIntegrationMove(t.db, vendor(V_OUTSIDER), I_DIRECT, null))).toBe(404);
    // The connector's vendor that is not the owner holds no endpoint.
    expect(await refusal(checkIntegrationMove(t.db, vendor(V_RIVETS), I_DIRECT, null))).toBe(404);
  });

  it('404: a from product that is not an endpoint', async () => {
    expect(
      await refusal(checkIntegrationMove(t.db, vendor(V_AUTODESK), I_DIRECT, move(P_ACC, P_SAGE))),
    ).toBe(404);
  });

  it('404: a new product that is unknown, not promoted or hidden', async () => {
    for (const to of [uuid(998), P_PENDING, P_HIDDEN]) {
      expect(
        await refusal(checkIntegrationMove(t.db, vendor(V_AUTODESK), I_DIRECT, move(P_MS, to))),
      ).toBe(404);
    }
  });

  it('404: an endpoint owner changing its own side to a product it does not hold', async () => {
    expect(
      await refusal(
        checkIntegrationMove(t.db, vendor(V_AUTODESK), I_DIRECT, move(P_REVIT, P_SAGE)),
      ),
    ).toBe(404);
    // The other side may go to any listed product.
    expect(
      await refusal(checkIntegrationMove(t.db, vendor(V_AUTODESK), I_DIRECT, move(P_MS, P_SAGE))),
    ).toBe(200);
    // A Sync Service owner holds neither side and may change either.
    expect(
      await refusal(checkIntegrationMove(t.db, vendor(V_RIVETS), I_SS, move(P_REVIT, P_SAGE))),
    ).toBe(200);
  });

  it('400: a new product equal to either endpoint or to the connector', async () => {
    expect(
      await refusal(checkIntegrationMove(t.db, vendor(V_AUTODESK), I_DIRECT, move(P_MS, P_REVIT))),
    ).toBe(400);
    expect(
      await refusal(checkIntegrationMove(t.db, vendor(V_AUTODESK), I_DIRECT, move(P_MS, P_MS))),
    ).toBe(400);
    expect(
      await refusal(checkIntegrationMove(t.db, vendor(V_RIVETS), E_RIVETS, move(P_PPF, P_RIVETS))),
    ).toBe(400);
  });
});
