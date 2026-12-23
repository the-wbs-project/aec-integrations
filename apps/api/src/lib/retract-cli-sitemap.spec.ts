/**
 * AECI-1945: both retraction CLIs mark the sitemap dirty on `--apply`, never on a dry
 * run, and end with the remaining follow-ups in run order. Since AECI-2636 each CLI reads
 * and writes the test Postgres through an injected connection, so the plan really runs.
 * Only `wrangler` is faked: a `kv key put` is recorded. Nothing leaves the process.
 */
import type { spawnSync as SpawnSync } from 'node:child_process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { spawnSyncMock } = vi.hoisted(() => ({ spawnSyncMock: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync: spawnSyncMock,
}));

import { scriptDbOver } from '../../scripts/lib/pg-script-db';
import { main as retractProduct } from '../../scripts/retract-product';
import { main as retractVendor } from '../../scripts/retract-vendor';
import { makeTestDb, type TestDb } from '../test/d1';
import { SITEMAP_DIRTY_KEY } from './sitemap-store';

type SpawnResult = ReturnType<typeof SpawnSync>;

const TS = "'2026-09-01T00:00:00.000Z'";

/** A clean stub product and a vendor that owns nothing: both retractable. */
async function seed(t: TestDb): Promise<void> {
  await t.exec(
    `INSERT INTO products (id, slug, name, promotion_status, created_at, updated_at) VALUES ('p-1', 'box-2', 'Box 2', 'promoted', ${TS}, ${TS})`,
  );
  await t.exec(
    `INSERT INTO vendors (id, slug, company_name, promotion_status, created_at, updated_at) VALUES ('v-1', 'acme', 'Acme', 'promoted', ${TS}, ${TS})`,
  );
}

/** A fake `wrangler`: only the sitemap's `kv key put` reaches it now. */
function fakeWrangler(cmd: string, args: readonly string[]): SpawnResult {
  expect(cmd).toBe('wrangler');
  expect(args[0]).toBe('kv');
  return { status: 0, stdout: '', stderr: '' } as unknown as SpawnResult;
}

const kvPuts = () =>
  spawnSyncMock.mock.calls.map(([, args]) => args as string[]).filter((args) => args[0] === 'kv');

let log: string[];
let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  await seed(t);
  spawnSyncMock.mockReset();
  log = [];
  const capture = (...a: unknown[]) => void log.push(a.map(String).join(' '));
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'warn').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
});
afterEach(() => {
  vi.restoreAllMocks();
  t.dispose();
});

describe.each([
  ['retract-product', retractProduct, ['--slug', 'box-2', '--local'], 'products', 'p-1'],
  ['retract-vendor', retractVendor, ['--id', 'v-1', '--local'], 'vendors', 'v-1'],
] as const)('%s', (_name, cli, baseArgs, table, id) => {
  const main = (argv: string[]) => cli(argv, { env: {}, sdb: scriptDbOver(t.db.$client) });
  const stillThere = async () =>
    ((await t.get(`SELECT count(*) AS n FROM ${table} WHERE id = ?`, id)) as { n: number }).n;
  const apply = [...baseArgs, '--apply', '--confirm-count', '1', '--skip-algolia'];
  // A block body: Vitest runs a function returned from beforeEach as its teardown,
  // and mockImplementation returns the mock itself (AECI-1933).
  beforeEach(() => {
    spawnSyncMock.mockImplementation(fakeWrangler);
  });

  it('a dry run does not mark the sitemap dirty', async () => {
    expect(await main([...baseArgs])).toBe(0);
    expect(kvPuts()).toEqual([]);
    expect(await stillThere()).toBe(1);
    expect(log.join('\n')).toContain('mark the sitemap dirty');
  });

  it('--apply marks the sitemap dirty on the target tier, then lists the follow-ups', async () => {
    expect(await main(apply)).toBe(0);
    expect(await stillThere()).toBe(0);
    const puts = kvPuts();
    expect(puts).toHaveLength(1);
    expect(puts[0]?.slice(0, 4)).toEqual(['kv', 'key', 'put', SITEMAP_DIRTY_KEY]);
    expect(Number.isNaN(Date.parse(puts[0]?.[4] ?? ''))).toBe(false);
    // AECI-2300: the local binding has both ids, so wrangler needs `--preview false`.
    expect(puts[0]?.slice(5)).toEqual([
      '--binding',
      'TAXONOMY_KV',
      '--local',
      '--preview',
      'false',
    ]);
    const out = log.join('\n');
    expect(out).toContain('✓ Database:');
    expect(out).toContain('✓ Sitemap: marked dirty');
    expect(out).toContain('Remaining follow-ups, in run order:');
    expect(out).toContain('1. Purge the edge cache');
    expect(out).not.toContain('Mark the sitemap dirty. The CLI');
  });

  it('a failed put still exits 0 and puts the manual command first', async () => {
    spawnSyncMock.mockImplementation((cmd: string, args: readonly string[]) =>
      args[0] === 'kv'
        ? ({ status: 1, stdout: '', stderr: 'auth error' } as unknown as SpawnResult)
        : fakeWrangler(cmd, args),
    );
    expect(await main(apply)).toBe(0);
    const out = log.join('\n');
    expect(out).toContain('✗ Sitemap: could not mark sitemap:dirty (exit 1). auth error');
    expect(out).toContain('1. Mark the sitemap dirty. The CLI');
    expect(out).toContain('pnpm exec wrangler kv key put sitemap:dirty');
    expect(out).toContain('--binding TAXONOMY_KV --local --preview false');
  });
});

describe('the production refusal (AECI-2636)', () => {
  it.each([
    ['retract-product', retractProduct, ['--slug', 'box-2']],
    ['retract-vendor', retractVendor, ['--id', 'v-1']],
  ] as const)('%s refuses a production dry run without --allow-production', async (_n, cli, a) => {
    // No connection is given: a connect attempt would throw, not return 1.
    expect(await cli([...a, '--env', 'production'], { env: {} })).toBe(1);
    expect(log.join('\n')).toMatch(/--allow-production/);
  });
});
