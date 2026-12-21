/**
 * AECI-2612: the vendor-held refusal (ADR 0035) is never turned off by the schema. When
 * `schema.ts` lacks the vendor-held columns, `retractSchemaOptions` throws instead of
 * returning a false flag. Kept apart from `retract-schema-facts.spec.ts` because it
 * mocks the schema introspection for the whole file.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../db/schema-introspection', async (importOriginal) => {
  const real = await importOriginal<typeof import('../db/schema-introspection')>();
  return {
    ...real,
    schemaHasColumns: (table: string, columns: readonly string[]) =>
      table === 'connector_evidenced_pairs' ? false : real.schemaHasColumns(table, columns),
  };
});

import { retractSchemaOptions } from './retract-product';

describe('retractSchemaOptions', () => {
  it('throws when the schema lacks a vendor-held requirement', () => {
    expect(() => retractSchemaOptions()).toThrow(
      /connector_evidenced_pairs's vendor-held columns.*Refusing to continue/,
    );
  });
});
