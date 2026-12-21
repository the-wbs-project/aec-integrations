/**
 * The database error classifier (AECI-2607, ADR 0065 §2.3 item 4). The errors here are
 * real: SQLite raises them from a scratch schema, and the promote ledger case runs the
 * migrated test database through `runBatch`. The D1 shapes are the strings D1 sends.
 */

import Database from 'better-sqlite3';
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

const SCRATCH_SCHEMA = [
  `CREATE TABLE parents (id TEXT PRIMARY KEY, slug TEXT NOT NULL)`,
  `CREATE UNIQUE INDEX parents_slug_key ON parents (slug)`,
  `CREATE TABLE pairs (a TEXT NOT NULL, b TEXT NOT NULL, note TEXT,
     CONSTRAINT pairs_note_short CHECK (length(note) < 5))`,
  `CREATE UNIQUE INDEX pairs_a_b_key ON pairs (a, b)`,
  `CREATE UNIQUE INDEX pairs_lower_note_key ON pairs (lower(note))`,
  `CREATE TABLE children (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES parents(id))`,
  `INSERT INTO parents VALUES ('p1', 'one')`,
  `INSERT INTO pairs VALUES ('x', 'y', 'ab')`,
];

describe('SQLite errors, raised for real', () => {
  let raw: Database.Database;

  /** The error one statement raises. Fails the test when it raises none. */
  const raised = (statement: string): unknown => {
    try {
      raw.prepare(statement).run();
    } catch (error) {
      return error;
    }
    throw new Error(`expected the statement to fail: ${statement}`);
  };

  beforeEach(() => {
    raw = new Database(':memory:');
    raw.pragma('foreign_keys = ON');
    for (const statement of SCRATCH_SCHEMA) raw.prepare(statement).run();
  });

  afterEach(() => raw.close());

  it('reads a primary-key failure as unique on its column', () => {
    const error = raised(`INSERT INTO parents VALUES ('p1', 'two')`);
    expect(constraintViolation(error)).toEqual({
      kind: 'unique',
      columns: ['parents.id'],
      constraint: null,
      table: null,
    });
    expect(isUniqueViolation(error)).toBe(true);
    expect(isUniqueViolation(error, 'parents.id')).toBe(true);
    expect(isUniqueViolation(error, 'parents')).toBe(true);
    expect(isUniqueViolation(error, 'parents.slug')).toBe(false);
    expect(isUniqueViolation(error, 'children')).toBe(false);
  });

  it('reads every column of a multi-column unique index', () => {
    const error = raised(`INSERT INTO pairs VALUES ('x', 'y', 'cd')`);
    expect(uniqueViolationColumns(error)).toEqual(['pairs.a', 'pairs.b']);
    expect(isUniqueViolation(error, 'pairs.b')).toBe(true);
    expect(isUniqueViolation(error, ['nope', 'pairs.a'])).toBe(true);
  });

  it('reads an expression index by its name', () => {
    const error = raised(`INSERT INTO pairs VALUES ('q', 'r', 'AB')`);
    expect(constraintViolation(error)).toMatchObject({ kind: 'unique', columns: [] });
    expect(isUniqueViolation(error, 'pairs_lower_note_key')).toBe(true);
    expect(isUniqueViolation(error, 'pairs')).toBe(false);
  });

  it('reads a foreign-key failure, which names no column', () => {
    const error = raised(`INSERT INTO children VALUES ('c1', 'missing')`);
    expect(constraintViolation(error)).toEqual({
      kind: 'foreign_key',
      columns: [],
      constraint: null,
      table: null,
    });
    expect(isForeignKeyViolation(error)).toBe(true);
    expect(isUniqueViolation(error)).toBe(false);
  });

  it('reads a CHECK failure by its constraint name', () => {
    const error = raised(`INSERT INTO pairs VALUES ('s', 't', 'toolong')`);
    expect(constraintViolation(error)).toMatchObject({
      kind: 'check',
      constraint: 'pairs_note_short',
    });
    expect(isUniqueViolation(error)).toBe(false);
    expect(isForeignKeyViolation(error)).toBe(false);
  });

  it('reads a NOT NULL failure on its column', () => {
    const error = raised(`INSERT INTO parents (id) VALUES ('p2')`);
    expect(constraintViolation(error)).toMatchObject({
      kind: 'not_null',
      columns: ['parents.slug'],
    });
    expect(isUniqueViolation(error)).toBe(false);
  });

  it('reads nothing from an error that is not a constraint failure', () => {
    const error = raised(`SELECT json('not json')`);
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

describe('the D1 shapes', () => {
  it('strips the D1_ERROR prefix and the SQLITE_CONSTRAINT suffix', () => {
    const error = new Error(
      'D1_ERROR: UNIQUE constraint failed: promote_jobs.job_id: SQLITE_CONSTRAINT',
    );
    expect(uniqueViolationColumns(error)).toEqual(['promote_jobs.job_id']);
    expect(isUniqueViolation(error, 'promote_jobs.job_id')).toBe(true);
  });

  it('reads a foreign key with the D1 suffix', () => {
    const error = new Error('D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT');
    expect(isForeignKeyViolation(error)).toBe(true);
  });

  it('reads a nameless CHECK failure with no constraint name', () => {
    const error = new Error('D1_ERROR: CHECK constraint failed: SQLITE_CONSTRAINT');
    expect(constraintViolation(error)).toMatchObject({ kind: 'check', constraint: null });
  });

  it('reads more than one WORD: prefix', () => {
    const error = new Error('Error: D1_ERROR: UNIQUE constraint failed: claims.id');
    expect(isUniqueViolation(error, 'claims')).toBe(true);
  });

  it('walks a wrapped cause chain, as Drizzle and D1 wrap it', () => {
    const inner = new Error('D1_ERROR: UNIQUE constraint failed: billing_accounts.vendor_id');
    const outer = new Error('Failed query: insert into "billing_accounts"', { cause: inner });
    expect(isUniqueViolation(outer, 'billing_accounts.vendor_id')).toBe(true);
    expect(isUniqueViolation(outer, 'billing_accounts.id')).toBe(false);
  });

  it('does not read a request value in a Drizzle wrapper as a conflict', () => {
    const spoof = new Error(
      'Failed query: insert into "notes" values (?)\nparams: UNIQUE constraint failed: promote_jobs.job_id',
    );
    expect(isUniqueViolation(spoof)).toBe(false);
    const midMessage = new Error('batch failed because UNIQUE constraint failed: claims.id');
    expect(isUniqueViolation(midMessage)).toBe(false);
  });

  it('matches table names exactly, not by prefix', () => {
    const error = new Error('UNIQUE constraint failed: claims_archive.id');
    expect(isUniqueViolation(error, 'claims')).toBe(false);
    expect(isUniqueViolation(error, 'claims_archive')).toBe(true);
  });

  it('survives a cyclic cause chain and values that are not errors', () => {
    const a = new Error('outer') as Error & { cause?: unknown };
    const b = new Error('UNIQUE constraint failed: t.c', { cause: a });
    a.cause = b;
    expect(isUniqueViolation(a, 't.c')).toBe(true);
    expect(isUniqueViolation('UNIQUE constraint failed: t.c', 't.c')).toBe(true);
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation(undefined)).toBe(false);
    expect(isForeignKeyViolation({})).toBe(false);
  });
});
