import { describe, expect, it } from 'vitest';

import {
  AdminIntegrationMoveRequestSchema,
  AdminMoveIntegrationSchema,
  DecideMoveRequestSchema,
} from './admin-integration-move';
import {
  IntegrationMoveStatusSchema,
  MoveIntegrationSchema,
  suggestMovedIntegrationName,
} from './integration-move';

const PPF = 'Procore Project Financials';

describe('suggestMovedIntegrationName (AECI-2481)', () => {
  it('replaces the old product with the new one', () => {
    expect(suggestMovedIntegrationName(`Acumatica and ${PPF}`, PPF, 'Procore')).toBe(
      'Acumatica and Procore',
    );
    expect(
      suggestMovedIntegrationName(`${PPF} integrates with Intuit Enterprise Suite`, PPF, 'Procore'),
    ).toBe('Procore integrates with Intuit Enterprise Suite');
  });

  it('matches without regard to case, and replaces every occurrence', () => {
    expect(
      suggestMovedIntegrationName('procore to Procore Sync', 'Procore', 'Autodesk Build'),
    ).toBe('Autodesk Build to Autodesk Build Sync');
  });

  it('does not double-replace the reverse move, Procore to Procore Project Financials', () => {
    expect(suggestMovedIntegrationName('Acumatica and Procore', 'Procore', PPF)).toBe(
      `Acumatica and ${PPF}`,
    );
    // The old name sits inside the new one already: nothing to change.
    expect(suggestMovedIntegrationName(`Acumatica and ${PPF}`, 'Procore', PPF)).toBeNull();
    // Only the bare occurrence changes.
    expect(suggestMovedIntegrationName(`Procore and ${PPF}`, 'Procore', PPF)).toBe(
      `${PPF} and ${PPF}`,
    );
  });

  it('matches whole words only', () => {
    expect(suggestMovedIntegrationName('Procoreish bridge', 'Procore', 'Autodesk')).toBeNull();
    expect(suggestMovedIntegrationName('MyProcore bridge', 'Procore', 'Autodesk')).toBeNull();
  });

  it('treats regex metacharacters in a product name as text', () => {
    expect(suggestMovedIntegrationName('C++ SDK for Revit', 'C++', 'Rust')).toBe(
      'Rust SDK for Revit',
    );
    expect(suggestMovedIntegrationName('A.B connector', 'A.B', 'C.D')).toBe('C.D connector');
    // `.` is not a wildcard.
    expect(suggestMovedIntegrationName('AxB connector', 'A.B', 'C.D')).toBeNull();
    expect(suggestMovedIntegrationName('Tool (Pro) sync', 'Tool (Pro)', 'Tool')).toBe('Tool sync');
  });

  it('returns null when there is no name or no match', () => {
    expect(suggestMovedIntegrationName(null, PPF, 'Procore')).toBeNull();
    expect(suggestMovedIntegrationName('Acumatica and Sage', PPF, 'Procore')).toBeNull();
    expect(suggestMovedIntegrationName('Acumatica and Sage', '', 'Procore')).toBeNull();
  });
});

describe('the name on the move bodies (AECI-2481)', () => {
  const ids = {
    from_product_id: '00000000-0000-4000-8000-000000000001',
    to_product_id: '00000000-0000-4000-8000-000000000002',
  };

  it('is optional, trimmed, and an empty name reads as a clear', () => {
    expect(MoveIntegrationSchema.parse({ ...ids, expected_lane: 1 }).name).toBeUndefined();
    expect(MoveIntegrationSchema.parse({ ...ids, expected_lane: 1, name: '  X  ' }).name).toBe('X');
    expect(MoveIntegrationSchema.parse({ ...ids, expected_lane: 1, name: '  ' }).name).toBeNull();
  });

  it('is capped at the owner edit length', () => {
    expect(() =>
      MoveIntegrationSchema.parse({ ...ids, expected_lane: 1, name: 'x'.repeat(10_000) }),
    ).toThrow();
  });

  it('is accepted on the AECi move and the move arm of a request decision, and nowhere else', () => {
    expect(
      AdminMoveIntegrationSchema.parse({ ...ids, reason: 'Wrong product', name: 'N' }).name,
    ).toBe('N');
    const move = DecideMoveRequestSchema.parse({ action: 'move', reason: 'R', name: 'N' });
    expect(move.action === 'move' && move.name).toBe('N');
    expect(() =>
      DecideMoveRequestSchema.parse({ action: 'decline', reason: 'R', name: 'N' }),
    ).toThrow();
  });
});

describe('deploy skew defaults (AECI-2481)', () => {
  it('defaults the status name and lock', () => {
    const shape = IntegrationMoveStatusSchema.shape;
    expect(shape.name.parse(undefined)).toBeNull();
    expect(shape.name_locked.parse(undefined)).toBe(false);
  });

  it('defaults the request lock flag', () => {
    expect(AdminIntegrationMoveRequestSchema.shape.name_locked.parse(undefined)).toBe(false);
  });
});
