/**
 * The database error classifier (AECI-2607, AECI-2621, ADR 0065 §2.3 item 4). The errors
 * here are real: Postgres raises them from scratch tables in the harness database, and
 * the promote ledger case runs the migrated schema through `runBatch`.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { makeTestDb, type TestDb } from '../test/d1';
import { runBatch } from './batch';
import {
  constraintViolation,
  constraintViolations,
  isForeignKeyViolation,
  isUniqueViolation,
  uniqueViolationColumns,
} from './errors';
import { promoteJobs } from './schema';

const SCRATCH_SCHEMA = `
  CREATE TABLE scratch_parents (id text PRIMARY KEY, slug text NOT NULL);
  CREATE UNIQUE INDEX scratch_parents_slug_key ON scratch_parents (slug);
  CREATE TABLE scratch_pairs (a text NOT NULL, b text NOT NULL, note text,
    CONSTRAINT scratch_pairs_note_short CHECK (length(note) < 5));
  CREATE UNIQUE INDEX scratch_pairs_a_b_key ON scratch_pairs (a, b);
  CREATE UNIQUE INDEX scratch_pairs_lower_note_key ON scratch_pairs (lower(note));
  CREATE TABLE scratch_children (id text PRIMARY KEY,
    parent_id text NOT NULL REFERENCES scratch_parents(id));
  INSERT INTO scratch_parents VALUES ('p1', 'one');
  INSERT INTO scratch_pairs VALUES ('x', 'y', 'ab');
`;

describe('Postgres errors, raised for real', () => {
  let t: TestDb;

  /** The error one statement raises. Fails the test when it raises none. */
  const raised = async (statement: string): Promise<unknown> => {
    try {
      await t.exec(statement);
    } catch (error) {
      return error;
    }
    throw new Error(`expected the statement to fail: ${statement}`);
  };

  beforeEach(async () => {
    t = await makeTestDb();
    await t.exec(SCRATCH_SCHEMA);
  });

  afterEach(async () => {
    await t.exec('DROP TABLE IF EXISTS scratch_children, scratch_pairs, scratch_parents');
    await t.dispose();
  });

  it('reads a primary-key failure as unique on its column', async () => {
    const error = await raised(`INSERT INTO scratch_parents VALUES ('p1', 'two')`);
    expect(constraintViolation(error)).toEqual({
      kind: 'unique',
      columns: ['scratch_parents.id'],
      constraint: 'scratch_parents_pkey',
      table: 'scratch_parents',
    });
    expect(isUniqueViolation(error)).toBe(true);
    expect(isUniqueViolation(error, 'scratch_parents.id')).toBe(true);
    expect(isUniqueViolation(error, 'scratch_parents')).toBe(true);
    expect(isUniqueViolation(error, 'scratch_parents.slug')).toBe(false);
    expect(isUniqueViolation(error, 'scratch_children')).toBe(false);
  });

  it('reads every column of a multi-column unique index', async () => {
    const error = await raised(`INSERT INTO scratch_pairs VALUES ('x', 'y', 'cd')`);
    expect(uniqueViolationColumns(error)).toEqual(['scratch_pairs.a', 'scratch_pairs.b']);
    expect(isUniqueViolation(error, 'scratch_pairs.b')).toBe(true);
    expect(isUniqueViolation(error, ['nope', 'scratch_pairs.a'])).toBe(true);
    expect(isUniqueViolation(error, 'scratch_pairs_a_b_key')).toBe(true);
  });

  it('reads an expression index by its name, with no column', async () => {
    const error = await raised(`INSERT INTO scratch_pairs VALUES ('q', 'r', 'AB')`);
    expect(constraintViolation(error)).toMatchObject({ kind: 'unique', columns: [] });
    expect(isUniqueViolation(error, 'scratch_pairs_lower_note_key')).toBe(true);
    expect(isUniqueViolation(error, 'scratch_pairs.note')).toBe(false);
  });

  it('reads a foreign-key failure by its table', async () => {
    const error = await raised(`INSERT INTO scratch_children VALUES ('c1', 'missing')`);
    expect(constraintViolation(error)).toMatchObject({
      kind: 'foreign_key',
      columns: [],
      table: 'scratch_children',
    });
    expect(isForeignKeyViolation(error)).toBe(true);
    expect(isUniqueViolation(error)).toBe(false);
  });

  it('reads a CHECK failure by its constraint name', async () => {
    const error = await raised(`INSERT INTO scratch_pairs VALUES ('s', 't', 'toolong')`);
    expect(constraintViolation(error)).toMatchObject({
      kind: 'check',
      constraint: 'scratch_pairs_note_short',
    });
    expect(isUniqueViolation(error)).toBe(false);
    expect(isForeignKeyViolation(error)).toBe(false);
  });

  it('reads a NOT NULL failure on its column', async () => {
    const error = await raised(`INSERT INTO scratch_parents (id) VALUES ('p2')`);
    expect(constraintViolation(error)).toMatchObject({
      kind: 'not_null',
      columns: ['scratch_parents.slug'],
    });
    expect(isUniqueViolation(error)).toBe(false);
  });

  it('reads nothing from an error that is not a constraint failure', async () => {
    const error = await raised(`SELECT 'not json'::jsonb`);
    expect(constraintViolations(error)).toEqual([]);
    expect(isUniqueViolation(error)).toBe(false);
    expect(isForeignKeyViolation(error)).toBe(false);
  });
});

describe('the promote ledger replay (ADR 0021)', () => {
  let t: TestDb;

  beforeEach(async () => {
    t = await makeTestDb();
  });

  afterEach(() => t.dispose());

  it('reads a second ledger insert for one job id as the replay', async () => {
    const ledger = { jobId: 'job-12345678', result: {} as never };
    await t.db.insert(promoteJobs).values(ledger);
    const error = await runBatch(t.db, [t.db.insert(promoteJobs).values(ledger)]).catch(
      (e: unknown) => e,
    );
    expect(isUniqueViolation(error, 'promote_jobs.job_id')).toBe(true);
    expect(isUniqueViolation(error, 'products.slug')).toBe(false);
  });
});

describe('the pg error shape', () => {
  const pgError = (fields: Record<string, unknown>) => Object.assign(new Error('pg'), fields);

  it('walks a wrapped cause chain, as Drizzle wraps it', () => {
    const inner = pgError({
      code: '23505',
      table: 'billing_accounts',
      constraint: 'billing_accounts_vendor_id_key',
      detail: 'Key (vendor_id)=(v1) already exists.',
    });
    const outer = new Error('Failed query: insert into "billing_accounts"', { cause: inner });
    expect(isUniqueViolation(outer, 'billing_accounts.vendor_id')).toBe(true);
    expect(isUniqueViolation(outer, 'billing_accounts.id')).toBe(false);
  });

  it('never reads message text, so a request value cannot pose as a conflict', () => {
    const spoof = new Error(
      'Failed query: insert into "notes" values ($1)\nparams: duplicate key value violates unique constraint',
    );
    expect(isUniqueViolation(spoof)).toBe(false);
  });

  it('matches table names exactly, not by prefix', () => {
    const error = pgError({
      code: '23505',
      table: 'claims_archive',
      detail: 'Key (id)=(c1) already exists.',
    });
    expect(isUniqueViolation(error, 'claims')).toBe(false);
    expect(isUniqueViolation(error, 'claims_archive')).toBe(true);
  });

  it('survives a cyclic cause chain and values that are not errors', () => {
    const a = new Error('outer') as Error & { cause?: unknown };
    const b = pgError({ code: '23505', table: 't', detail: 'Key (c)=(1) already exists.' });
    (b as Error & { cause?: unknown }).cause = a;
    a.cause = b;
    expect(isUniqueViolation(a, 't.c')).toBe(true);
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation(undefined)).toBe(false);
    expect(isForeignKeyViolation({})).toBe(false);
  });
});
