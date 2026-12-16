/**
 * The value snapshot's field → column map (AECI-2315). Every hideable field must name
 * the column its snapshot and the masking predicate read, on every table, or a hide on
 * it would compare against NULL and end at once.
 */

import { FIELD_HIDE_ENTITY_TYPES, fieldHideFieldsFor } from '@aeci/shared';
import { and, inArray } from 'drizzle-orm';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';

import { fieldHides } from '../db/schema';
import { HIDE_COLUMNS, hideEntityTypesFor, hideMasksSql, maskingHideWhere } from './field-hides';
import { ID_CHUNK } from './promote-claims';

describe('HIDE_COLUMNS', () => {
  it.each(FIELD_HIDE_ENTITY_TYPES)('covers exactly the hideable fields of %s', (entityType) => {
    expect(Object.keys(HIDE_COLUMNS[entityType]).sort()).toEqual(
      [...fieldHideFieldsFor(entityType)].sort(),
    );
  });

  it('names every integration column alike on both tables, so a moved hide still compares', () => {
    const names = (type: 'integration' | 'connector_evidenced_pair') =>
      Object.fromEntries(Object.entries(HIDE_COLUMNS[type]).map(([f, c]) => [f, c.name]));
    expect(names('integration')).toEqual(names('connector_evidenced_pair'));
  });
});

describe('hideEntityTypesFor', () => {
  it('keeps a company or product to its own type, and spans both integration tables', () => {
    expect(hideEntityTypesFor('vendor')).toEqual(['vendor']);
    expect(hideEntityTypesFor('product')).toEqual(['product']);
    expect(hideEntityTypesFor('integration')).toEqual(['integration', 'connector_evidenced_pair']);
    expect(hideEntityTypesFor('connector_evidenced_pair')).toEqual([
      'integration',
      'connector_evidenced_pair',
    ]);
  });
});

describe('the masking predicate binds no parameters (D1 caps a statement at 100)', () => {
  const dialect = new SQLiteSyncDialect();
  it('binds nothing itself, with or without an alias', () => {
    expect(dialect.sqlToQuery(hideMasksSql()).params).toEqual([]);
    expect(dialect.sqlToQuery(hideMasksSql('fh')).params).toEqual([]);
  });

  it('leaves a full id chunk under the cap', () => {
    const ids = Array.from({ length: ID_CHUNK }, (_, i) => `id-${i}`);
    const where = and(
      inArray(fieldHides.entityType, hideEntityTypesFor('integration')),
      inArray(fieldHides.entityId, ids),
      maskingHideWhere(),
    )!;
    expect(dialect.sqlToQuery(where).params.length).toBeLessThanOrEqual(100);
  });
});
