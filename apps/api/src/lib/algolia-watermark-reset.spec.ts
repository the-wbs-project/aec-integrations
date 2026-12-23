/**
 * `db:algolia-reset-watermark` core (AECI-1960). Carries the AECI-880 / AECI-636 rules
 * the dated script's `watermark-reset-args.spec.ts` pinned, and runs the compare-and-swap
 * against the Postgres test database (AECI-2636).
 */
import { describe, expect, it, vi } from 'vitest';

import { INDEX_ENTITIES } from '@aeci/shared/algolia';

import { main } from '../../scripts/algolia-reset-watermark';
import { scriptDbOver } from '../../scripts/lib/pg-script-db';
import { makeTestDb } from '../test/d1';

import { ALGOLIA_WATERMARK_KEY, EPOCH_ISO } from './algolia-sync';
import {
  buildResetSql,
  formatWatermark,
  parseWatermarkArgs,
  planReset,
  verifyReset,
  WATERMARK_ENVS,
  WATERMARK_READ_SQL,
  watermarkFollowUps,
} from './algolia-watermark-reset';

const T = '2026-11-17T08:01:06.058Z';
const ROW = JSON.stringify({ products: T, vendors: T, integrations: T });

describe('parseWatermarkArgs', () => {
  it.each(INDEX_ENTITIES)('accepts --entity %s', (entity) => {
    expect(parseWatermarkArgs(['--env', 'staging', '--entity', entity])).toEqual({
      kind: 'run',
      env: 'staging',
      entity,
      apply: false,
    });
  });

  it('works the same on staging, demo and production', () => {
    expect(WATERMARK_ENVS).toEqual(['staging', 'demo', 'production']);
    for (const env of WATERMARK_ENVS) {
      expect(
        parseWatermarkArgs(['--', `--env=${env}`, '--entity=products', '--allow-production']),
      ).toMatchObject({
        kind: 'run',
        env,
      });
    }
  });

  it('takes --local, never with --env', () => {
    expect(parseWatermarkArgs(['--local', '--entity', 'vendors', '--apply'])).toEqual({
      kind: 'run',
      env: undefined,
      entity: 'vendors',
      apply: true,
    });
    expect(parseWatermarkArgs(['--local', '--env', 'demo', '--entity', 'vendors'])).toMatchObject({
      kind: 'error',
    });
  });

  it('refuses any production run without --allow-production, a dry run too', () => {
    const prod = ['--env', 'production', '--entity', 'integrations'];
    expect(parseWatermarkArgs(prod)).toMatchObject({ kind: 'error' });
    expect(parseWatermarkArgs([...prod, '--apply'])).toMatchObject({ kind: 'error' });
    expect(parseWatermarkArgs([...prod, '--allow-production'])).toMatchObject({
      kind: 'run',
      apply: false,
    });
    expect(parseWatermarkArgs([...prod, '--apply', '--allow-production'])).toMatchObject({
      kind: 'run',
      apply: true,
    });
  });

  it.each([
    [['--env', 'staging'], '--entity'],
    [['--env', 'staging', '--entity', 'integration'], '--entity'],
    [['--env', 'staging', '--entity', 'products', '--entity', 'vendors'], 'more than once'],
    [['--env', 'preview', '--entity', 'products'], '--env'],
    [['--entity', 'products'], '--env'],
    [['--env', 'staging', '--entity', 'products', '--entitiy', 'x'], 'Unknown argument'],
    [['--env', '--entity', 'products'], 'needs a value'],
  ])('refuses %j', (argv, message) => {
    const r = parseWatermarkArgs(argv);
    expect(r.kind).toBe('error');
    expect(r.kind === 'error' && r.message).toContain(message);
  });

  it('answers --help', () => {
    expect(parseWatermarkArgs(['--help'])).toEqual({ kind: 'help' });
  });
});

describe('planReset', () => {
  it('moves only the named field and keeps unknown keys', () => {
    const raw = JSON.stringify({ products: T, vendors: T, integrations: T, future: 'x' });
    const plan = planReset({ value: raw }, 'vendors');
    expect(plan.kind).toBe('reset');
    if (plan.kind !== 'reset') return;
    expect(plan.next).toEqual({ products: T, vendors: EPOCH_ISO, integrations: T, future: 'x' });
    expect(plan.rawBefore).toBe(raw);
  });

  it('reads an already-parsed value the same way', () => {
    expect(planReset({ value: JSON.parse(ROW) }, 'products').kind).toBe('reset');
  });

  it.each([
    [undefined, 'missing'],
    [{ value: 'not json' }, 'invalid'],
    [{ value: '[]' }, 'invalid'],
    [{ value: JSON.stringify({ products: EPOCH_ISO }) }, 'already'],
  ])('%j → %s', (row, kind) => {
    expect(planReset(row, 'products').kind).toBe(kind);
  });
});

describe('the compare-and-swap against the migrated schema', () => {
  async function withRow(value: string) {
    const t = await makeTestDb();
    await t.exec(
      `INSERT INTO stats_cache (key, value, computed_at) VALUES ('${ALGOLIA_WATERMARK_KEY}', '${value}', '${T}')`,
    );
    return t;
  }

  it('writes the epoch into one field and leaves computed_at alone', async () => {
    const t = await withRow(ROW);
    const row = (await t.get(WATERMARK_READ_SQL)) as { value: string; computed_at: string };
    const plan = planReset(row, 'integrations');
    if (plan.kind !== 'reset') throw new Error(plan.kind);
    const reset = buildResetSql(plan.rawBefore, plan.rawNext);
    const changes = (await t.run(reset.text, ...reset.values)).changes;
    expect(changes).toBe(1);
    const after = (await t.get(WATERMARK_READ_SQL)) as { value: string; computed_at: string };
    expect(after.computed_at).toBe(T);
    expect(verifyReset(plan.before, after.value, 'integrations')).toBeNull();
    expect(JSON.parse(after.value)).toEqual({ products: T, vendors: T, integrations: EPOCH_ISO });
    expect(await t.get('SELECT count(*) AS n FROM audit_log')).toEqual({ n: 0 });
    t.dispose();
  });

  it('writes nothing when the row changed after the read', async () => {
    const t = await withRow(ROW);
    const plan = planReset((await t.get(WATERMARK_READ_SQL)) as { value: string }, 'products');
    if (plan.kind !== 'reset') throw new Error(plan.kind);
    const newer = JSON.stringify({ products: 'z', vendors: 'z', integrations: 'z' });
    await t.exec(
      `UPDATE stats_cache SET value = '${newer}' WHERE key = '${ALGOLIA_WATERMARK_KEY}'`,
    );
    const reset = buildResetSql(plan.rawBefore, plan.rawNext);
    expect((await t.run(reset.text, ...reset.values)).changes).toBe(0);
    expect(JSON.parse(((await t.get(WATERMARK_READ_SQL)) as { value: string }).value)).toEqual(
      JSON.parse(newer),
    );
    t.dispose();
  });
});

describe('the script on Postgres (AECI-2636)', () => {
  it('a dry run writes nothing, and --apply moves one field through the CAS', async () => {
    const t = await makeTestDb();
    await t.exec(
      `INSERT INTO stats_cache (key, value, computed_at) VALUES ('${ALGOLIA_WATERMARK_KEY}', '${ROW}', '${T}')`,
    );
    const sdb = scriptDbOver(t.db.$client);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await main(['--local', '--entity', 'vendors'], { sdb })).toBe(0);
      expect(JSON.parse(((await t.get(WATERMARK_READ_SQL)) as { value: string }).value)).toEqual(
        JSON.parse(ROW),
      );
      expect(await main(['--local', '--entity', 'vendors', '--apply'], { sdb })).toBe(0);
      const after = (await t.get(WATERMARK_READ_SQL)) as { value: string; computed_at: string };
      expect(JSON.parse(after.value)).toEqual({ ...JSON.parse(ROW), vendors: EPOCH_ISO });
      expect(after.computed_at).toBe(T);
    } finally {
      log.mockRestore();
      t.dispose();
    }
  });
});

describe('verifyReset', () => {
  const before = JSON.parse(ROW) as Record<string, unknown>;
  it('fails when the target did not move', () => {
    expect(verifyReset(before, ROW, 'products')).toContain('not at the epoch');
  });
  it('fails when another field moved', () => {
    const after = JSON.stringify({ products: EPOCH_ISO, vendors: 'x', integrations: T });
    expect(verifyReset(before, after, 'products')).toContain('"vendors" changed');
  });
  it('fails on a value that is not JSON', () => {
    expect(verifyReset(before, 'nope', 'products')).toContain('not valid JSON');
  });
});

describe('output', () => {
  it('marks the reset field', () => {
    const lines = formatWatermark({ products: EPOCH_ISO, vendors: T }, 'products');
    expect(lines[0]).toContain('← reset');
    expect(lines[2]).toContain('already epoch');
  });

  it('ends with the sync wait and the drift check for the same tier', () => {
    const steps = watermarkFollowUps('demo', 'products');
    expect(steps[0]).toContain('08:00 UTC');
    expect(steps[1]).toContain('db:reconcile-algolia-drift -- --env demo');
    expect(watermarkFollowUps(undefined, 'vendors')[1]).toContain('-- --local');
  });
});
