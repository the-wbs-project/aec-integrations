/**
 * The schema's table list (AECI-2614) against the migrated database. The admin System
 * page lists tables from {@link SCHEMA_TABLE_NAMES}, so a table the migrations create
 * but the schema does not declare would drop off that page. This keeps the two equal.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { makeTestDb, type TestDb } from '../test/d1';
import { SCHEMA_TABLE_NAMES } from './schema-tables';

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

describe('SCHEMA_TABLE_NAMES', () => {
  it('names exactly the user tables the migrations create', async () => {
    const live = (
      await t.all<{ name: string }>(
        `SELECT table_name AS name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
      )
    )
      .map((r) => r.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(SCHEMA_TABLE_NAMES).toEqual(live);
  });

  it('is in BINARY order with no duplicates', () => {
    const sorted = [...SCHEMA_TABLE_NAMES].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(SCHEMA_TABLE_NAMES).toEqual(sorted);
    expect(new Set(SCHEMA_TABLE_NAMES).size).toBe(SCHEMA_TABLE_NAMES.length);
  });
});
