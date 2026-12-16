/**
 * Tests for the pair page's direction-framed intro (AECI-340, `STAGE_1_5_SPEC.md`
 * §11.2). Named `.component.spec.ts` so it runs under `ng test`, which loads
 * `$localize`.
 */
import type {
  ContextDirection,
  ProductPairClaim,
  ProductPairMechanism,
  ProductPairResponse,
} from '@aeci/shared';
import { describe, expect, it } from 'vitest';

import { pairIntroDescription, pairIntroSentences, pairIntroText } from './pair-intro';

function claim(
  slug: string,
  direction: ContextDirection,
  extra: Partial<ProductPairClaim> = {},
): ProductPairClaim {
  return {
    data_object_slug: slug,
    data_object_name: slug,
    direction,
    agreement: 'unverified',
    attestations: [],
    ...extra,
  };
}

function mechanism(over: Partial<ProductPairMechanism> = {}): ProductPairMechanism {
  return {
    id: '00000000-0000-4000-8000-0000000000aa',
    mechanism_kind: 'native',
    mechanism_name: null,
    direction: null,
    effective_direction: null,
    description: null,
    listing_url: null,
    docs_url: null,
    built_by_vendor: null,
    powered_by_product: null,
    via: null,
    origin: 'aeci',
    vendor_links: { context: null, other: null },
    claims: [],
    ...over,
  } as ProductPairMechanism;
}

function pair(mechanisms: ProductPairMechanism[]): ProductPairResponse {
  return {
    context_product: { name: 'Revit' },
    other_product: { name: 'Bluebeam Revu' },
    mechanisms,
  } as unknown as ProductPairResponse;
}

describe('pairIntroSentences', () => {
  it('says nothing for an empty pair', () => {
    expect(pairIntroSentences(pair([]), 'en-US')).toEqual([]);
  });

  it('counts integrations and lists their kinds once each', () => {
    const p = pair([
      mechanism({ mechanism_kind: 'api' }),
      mechanism({ mechanism_kind: 'native' }),
      mechanism({ mechanism_kind: 'api' }),
    ]);
    expect(pairIntroSentences(p, 'en-US')[0]).toBe(
      'Revit connects to Bluebeam Revu through 3 integrations: API and Native.',
    );
  });

  it('drops the kind list when no kind is known', () => {
    const p = pair([mechanism({ mechanism_kind: null })]);
    expect(pairIntroSentences(p, 'en-US')[0]).toBe(
      'Revit connects to Bluebeam Revu through 1 integration.',
    );
  });

  it('counts each data object once, context-relative, and merges opposite flows as both ways', () => {
    const p = pair([
      mechanism({
        claims: [
          claim('models', 'outbound'),
          claim('sheets', 'outbound'),
          claim('rfis', 'inbound'),
        ],
      }),
      mechanism({ claims: [claim('models', 'outbound'), claim('issues', 'outbound')] }),
      mechanism({ claims: [claim('issues', 'inbound'), claim('markups', 'both')] }),
    ]);
    expect(pairIntroSentences(p, 'en-US').slice(1)).toEqual([
      'Revit sends 2 types of data to Bluebeam Revu.',
      'Revit receives 1 type of data from Bluebeam Revu.',
      '2 types of data sync both ways.',
    ]);
  });

  it('leaves out removed and refuted claims, as the sync headline does', () => {
    const p = pair([
      mechanism({
        claims: [
          claim('models', 'outbound', { version_status: 'removed' }),
          claim('rfis', 'inbound', { refuted: true }),
          claim('sheets', 'both'),
        ],
      }),
    ]);
    expect(pairIntroSentences(p, 'en-US').slice(1)).toEqual(['1 type of data syncs both ways.']);
  });

  it('falls back to the integrations’ directions when no claim counts', () => {
    const outbound = pair([mechanism({ effective_direction: 'outbound' })]);
    expect(pairIntroSentences(outbound, 'en-US')[1]).toBe('Revit sends data to Bluebeam Revu.');
    const inbound = pair([mechanism({ effective_direction: 'inbound' })]);
    expect(pairIntroSentences(inbound, 'en-US')[1]).toBe('Revit receives data from Bluebeam Revu.');
    const mixed = pair([
      mechanism({ effective_direction: 'outbound' }),
      mechanism({ effective_direction: 'inbound' }),
    ]);
    expect(pairIntroSentences(mixed, 'en-US')[1]).toBe(
      'Revit and Bluebeam Revu sync data both ways.',
    );
    const unknown = pair([mechanism()]);
    expect(pairIntroSentences(unknown, 'en-US')).toHaveLength(1);
  });

  it('reads differently from the other orientation, not as a name swap', () => {
    const forward = pair([mechanism({ claims: [claim('models', 'outbound')] })]);
    const reverse = {
      context_product: { name: 'Bluebeam Revu' },
      other_product: { name: 'Revit' },
      mechanisms: [mechanism({ claims: [claim('models', 'inbound')] })],
    } as unknown as ProductPairResponse;
    expect(pairIntroText(forward, 'en-US')).toContain(
      'Revit sends 1 type of data to Bluebeam Revu.',
    );
    expect(pairIntroText(reverse, 'en-US')).toContain(
      'Bluebeam Revu receives 1 type of data from Revit.',
    );
  });
});

describe('pairIntroDescription', () => {
  it('keeps whole sentences only while they fit', () => {
    const p = pair([
      mechanism({ claims: [claim('models', 'outbound'), claim('rfis', 'inbound')] }),
    ]);
    const all = pairIntroText(p, 'en-US');
    expect(pairIntroDescription(p, 'en-US', 500)).toBe(all);
    const first = pairIntroSentences(p, 'en-US')[0]!;
    expect(pairIntroDescription(p, 'en-US', first.length + 5)).toBe(first);
  });
});
