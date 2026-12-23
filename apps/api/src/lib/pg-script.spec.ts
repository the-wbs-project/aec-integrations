/**
 * AECI-2636 (DRAFT, AECI-2594 move): `scripts/lib/pg-script.ts`, the helper every ops script
 * uses to reach Postgres. Flag parsing and the guards are pure. Connect behaviour runs
 * against a real local Postgres (`src/test/script-pg-server.ts`).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  connectPg,
  createDatabaseSql,
  parsePgScriptArgs,
  pgChanges,
  pgRows,
  PgScriptError,
  pgLocale,
  pgTargetFor,
  pgTransaction,
  pgUrlEnvVar,
  productionRefusal,
  redactConnectionString,
  resolvePgConnectionString,
  withPgClient,
  type PgScriptArgs,
} from '../../scripts/lib/pg-script';
import { openScriptDb } from '../../scripts/lib/pg-script-db';
import { runBatch } from '../db/batch';
import { SCRIPT_PG_PASSWORD, startScriptPg, type ScriptPgServer } from '../test/script-pg-server';

const writer = { role: 'app', supportsDryRun: true } as const;

function parsed(
  argv: string[],
  opts: Parameters<typeof parsePgScriptArgs>[1] = writer,
): PgScriptArgs {
  const r = parsePgScriptArgs(argv, opts);
  if (!r.ok) throw new Error(r.error);
  return r.args;
}

describe('pgUrlEnvVar', () => {
  it('names one env var per tier and role', () => {
    expect(pgUrlEnvVar('staging', 'migrator')).toBe(
      ['AECI', 'PG', 'URL', 'STAGING', 'MIGRATOR'].join('_'),
    );
    expect(pgUrlEnvVar('production', 'readonly')).toMatch(/_PRODUCTION_READONLY$/);
    expect(pgUrlEnvVar('local', 'app')).toMatch(/_LOCAL_APP$/);
  });
});

describe('parsePgScriptArgs', () => {
  it('defaults to a dry run, and --apply writes', () => {
    expect(parsed(['--env', 'staging']).dryRun).toBe(true);
    expect(parsed(['--env', 'staging', '--apply']).dryRun).toBe(false);
    expect(parsed(['--env', 'staging', '--dry-run']).dryRun).toBe(true);
  });

  it('refuses --apply with --dry-run', () => {
    const r = parsePgScriptArgs(['--env', 'demo', '--apply', '--dry-run'], writer);
    expect(r.ok).toBe(false);
  });

  it('takes --env=<tier> and --local', () => {
    expect(parsed(['--env=demo']).tier).toBe('demo');
    expect(parsed(['--local']).tier).toBe('local');
    expect(parsePgScriptArgs(['--local', '--env', 'staging'], writer).ok).toBe(false);
  });

  it('needs a known tier', () => {
    expect(parsePgScriptArgs([], writer)).toMatchObject({ ok: false });
    expect(parsePgScriptArgs(['--env', 'preview'], writer)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/Unknown tier "preview"/),
    });
  });

  it('refuses production without --allow-production, even for a dry run or a read-only role', () => {
    for (const argv of [
      ['--env', 'production'],
      ['--env', 'production', '--apply'],
      ['--env', 'production', '--role', 'readonly'],
    ]) {
      const r = parsePgScriptArgs(argv, writer);
      expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/--allow-production/) });
    }
    expect(parsed(['--env', 'production', '--allow-production']).tier).toBe('production');
  });

  it("uses the script's role unless --role overrides it, and names the env var", () => {
    const a = parsed(['--env', 'staging']);
    expect(a.role).toBe('app');
    expect(a.envVar).toBe(pgUrlEnvVar('staging', 'app'));
    const b = parsed(['--env', 'staging', '--role=readonly']);
    expect(b.envVar).toBe(pgUrlEnvVar('staging', 'readonly'));
    expect(parsePgScriptArgs(['--env', 'staging', '--role', 'owner'], writer).ok).toBe(false);
  });

  it('drops the -- separator pnpm passes through', () => {
    expect(parsed(['--', '--env', 'staging', '--apply']).rest).toEqual([]);
  });

  it('passes every other argument through in order', () => {
    expect(parsed(['--slug', 'box-2', '--env', 'staging', '--force']).rest).toEqual([
      '--slug',
      'box-2',
      '--force',
    ]);
  });

  it('leaves --apply to a script without a dry run', () => {
    const a = parsed(['--env', 'staging', '--apply'], { role: 'readonly', supportsDryRun: false });
    expect(a.dryRun).toBe(false);
    expect(a.rest).toEqual(['--apply']);
  });
});

describe('resolvePgConnectionString', () => {
  const args = parsed(['--env', 'staging']);

  it('names the env var when it is unset', () => {
    expect(() => resolvePgConnectionString(args, {})).toThrow(PgScriptError);
    expect(() => resolvePgConnectionString(args, {})).toThrow(args.envVar);
  });

  it('refuses a value that is not a postgres URL, without echoing it', () => {
    const env = { [args.envVar]: 'mysql://u:hunter2@h/db' };
    expect(() => resolvePgConnectionString(args, env)).toThrow(/not a postgres/);
    try {
      resolvePgConnectionString(args, env);
    } catch (err) {
      expect(String(err)).not.toContain('hunter2');
    }
  });

  it('returns a postgres URL', () => {
    const env = { [args.envVar]: ' postgresql://u:p@h:5432/db ' };
    expect(resolvePgConnectionString(args, env)).toBe('postgresql://u:p@h:5432/db');
  });
});

describe('redactConnectionString', () => {
  it('scrubs the string, its password and the decoded password', () => {
    const cs = 'postgres://mig:p%40ss-w0rd@db.example:5432/app';
    const text = `failed ${cs} and p%40ss-w0rd and p@ss-w0rd`;
    const out = redactConnectionString(text, cs);
    expect(out).not.toContain('p%40ss-w0rd');
    expect(out).not.toContain('p@ss-w0rd');
    expect(out).not.toContain(cs);
    expect(out).toContain('[redacted]');
  });
});

describe('pgLocale and createDatabaseSql', () => {
  it('reads AECI_PG_LOCALE, supports both candidates, and defaults to the provisional C', () => {
    expect(pgLocale({})).toBe('C');
    expect(pgLocale({ AECI_PG_LOCALE: 'C' })).toBe('C');
    expect(pgLocale({ AECI_PG_LOCALE: 'C.UTF-8' })).toBe('C.UTF-8');
    expect(() => pgLocale({ AECI_PG_LOCALE: 'en_US.UTF-8' })).toThrow(PgScriptError);
  });

  it('builds CREATE DATABASE for each locale and refuses an unsafe name', () => {
    expect(createDatabaseSql('aeci_app', 'C')).toContain(`LOCALE_PROVIDER libc LOCALE 'C'`);
    expect(createDatabaseSql('aeci_app', 'C.UTF-8')).toContain(`BUILTIN_LOCALE 'C.UTF-8'`);
    expect(() => createDatabaseSql('x"; DROP', 'C')).toThrow(PgScriptError);
  });
});

describe('pgTargetFor and productionRefusal', () => {
  it('maps no tier to local and names the env var for the tier and role', () => {
    expect(pgTargetFor(undefined, 'readonly')).toEqual({
      tier: 'local',
      role: 'readonly',
      envVar: pgUrlEnvVar('local', 'readonly'),
    });
    expect(pgTargetFor('staging', 'app').envVar).toBe(pgUrlEnvVar('staging', 'app'));
  });

  it('refuses production without --allow-production, and nothing else', () => {
    expect(productionRefusal('production', false)).toMatch(/--allow-production/);
    expect(productionRefusal('production', true)).toBeNull();
    expect(productionRefusal('staging', false)).toBeNull();
    expect(productionRefusal(undefined, false)).toBeNull();
  });
});

describe('connectPg on a real Postgres', () => {
  let pg: ScriptPgServer;
  const args = parsed(['--local', '--role', 'migrator']);

  beforeAll(async () => {
    pg = await startScriptPg();
    await pg.createDatabase('helper_spec');
  }, 120_000);
  afterAll(async () => {
    await pg?.stop();
  });

  it('connects with the tier and role env var and sets application_name', async () => {
    const env = { [args.envVar]: pg.url('helper_spec') };
    const rows = await withPgClient(args, { env, applicationName: 'pg-script-spec' }, async (c) => {
      return (
        await c.query<{ db: string; app: string }>(
          `SELECT current_database() AS db, current_setting('application_name') AS app`,
        )
      ).rows;
    });
    expect(rows).toEqual([{ db: 'helper_spec', app: 'pg-script-spec' }]);
  });

  it('ends the client even when the callback throws', async () => {
    const env = { [args.envVar]: pg.url('helper_spec') };
    let seen: { query: (s: string) => Promise<unknown> } | undefined;
    await expect(
      withPgClient(args, { env, applicationName: 'pg-script-spec' }, async (c) => {
        seen = c;
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(seen!.query('SELECT 1')).rejects.toThrow();
  });

  it('reports a failed login without the password, and keeps the driver code on cause', async () => {
    const cs = pg.url('helper_spec', { password: 'wrong-Pa55word' });
    const env = { [args.envVar]: cs };
    const err = await connectPg(args, { env, applicationName: 'pg-script-spec' }).catch((e) => e);
    expect(err).toBeInstanceOf(PgScriptError);
    expect(err.message).toContain(args.envVar);
    expect(err.message).not.toContain('wrong-Pa55word');
    expect(err.message).not.toContain(SCRIPT_PG_PASSWORD);
    expect(err.message).not.toContain(cs);
    expect((err.cause as { code?: string }).code).toBe('28P01');
  });

  it('can reach another database on the same server', async () => {
    const env = { [args.envVar]: pg.url('helper_spec') };
    const c = await connectPg(args, {
      env,
      applicationName: 'pg-script-spec',
      database: 'postgres',
    });
    try {
      const { rows } = await c.query<{ db: string }>('SELECT current_database() AS db');
      expect(rows[0]!.db).toBe('postgres');
    } finally {
      await c.end();
    }
  });

  it('pgTransaction commits on success and rolls every statement back on a throw', async () => {
    const env = { [args.envVar]: pg.url('helper_spec') };
    await withPgClient(args, { env, applicationName: 'pg-script-spec' }, async (c) => {
      await c.query('CREATE TABLE IF NOT EXISTS tx_probe (n int)');
      await pgTransaction(c, async () => {
        await c.query('INSERT INTO tx_probe VALUES (1)');
      });
      await expect(
        pgTransaction(c, async () => {
          await c.query('INSERT INTO tx_probe VALUES (2)');
          throw new Error('stop');
        }),
      ).rejects.toThrow('stop');
      expect(await pgRows<{ n: number }>(c, 'SELECT n FROM tx_probe ORDER BY n')).toEqual([
        { n: 1 },
      ]);
      expect(await pgChanges(c, 'DELETE FROM tx_probe WHERE n = $1', [1])).toBe(1);
    });
  });

  it('openScriptDb returns a Db over one connection and scrubs a failed login', async () => {
    const env = { [args.envVar]: pg.url('helper_spec') };
    const sdb = await openScriptDb(args, { env, applicationName: 'pg-script-spec' });
    try {
      expect(await pgRows<{ one: number }>(sdb.client, 'SELECT 1 AS one')).toEqual([{ one: 1 }]);
      // pgTransaction holds the AppPgClient the way runBatch does, so a read inside it is
      // never retried on another connection. A nested runBatch proves the hold.
      await expect(
        pgTransaction(sdb.client, () => runBatch(sdb.db, [sdb.client.query('SELECT 1')])),
      ).rejects.toThrow(/inside another runBatch/);
      // A snapshot transaction refuses a write.
      await expect(
        pgTransaction(sdb.client, () => sdb.client.query('CREATE TABLE snap_probe (n int)'), {
          readSnapshot: true,
        }),
      ).rejects.toMatchObject({ code: '25006' });
    } finally {
      await sdb.end();
    }
    const bad = pg.url('helper_spec', { password: 'wrong-Pa55word' });
    const err = await openScriptDb(args, {
      env: { [args.envVar]: bad },
      applicationName: 'pg-script-spec',
    }).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(PgScriptError);
    expect((err as Error).message).not.toContain('wrong-Pa55word');
  });
});
