/**
 * AECI-2637: the full reindex after a tier copy clears each index, rebuilds it with the
 * API's own builders, and advances the watermark only for the entities that succeeded.
 * Real rows on the Postgres harness, a fake `fetch`, no network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { products, vendors } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { clearIndex, runFullReindex } from './algolia-full-reindex';
import { EPOCH_ISO, readWatermark } from './algolia-sync';

const CREDS = { appId: 'APP', apiKey: 'write-key' };
const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = new Date('2026-12-23T00:00:00.000Z');

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

function makeFetch(failOn?: (url: string) => boolean) {
  const calls: { url: string; body?: unknown }[] = [];
  const fn = vi.fn(async (url: string, init: { body?: string }) => {
    calls.push({ url, body: init.body ? JSON.parse(init.body) : undefined });
    if (failOn?.(url)) return new Response('{"message":"boom"}', { status: 500 });
    return new Response('{"taskID":1}', { status: 200 });
  });
  return { fetchImpl: fn as unknown as typeof fetch, calls };
}

describe('runFullReindex', () => {
  it('clears then rebuilds every index, and advances every watermark', async () => {
    await t.db.insert(products).values({
      id: u(1),
      slug: 'procore',
      name: 'Procore',
      promotionStatus: 'promoted',
      updatedAt: '2026-06-05T00:00:00.000Z',
    });
    await t.db.insert(vendors).values({
      id: u(2),
      slug: 'procore-inc',
      companyName: 'Procore Inc',
      promotionStatus: 'promoted',
      updatedAt: '2026-06-05T00:00:00.000Z',
    });
    const { fetchImpl, calls } = makeFetch();
    const result = await runFullReindex(t.db, fetchImpl, CREDS, 'staging', NOW);

    expect(result.entities.map((e) => [e.entity, e.cleared, e.ok])).toEqual([
      ['products', true, true],
      ['vendors', true, true],
      ['integrations', true, true],
    ]);
    const urls = calls.map((c) => c.url);
    expect(urls[0]).toBe('https://APP.algolia.net/1/indexes/staging_products/clear');
    expect(urls[1]).toBe('https://APP.algolia.net/1/indexes/staging_products/batch');
    expect(urls).toContain('https://APP.algolia.net/1/indexes/staging_vendors/clear');
    expect(result.entities.find((e) => e.entity === 'products')!.saved).toBe(1);
    expect(await readWatermark(t.db)).toEqual({
      products: NOW.toISOString(),
      vendors: NOW.toISOString(),
      integrations: NOW.toISOString(),
    });
  });

  it('skips the rebuild of an entity whose clear failed and keeps its watermark', async () => {
    const { fetchImpl, calls } = makeFetch((url) => url.endsWith('staging_vendors/clear'));
    const result = await runFullReindex(t.db, fetchImpl, CREDS, 'staging', NOW);
    const v = result.entities.find((e) => e.entity === 'vendors')!;
    expect(v).toMatchObject({ cleared: false, ok: false });
    expect(calls.map((c) => c.url)).not.toContain(
      'https://APP.algolia.net/1/indexes/staging_vendors/batch',
    );
    const wm = await readWatermark(t.db);
    expect(wm.vendors).toBe(EPOCH_ISO);
    expect(wm.products).toBe(NOW.toISOString());
  });

  it('clearIndex refuses without credentials and never calls fetch', async () => {
    const { fetchImpl, calls } = makeFetch();
    expect(await clearIndex(fetchImpl, { appId: 'APP', apiKey: undefined }, 'x')).toEqual({
      ok: false,
      status: 0,
      message: 'algolia_credentials_missing',
    });
    expect(calls).toEqual([]);
  });
});
