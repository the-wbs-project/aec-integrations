import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  main,
  pgPromotedIds,
  pgTargetOf,
  resolveTarget,
} from '../../scripts/reconcile-algolia-drift';
import { pgUrlEnvVar } from '../../scripts/lib/pg-script';
import { products, vendors } from '../db/schema';
import { makeTestDb } from '../test/d1';

// AECI-2023: the operator CLI reaches every deployed tier, demo included.
// AECI-2636: it reads Postgres as the tier's read-only role.
describe('reconcile-algolia-drift resolveTarget', () => {
  it.each(['staging', 'demo', 'production'] as const)(
    'maps --env %s to its own database tier and Algolia env',
    (env) => {
      expect(resolveTarget(['--env', env])).toEqual({
        label: env,
        tier: env,
        remote: true,
        algoliaEnv: env,
      });
    },
  );

  it('accepts the --env=demo form', () => {
    expect(resolveTarget(['--env=demo']).tier).toBe('demo');
  });

  it('refuses an unknown env and names demo in the hint', () => {
    expect(() => resolveTarget(['--env', 'preview'])).toThrow(/staging\|demo\|production/);
  });

  it('keeps --local on the local database, compared against staging_*', () => {
    expect(resolveTarget(['--local'])).toMatchObject({
      tier: 'local',
      remote: false,
      algoliaEnv: 'development',
    });
  });

  it('connects as the read-only role even under --apply (the delete goes to Algolia)', () => {
    expect(pgTargetOf(resolveTarget(['--env', 'staging', '--apply']))).toEqual({
      tier: 'staging',
      role: 'readonly',
      envVar: pgUrlEnvVar('staging', 'readonly'),
    });
  });
});

describe('reconcile-algolia-drift main guards', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('refuses production without --allow-production, even for a dry run, before connecting', async () => {
    vi.stubEnv('ALGOLIA_APP_ID', 'app');
    vi.stubEnv('ALGOLIA_ADMIN_KEY', 'key');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    // No connection string is set: reaching the connect would throw instead.
    expect(await main(['--env', 'production'], { env: {} })).toBe(1);
    expect(err.mock.calls.flat().join(' ')).toMatch(/--allow-production/);
  });

  it('skips with exit 0 when Algolia credentials are unset', async () => {
    vi.stubEnv('ALGOLIA_APP_ID', '');
    vi.stubEnv('ALGOLIA_ADMIN_KEY', '');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await main(['--env', 'staging'], { env: {} })).toBe(0);
  });
});

describe('reconcile-algolia-drift pgPromotedIds on Postgres', () => {
  it('returns only promoted, visible products and vendors', async () => {
    const t = await makeTestDb();
    await t.db.insert(vendors).values([
      { id: 'v1', slug: 'v-one', companyName: 'V One', promotionStatus: 'promoted' },
      { id: 'v2', slug: 'v-two', companyName: 'V Two', promotionStatus: 'pending' },
      {
        id: 'v3',
        slug: 'v-three',
        companyName: 'V Three',
        promotionStatus: 'promoted',
        hiddenAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
    await t.db.insert(products).values([
      { id: 'p1', slug: 'p-one', name: 'P One', promotionStatus: 'promoted' },
      { id: 'p2', slug: 'p-two', name: 'P Two', promotionStatus: 'pending' },
      {
        id: 'p3',
        slug: 'p-three',
        name: 'P Three',
        promotionStatus: 'promoted',
        hiddenAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
    const ids = pgPromotedIds(t.db.$client);
    expect([...(await ids.productIds())]).toEqual(['p1']);
    expect([...(await ids.vendorIds())]).toEqual(['v1']);
    expect([...(await ids.integrationIds())]).toEqual([]);
    await t.dispose();
  });
});
