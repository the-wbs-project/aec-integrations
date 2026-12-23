/**
 * The strand audit's Postgres reader (AECI-2636, DRAFT for the AECI-2594 move).
 *
 * `scripts/ops/2026-09-stranded-row-audit/pg-reader.mjs` replaced `wrangler d1 execute`.
 * Like `strand-classify.spec.ts`, it is imported by relative path because `scripts/ops/**`
 * has no harness of its own. The connect tests run against a throwaway local Postgres.
 *
 * The vendor-held case is the one that matters. Postgres folds an unquoted `AS claimedAt`
 * to `claimedat`, which `isVendorHeld` does not read, so the exemption would switch off
 * without any error. The spec runs the real projection and the real rule together.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// @ts-expect-error — plain-ESM ops module, deliberately untyped (see strand-classify.spec.ts).
import { isVendorHeld } from '../../../../scripts/ops/2026-09-stranded-row-audit/classify.mjs';
import {
  openAuditReader,
  readonlyConnectionString,
  readonlyUrlEnvVar,
  redact,
  vendorHeldSelectSql,
} from '../../../../scripts/ops/2026-09-stranded-row-audit/pg-reader.mjs';
import { SCRIPT_PG_PASSWORD, startScriptPg, type ScriptPgServer } from './script-pg-server';

describe('strand audit pg-reader: the connection string', () => {
  it('reads the read-only variable for the tier, the name the TS helper builds', () => {
    expect(readonlyUrlEnvVar('production')).toBe(
      ['AECI', 'PG', 'URL', 'PRODUCTION', 'READONLY'].join('_'),
    );
  });

  it('names an unset variable and never echoes a malformed one', () => {
    expect(() => readonlyConnectionString('staging', {})).toThrow(readonlyUrlEnvVar('staging'));
    const bad = 'mysql://u:hunter2@h/db';
    let message = '';
    try {
      readonlyConnectionString('staging', { [readonlyUrlEnvVar('staging')]: bad });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/not a postgres/);
    expect(message).not.toContain('hunter2');
  });

  it('redacts the string and its password', () => {
    const cs = 'postgres://u:s%40cret@h:5432/db';
    expect(redact(`failed for ${cs} with s@cret`, cs)).toBe(
      'failed for [redacted] with [redacted]',
    );
  });
});

describe('strand audit pg-reader on a real Postgres', () => {
  let pg: ScriptPgServer;
  let env: Record<string, string>;

  beforeAll(async () => {
    pg = await startScriptPg();
    await pg.createDatabase('strand_spec');
    await pg.query(
      `CREATE TABLE integrations (id text PRIMARY KEY, claimed_at text, origin text);
       INSERT INTO integrations VALUES ('held-claim', '2026-12-01T00:00:00.000Z', 'aeci'),
         ('held-origin', NULL, 'vendor'), ('free', NULL, 'aeci');`,
      'strand_spec',
    );
    env = { [readonlyUrlEnvVar('local')]: pg.url('strand_spec') };
  }, 120_000);
  afterAll(async () => {
    await pg?.stop();
  });

  it('projects claimedAt so isVendorHeld still sees a vendor-held row', async () => {
    const reader = await openAuditReader('local', env);
    try {
      const rows = (await reader.rows(
        `SELECT id, ${vendorHeldSelectSql('integrations')} FROM integrations ORDER BY id`,
      )) as unknown as { id: string; claimedAt: string | null; origin: string }[];
      expect(Object.keys(rows[0]!)).toContain('claimedAt');
      expect(rows.map((r) => [r.id, isVendorHeld(r)])).toEqual([
        ['free', false],
        ['held-claim', true],
        ['held-origin', true],
      ]);
    } finally {
      await reader.end();
    }
  });

  it('reads count(*) as a number, as D1 did', async () => {
    const reader = await openAuditReader('local', env);
    try {
      expect(await reader.rows('SELECT count(*) AS n FROM integrations')).toEqual([{ n: 3 }]);
    } finally {
      await reader.end();
    }
  });

  it('runs a read-only session: a write fails', async () => {
    const reader = await openAuditReader('local', env);
    try {
      await expect(reader.rows(`DELETE FROM integrations WHERE id = 'free'`)).rejects.toThrow(
        /read-only/,
      );
    } finally {
      await reader.end();
    }
  });

  it('reports a failed login without the password', async () => {
    const bad = pg.url('strand_spec', { password: 'wrong-Pa55word' });
    const err = await openAuditReader('local', { [readonlyUrlEnvVar('local')]: bad }).catch(
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain(readonlyUrlEnvVar('local'));
    expect((err as Error).message).not.toContain('wrong-Pa55word');
    expect((err as Error).message).not.toContain(SCRIPT_PG_PASSWORD);
  });
});
