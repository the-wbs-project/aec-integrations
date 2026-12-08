/**
 * AECI-2453 — the "Change product" wizard's pure rules
 * (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.10, §6.17.12).
 *
 * A `.component.spec.ts` only so it runs under `ng test`, where `$localize` is
 * initialised. Nothing here needs a TestBed.
 */
import { HttpErrorResponse } from '@angular/common/http';
import { describe, expect, it } from 'vitest';

import type {
  IntegrationMoveCheckResponse,
  IntegrationMoveStatus,
  OwnedIntegration,
  VendorIntegration,
} from '@aeci/shared';

import { INTEGRATION_OWNED_CLAIMED, INTEGRATION_PROCORE_DETAIL } from '../vendor-fixtures';

import {
  moveAnotherTargets,
  moveBeforeAfter,
  moveCheckFromError,
  movedContextSlug,
  moveOutcomeLists,
  moveRefusalNotice,
  moveStatusLines,
  moveStop,
  moveThroughNote,
} from './integration-move-model';

const A = { id: 'prod-a', name: 'Summit Coordination', slug: 'summit-coordination' };
const B = { id: 'prod-b', name: 'Trimble Connect', slug: 'trimble-connect' };
const TO = { id: 'prod-to', name: 'Summit Platform', slug: 'summit-platform' };

function check(
  over: Partial<Omit<IntegrationMoveCheckResponse, 'status'>> & {
    status?: Partial<IntegrationMoveStatus>;
  } = {},
): IntegrationMoveCheckResponse {
  const { status, ...rest } = over;
  return {
    lane: 1,
    reason: null,
    outcome: {
      kept: [
        { item: 'record', count: null },
        { item: 'data_flows', count: 3 },
      ],
      cleared: [],
      rekeyed: [{ item: 'pair_address', count: null }],
    },
    ...rest,
    status: {
      anchor: 'integration',
      delivery: 'direct',
      caller_role: 'owner',
      products: { a: A, b: B },
      connector: null,
      owner: { id: 'v-1', name: 'Summit Software' },
      claimed: true,
      claim_and_move: false,
      retired: false,
      vetoed: false,
      data_flows: 3,
      other_confirmations: 0,
      open_contests: 0,
      open_reports: 0,
      open_threads: 0,
      promote_writable: false,
      from_product_id: A.id,
      to_product_id: TO.id,
      to_product: TO,
      same_company: true,
      in_family: false,
      changed_side_links: 0,
      duplicates: [],
      destination_vetoed: false,
      frame_reversed: false,
      module_through: null,
      ...status,
    },
  };
}

describe('moveOutcomeLists', () => {
  it('lane 1: lists what stays, and leaves the page address to its own line', () => {
    const lists = moveOutcomeLists(check());
    expect(lists.stays).toEqual(['The integration and all its details', '3 rows of data']);
    expect(lists.cleared).toEqual([]);
    expect(lists.moves).toEqual([]);
  });

  it('lane 2: lists the answers the move clears', () => {
    const lists = moveOutcomeLists(
      check({
        lane: 2,
        reason: 'items_cleared',
        outcome: {
          kept: [{ item: 'record', count: null }],
          cleared: [{ item: 'other_confirmations', count: 2 }],
          rekeyed: [{ item: 'unchanged_side_links', count: 1 }],
        },
      }),
    );
    expect(lists.cleared).toEqual(['2 answers other companies confirmed']);
    expect(lists.moves).toEqual(['1 link for Trimble Connect']);
  });

  it('is empty when the read names no move', () => {
    expect(moveOutcomeLists(check({ lane: null, outcome: null }))).toEqual({
      stays: [],
      cleared: [],
      moves: [],
    });
  });
});

describe('moveStop', () => {
  it('is null on lanes 1 and 2', () => {
    expect(moveStop(check())).toBeNull();
    expect(moveStop(check({ lane: 2, reason: 'items_cleared' }))).toBeNull();
  });

  it('lane 5 retired points at Restore', () => {
    expect(moveStop(check({ lane: 5, reason: 'retired' }))?.kind).toBe('restore');
  });

  it('lane 5 duplicate links the integration already listed', () => {
    const stop = moveStop(
      check({
        lane: 5,
        reason: 'duplicate',
        status: {
          duplicates: [
            { id: 'x', anchor: 'integration', claimed: true, retired: false, retired_by: null },
          ],
        },
      }),
    );
    expect(stop?.kind).toBe('duplicate');
    expect(stop?.href).toBe('/products/trimble-connect/integrations/summit-platform');
  });

  it('lane 5 removal names the removal and offers no link', () => {
    const stop = moveStop(check({ lane: 5, reason: 'vetoed' }));
    expect(stop).toMatchObject({ kind: 'removal', href: null });
  });

  it('lanes 3 and 4 end in one sentence to email support', () => {
    for (const reason of ['company_change', 'connector_delivered', 'not_owner'] as const) {
      const stop = moveStop(check({ lane: reason === 'company_change' ? 3 : 4, reason }));
      expect(stop?.kind).toBe('support');
      expect(stop?.text).toContain('support@aecintegrations.com');
      expect(stop?.text).not.toMatch(/Report wrong product/i);
    }
  });
});

describe('plain words (§6.17.8)', () => {
  it('no status line or stop uses the banned terms', () => {
    const reads = [
      check({ status: { claim_and_move: true, claimed: false, other_confirmations: 2 } }),
      check({ lane: 5, reason: 'destination_vetoed', status: { destination_vetoed: true } }),
      check({ status: { delivery: 'sync_service', connector: TO, in_family: true } }),
    ];
    const text = reads
      .flatMap((r) => [
        ...moveStatusLines(r).flatMap((l) => [l.term, l.detail]),
        moveStop(r)?.text ?? '',
      ])
      .join(' ');
    expect(text).not.toMatch(/attestation|\blane\b|\bclaim|pair key|endpoint/i);
  });
});

describe('moveThroughNote', () => {
  it('is null when the read has no note', () => {
    expect(moveThroughNote(check())).toBeNull();
  });

  it('names the module and platform', () => {
    const note = moveThroughNote(
      check({ status: { module_through: { module: A, platform: TO } } }),
    );
    expect(note).toContain('Through Summit Platform');
    expect(note).toContain('Summit Coordination');
  });
});

describe('moveBeforeAfter', () => {
  it('puts the new product in the changed side', () => {
    expect(moveBeforeAfter(check())).toEqual({
      before: 'Summit Coordination and Trimble Connect',
      after: 'Summit Platform and Trimble Connect',
    });
    expect(moveBeforeAfter(check({ status: { from_product_id: B.id } })).after).toBe(
      'Summit Coordination and Summit Platform',
    );
  });
});

describe('moveCheckFromError (a refused save re-renders step 3)', () => {
  it('reads the check from the error details', () => {
    const body = check({ lane: 2, reason: 'items_cleared' });
    const err = new HttpErrorResponse({
      status: 409,
      error: { error: { code: 'INTEGRATION_MOVE_OUTCOME_CHANGED', details: body } },
    });
    const read = moveCheckFromError(err);
    expect(read.code).toBe('INTEGRATION_MOVE_OUTCOME_CHANGED');
    expect(read.check?.lane).toBe(2);
    expect(moveRefusalNotice(read.code)).toContain('Something changed');
  });

  it('returns no check for an error with no details', () => {
    const err = new HttpErrorResponse({
      status: 409,
      error: { error: { code: 'INTEGRATION_MOVE_FRAME_CONFLICT' } },
    });
    expect(moveCheckFromError(err)).toMatchObject({
      check: null,
      code: 'INTEGRATION_MOVE_FRAME_CONFLICT',
    });
    expect(moveCheckFromError(new Error('x')).check).toBeNull();
  });
});

describe('moveAnotherTargets', () => {
  const from = INTEGRATION_OWNED_CLAIMED.context_product.id;

  it('lists the other live rows the caller keeps on the product it left, once each', () => {
    const other: VendorIntegration = {
      ...INTEGRATION_OWNED_CLAIMED,
      id: 'second',
      name: 'A second integration',
    };
    const retired: VendorIntegration = { ...other, id: 'gone', retired_at: '2026-01-01' };
    const notMine: VendorIntegration = { ...other, id: 'theirs', is_owner: false };
    const targets = moveAnotherTargets(
      from,
      INTEGRATION_OWNED_CLAIMED.id,
      [INTEGRATION_OWNED_CLAIMED, other, other, retired, notMine],
      [] as OwnedIntegration[],
    );
    expect(targets).toEqual([{ id: 'second', title: 'A second integration' }]);
  });

  it('skips rows on other products', () => {
    expect(
      moveAnotherTargets(
        'nowhere',
        'x',
        [INTEGRATION_OWNED_CLAIMED, INTEGRATION_PROCORE_DETAIL],
        [],
      ),
    ).toEqual([]);
  });
});

describe('movedContextSlug', () => {
  it('keeps the routed product while the row names it, else a product the caller holds', () => {
    const products = { a: TO, b: B };
    expect(movedContextSlug({ routed: B, products, connectorId: null, mine: new Set() })).toBe(
      B.slug,
    );
    expect(
      movedContextSlug({ routed: A, products, connectorId: null, mine: new Set([TO.id]) }),
    ).toBe(TO.slug);
  });
});
