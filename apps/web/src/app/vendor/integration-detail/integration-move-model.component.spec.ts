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
  VendorIntegrationMoveRequest,
} from '@aeci/shared';

import { INTEGRATION_OWNED_CLAIMED, INTEGRATION_PROCORE_DETAIL } from '../vendor-fixtures';

import {
  existingRequestIdFromError,
  moveAnotherTargets,
  moveBeforeAfter,
  moveCheckFromError,
  movedContextSlug,
  moveIsRequest,
  moveNameHint,
  moveNameProblem,
  moveNameStart,
  moveNameToSend,
  moveOutcomeLists,
  moveRefusalNotice,
  moveRequestProductsLine,
  moveRequestRefusalNotice,
  moveStatusLines,
  moveStop,
  moveThroughNote,
  openMoveRequestFor,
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
      name: null,
      name_locked: false,
      ...status,
    },
  };
}

describe('the name in the move (AECI-2481)', () => {
  it('starts with the old product renamed for the new one, and says so', () => {
    const c = check({ status: { name: 'Summit Coordination for Trimble Connect' } });
    const start = moveNameStart(c)!;
    expect(start).toEqual({
      current: 'Summit Coordination for Trimble Connect',
      value: 'Summit Platform for Trimble Connect',
      suggested: true,
      locked: false,
    });
    expect(moveNameHint(c, start)).toBe(
      'The name mentioned Summit Coordination, so we changed it to Summit Platform. Edit it if you need to.',
    );
  });

  it('starts with the current name, or empty, when there is nothing to replace', () => {
    expect(moveNameStart(check({ status: { name: 'Bridge' } }))).toMatchObject({
      value: 'Bridge',
      suggested: false,
    });
    expect(moveNameStart(check())).toMatchObject({ current: null, value: '' });
    expect(moveNameStart(check({ status: { to_product: null } }))).toBeNull();
  });

  it('keeps a locked name as it is, and never sends it', () => {
    const start = moveNameStart(
      check({ status: { name: 'Summit Coordination sync', name_locked: true } }),
    )!;
    expect(start).toMatchObject({ value: 'Summit Coordination sync', locked: true });
    expect(moveNameToSend('Other', start)).toBeUndefined();
    expect(moveNameProblem('', start)).toBeNull();
  });

  it('sends only a changed, trimmed name, and refuses to clear one on record', () => {
    const start = moveNameStart(check({ status: { name: 'Bridge' } }))!;
    expect(moveNameToSend(' Bridge ', start)).toBeUndefined();
    expect(moveNameToSend(' New bridge ', start)).toBe('New bridge');
    expect(moveNameProblem(' ', start)).toBe(
      "Enter a name. An integration's name cannot be left empty.",
    );
    const unnamed = moveNameStart(check())!;
    expect(moveNameProblem('', unnamed)).toBeNull();
    expect(moveNameToSend('', unnamed)).toBeUndefined();
    expect(moveNameToSend('First name', unnamed)).toBe('First name');
  });
});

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

  it('AECI-2456: lanes 3 and 4 end in a request, with why AECi is needed, never email', () => {
    for (const reason of ['company_change', 'connector_delivered', 'not_owner'] as const) {
      const read = check({
        lane: reason === 'company_change' ? 3 : 4,
        reason,
        status: { from_product_id: A.id, to_product_id: TO.id, to_product: TO },
      });
      const stop = moveStop(read);
      expect(stop?.kind).toBe('request');
      expect(stop?.href).toBeNull();
      expect(stop?.text).toContain('AEC Integrations');
      expect(stop?.text).toContain('or tell you why not');
      expect(stop?.text).not.toContain('@');
      expect(moveIsRequest(read)).toBe(true);
    }
  });

  it('names each reason in its own words', () => {
    const at = (reason: 'company_change' | 'connector_delivered' | 'not_owner') =>
      moveStop(
        check({
          lane: reason === 'company_change' ? 3 : 4,
          reason,
          status: { from_product_id: A.id, to_product_id: TO.id, to_product: TO },
        }),
      )!.text;
    expect(at('company_change')).toContain(
      'Summit Platform is made by a different company than Summit Coordination',
    );
    expect(at('connector_delivered')).toContain('A connector product delivers this integration');
    expect(at('not_owner')).toContain('that is not your company');
  });

  it('lanes 1, 2 and 5 are not requests', () => {
    expect(moveIsRequest(check())).toBe(false);
    expect(moveIsRequest(check({ lane: 2, reason: 'items_cleared' }))).toBe(false);
    expect(moveIsRequest(check({ lane: 5, reason: 'retired' }))).toBe(false);
    expect(moveIsRequest(null)).toBe(false);
  });
});

describe('the request to AECi (AECI-2456)', () => {
  const request = (over: Partial<VendorIntegrationMoveRequest> = {}) =>
    ({
      id: 'req-1',
      integration_id: 'int-1',
      anchor: 'integration',
      integration_name: null,
      from_product: A,
      to_product: TO,
      unchanged_product: B,
      reason_code: 'not_owner',
      note: null,
      status: 'open',
      decision_reason: null,
      decided_at: null,
      pair_path: null,
      created_at: '2026-12-08T12:00:00.000Z',
      updated_at: '2026-12-08T12:00:00.000Z',
      ...over,
    }) as VendorIntegrationMoveRequest;

  it('finds the open request on this row, newest first, and ignores closed ones', () => {
    const list = [
      request({ id: 'old', created_at: '2026-12-01T00:00:00.000Z' }),
      request({ id: 'new', created_at: '2026-12-05T00:00:00.000Z' }),
      request({ id: 'gone', status: 'withdrawn', created_at: '2026-12-07T00:00:00.000Z' }),
      request({ id: 'other', integration_id: 'int-2' }),
    ];
    expect(openMoveRequestFor(list, 'int-1')?.id).toBe('new');
    expect(openMoveRequestFor(list, 'int-3')).toBeNull();
    expect(openMoveRequestFor([request({ status: 'declined' })], 'int-1')).toBeNull();
  });

  it('names the two products, or says one is gone', () => {
    expect(moveRequestProductsLine(request())).toBe('From Summit Coordination to Summit Platform');
    expect(moveRequestProductsLine(request({ to_product: null }))).toBe(
      'From Summit Coordination to a product no longer listed',
    );
  });

  it('reads the open request id from a duplicate refusal, and nothing else', () => {
    const exists = new HttpErrorResponse({
      status: 409,
      error: {
        error: {
          code: 'INTEGRATION_MOVE_REQUEST_EXISTS',
          message: 'Already',
          details: { request_id: 'req-9' },
        },
      },
    });
    expect(existingRequestIdFromError(exists)).toBe('req-9');
    const bare = new HttpErrorResponse({
      status: 409,
      error: { error: { code: 'INTEGRATION_MOVE_REQUEST_EXISTS', message: 'Already' } },
    });
    expect(existingRequestIdFromError(bare)).toBe('');
    const other = new HttpErrorResponse({
      status: 409,
      error: { error: { code: 'INTEGRATION_MOVE_NOT_NEEDED', message: 'No' } },
    });
    expect(existingRequestIdFromError(other)).toBeNull();
  });

  it('a refused request says nothing was sent, and why', () => {
    expect(moveRequestRefusalNotice('INTEGRATION_MOVE_NOT_NEEDED', check())).toContain(
      'Your company can now move it itself',
    );
    expect(moveRequestRefusalNotice('INTEGRATION_CHANGED_WHILE_SAVING', null)).toContain(
      'nothing was sent',
    );
    expect(
      moveRequestRefusalNotice(
        'INTEGRATION_MOVE_DUPLICATE',
        check({ lane: 5, reason: 'duplicate' }),
      ),
    ).toContain('nothing was sent');
  });
});

describe('plain words (§6.17.8)', () => {
  it('no status line or stop uses the banned terms', () => {
    const reads = [
      check({ status: { claim_and_move: true, claimed: false, other_confirmations: 2 } }),
      check({ lane: 5, reason: 'destination_vetoed', status: { destination_vetoed: true } }),
      check({ status: { delivery: 'sync_service', connector: TO, in_family: true } }),
      check({ lane: 3, reason: 'company_change', status: { to_product: TO } }),
      check({ lane: 4, reason: 'connector_delivered', status: { to_product: TO } }),
      check({ lane: 4, reason: 'not_owner', status: { to_product: TO } }),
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
