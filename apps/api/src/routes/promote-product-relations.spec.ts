/**
 * Promote and product relations (AECI-2343, `STAGE_1_5_SPEC.md` §14.3, §14.6, §14.12(c)).
 *
 * `moduleOf` sets, moves or clears a product's module link. `dataObjects` replaces the
 * data list of a module or a platform, behind the `data_objects_source` fence. The
 * scoped extension delete leaves the module row alone, which is the defect §14.3 names:
 * unscoped, every push silently dropped the link.
 */

import { PromotePayloadSchema, type CachePurgeMessage } from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  auditLog,
  productDataObjects,
  productExtensions,
  products,
  taxonomyDataObjects,
} from '../db/schema';
import type { Env } from '../env';
import { extensionHostSlugs } from '../lib/product-extensions';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  dispatchPromoteHooks,
  runPromoteIngest,
  type PromoteIngestDeps,
  type PromoteRunCtx,
} from './promote';

vi.mock('../posthog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../posthog')>()),
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
}));

const uuid = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

const PLATFORM = uuid(10);
const PLATFORM_2 = uuid(11);
const MODULE_A = uuid(20);
const MODULE_B = uuid(21);
const HOST = uuid(30);
const DO_PROJECTS = uuid(40);
const DO_INSPECTIONS = uuid(41);
const DO_PUNCH = uuid(42);
const DO_BUDGETS = uuid(43);

let t: TestDb;
let jobN = 0;

const rc = (
  env: Env = { ENV: 'staging' } as Env,
  waits: Promise<unknown>[] = [],
): PromoteRunCtx => ({
  env,
  request: new Request('http://localhost:8787/api/promote'),
  waitUntil: (p) => {
    waits.push(p);
  },
  bookmark: () => null,
});
const deps = (): PromoteIngestDeps => ({
  dbFor: t.factory,
  syncAlgolia: async () => {},
  notifyIndexNow: async () => {},
  refreshHomeStats: async () => {},
});
const ingest = (product: Record<string, unknown>) =>
  runPromoteIngest(rc(), PromotePayloadSchema.parse({ product }), deps(), {
    jobId: `relations-${++jobN}`,
  });

const moduleRows = () =>
  t.db
    .select({ productId: productExtensions.productId, host: productExtensions.hostProductId })
    .from(productExtensions)
    .where(eq(productExtensions.kind, 'module'));
const extensionRows = () =>
  t.db
    .select({ productId: productExtensions.productId, host: productExtensions.hostProductId })
    .from(productExtensions)
    .where(eq(productExtensions.kind, 'extension'));
const listOf = async (id: string) =>
  (
    await t.db
      .select({ slug: taxonomyDataObjects.slug })
      .from(productDataObjects)
      .innerJoin(taxonomyDataObjects, eq(taxonomyDataObjects.id, productDataObjects.dataObjectId))
      .where(eq(productDataObjects.productId, id))
  )
    .map((r) => r.slug)
    .sort();
const actions = async () =>
  (await t.db.select().from(auditLog)).map((r) => r.action).filter((a) => a.startsWith('product.'));

beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(products).values([
    { id: PLATFORM, slug: 'keystone', name: 'Keystone', promotionStatus: 'promoted' },
    { id: PLATFORM_2, slug: 'forma', name: 'Forma', promotionStatus: 'promoted' },
    {
      id: MODULE_A,
      slug: 'keystone-quality',
      name: 'Keystone Quality',
      promotionStatus: 'promoted',
    },
    {
      id: MODULE_B,
      slug: 'keystone-financials',
      name: 'Keystone Financials',
      promotionStatus: 'promoted',
    },
    { id: HOST, slug: 'revit', name: 'Revit', promotionStatus: 'promoted' },
  ]);
  await t.db.insert(taxonomyDataObjects).values([
    { id: DO_PROJECTS, slug: 'projects', name: 'Projects', aliases: ['Jobs'] },
    { id: DO_INSPECTIONS, slug: 'inspections', name: 'Inspections', aliases: ['Inspection'] },
    { id: DO_PUNCH, slug: 'punch-lists', name: 'Punch Lists' },
    { id: DO_BUDGETS, slug: 'budgets', name: 'Budgets' },
  ]);
  await t.db
    .insert(productExtensions)
    .values({ productId: MODULE_B, hostProductId: PLATFORM, kind: 'module' });
  await t.db.insert(productDataObjects).values({ productId: PLATFORM, dataObjectId: DO_PROJECTS });
});
afterEach(() => t.dispose());

describe('promote moduleOf (§14.6)', () => {
  it('validates an older payload with neither field and changes no relation', async () => {
    const { response } = await ingest({
      ref: 'p',
      supabaseId: MODULE_B,
      name: 'Keystone Financials',
    });
    expect(response.skipped).toEqual([]);
    expect(await moduleRows()).toEqual([{ productId: MODULE_B, host: PLATFORM }]);
    expect(await actions()).toEqual(['product.updated']);
  });

  it('sets the link and writes product.module_linked in the same batch', async () => {
    await ingest({
      ref: 'p',
      supabaseId: MODULE_A,
      name: 'Keystone Quality',
      moduleOf: { supabaseId: PLATFORM },
    });
    expect(await moduleRows()).toContainEqual({ productId: MODULE_A, host: PLATFORM });
    const row = (await t.db.select().from(auditLog)).find(
      (r) => r.action === 'product.module_linked',
    );
    expect(row).toMatchObject({ entityId: MODULE_A, metadata: { platformId: PLATFORM } });
  });

  it('a restated link writes nothing and audits nothing', async () => {
    await ingest({
      ref: 'p',
      supabaseId: MODULE_B,
      name: 'Keystone Financials',
      moduleOf: { supabaseId: PLATFORM },
    });
    expect(await actions()).toEqual(['product.updated']);
  });

  it('moves the link to another platform', async () => {
    await ingest({
      ref: 'p',
      supabaseId: MODULE_B,
      name: 'Keystone Financials',
      moduleOf: { supabaseId: PLATFORM_2 },
    });
    expect(await moduleRows()).toEqual([{ productId: MODULE_B, host: PLATFORM_2 }]);
  });

  it('clears the link on null and writes product.module_unlinked naming the old platform', async () => {
    await ingest({ ref: 'p', supabaseId: MODULE_B, name: 'Keystone Financials', moduleOf: null });
    expect(await moduleRows()).toEqual([]);
    const row = (await t.db.select().from(auditLog)).find(
      (r) => r.action === 'product.module_unlinked',
    );
    expect(row).toMatchObject({ entityId: MODULE_B, metadata: { platformId: PLATFORM } });
  });

  // §14.3: the defect this issue exists to prevent.
  it('a second extension-set promote leaves the module row in place', async () => {
    await ingest({
      ref: 'p',
      supabaseId: MODULE_B,
      name: 'Keystone Financials',
      extensionOf: [{ supabaseId: HOST }],
    });
    await ingest({ ref: 'p', supabaseId: MODULE_B, name: 'Keystone Financials', extensionOf: [] });
    expect(await moduleRows()).toEqual([{ productId: MODULE_B, host: PLATFORM }]);
    expect(await extensionRows()).toEqual([]);
  });

  // §14.15: an extension row for a future module converts in one push.
  it('converts an extension row to a module row in one push', async () => {
    await t.db.insert(productExtensions).values({ productId: MODULE_A, hostProductId: PLATFORM });
    const { response } = await ingest({
      ref: 'p',
      supabaseId: MODULE_A,
      name: 'Keystone Quality',
      extensionOf: [],
      moduleOf: { supabaseId: PLATFORM },
    });
    expect(response.skipped).toEqual([]);
    expect(await extensionRows()).toEqual([]);
    expect(await moduleRows()).toContainEqual({ productId: MODULE_A, host: PLATFORM });
  });

  // §14.6: one pair holds one kind. The stored module row names the platform, the
  // payload leaves moduleOf alone and lists the platform as a host.
  it('skips an extensionOf host that is the stored platform, and keeps the module row', async () => {
    const { response } = await ingest({
      ref: 'p',
      supabaseId: MODULE_B,
      name: 'Keystone Financials',
      extensionOf: [{ supabaseId: PLATFORM }, { supabaseId: HOST }],
    });
    expect(response.skipped).toEqual([
      { ref: 'p', kind: 'extension', reason: expect.stringContaining('one pair holds one kind') },
    ]);
    expect(await moduleRows()).toEqual([{ productId: MODULE_B, host: PLATFORM }]);
    expect(await extensionRows()).toEqual([{ productId: MODULE_B, host: HOST }]);
  });

  // The commit-time nesting sentinel: an admin links MODULE_A under PLATFORM_2 between
  // the plan and the batch of a promote that makes PLATFORM_2 a module of PLATFORM.
  it('fails the job when the platform-to-be gains a module between the plan and the batch', async () => {
    const original = t.db.batch.bind(t.db);
    let fired = false;
    vi.spyOn(t.db, 'batch').mockImplementation(async (queries) => {
      const sqlText = JSON.stringify(
        queries.map((q) => (q as { toSQL?: () => unknown }).toSQL?.()),
      );
      if (!fired && sqlText.includes('promote_jobs')) {
        fired = true;
        await t.db
          .insert(productExtensions)
          .values({ productId: MODULE_A, hostProductId: PLATFORM_2, kind: 'module' });
      }
      return original(queries);
    });
    await expect(
      ingest({
        ref: 'p',
        supabaseId: PLATFORM_2,
        name: 'Forma',
        moduleOf: { supabaseId: PLATFORM },
      }),
    ).rejects.toMatchObject({ status: 409, code: 'MODULE_LINK_CHANGED_DURING_PROMOTE' });
    vi.restoreAllMocks();
    // Nothing from the promote committed: no link, no audit row, no ledger row.
    expect(await moduleRows()).not.toContainEqual({ productId: PLATFORM_2, host: PLATFORM });
    expect(await actions()).toEqual([]);
  });

  it.each([
    ['an unknown platform', MODULE_A, uuid(99), 'not found'],
    ['the product itself', MODULE_A, MODULE_A, 'the product itself'],
    ['a platform that is a module', MODULE_A, MODULE_B, 'is itself a module'],
    ['a product that has modules', PLATFORM, PLATFORM_2, 'has modules'],
  ])('skips %s with kind module and keeps the stored link', async (_l, id, platform, reason) => {
    const before = await moduleRows();
    const { response } = await ingest({
      ref: 'p',
      supabaseId: id,
      name: 'X',
      moduleOf: { supabaseId: platform },
    });
    expect(response.skipped).toEqual([
      { ref: 'p', kind: 'module', reason: expect.stringContaining(reason) },
    ]);
    expect(await moduleRows()).toEqual(before);
  });

  it('refuses a ref, and a platform also named in extensionOf, before any job', () => {
    expect(
      PromotePayloadSchema.safeParse({ product: { ref: 'p', name: 'X', moduleOf: { ref: 'p' } } })
        .success,
    ).toBe(false);
    expect(
      PromotePayloadSchema.safeParse({
        product: {
          ref: 'p',
          name: 'X',
          moduleOf: { supabaseId: PLATFORM },
          extensionOf: [{ supabaseId: PLATFORM }],
        },
      }).success,
    ).toBe(false);
  });
});

describe('promote dataObjects (§14.4, §14.6)', () => {
  it('writes a module list, resolving aliases, and refuses platform-wide and unknown values', async () => {
    const { response } = await ingest({
      ref: 'p',
      supabaseId: MODULE_B,
      name: 'Keystone Financials',
      dataObjects: ['Inspection', 'budgets', 'projects', 'nonsense', 'inspections'],
    });
    expect(await listOf(MODULE_B)).toEqual(['budgets', 'inspections']);
    expect(response.skipped).toEqual([
      { ref: 'p', kind: 'data_object', reason: expect.stringContaining('platform-wide') },
      {
        ref: 'p',
        kind: 'data_object',
        reason: expect.stringContaining('"nonsense" did not resolve'),
      },
    ]);
    const row = (await t.db.select().from(auditLog)).find(
      (r) => r.action === 'product.data_objects_updated',
    );
    expect(row).toMatchObject({
      entityId: MODULE_B,
      metadata: { slugs: ['inspections', 'budgets'] },
    });
  });

  it('writes a platform list with no platform-wide check', async () => {
    await ingest({
      ref: 'p',
      supabaseId: PLATFORM,
      name: 'Keystone',
      dataObjects: ['projects', 'budgets'],
    });
    expect(await listOf(PLATFORM)).toEqual(['budgets', 'projects']);
  });

  it('writes a new module list in the same push that links it', async () => {
    await ingest({
      ref: 'p',
      supabaseId: MODULE_A,
      name: 'Keystone Quality',
      moduleOf: { supabaseId: PLATFORM },
      dataObjects: ['inspections'],
    });
    expect(await listOf(MODULE_A)).toEqual(['inspections']);
  });

  it('skips the whole field in one entry for a product with no family', async () => {
    const { response } = await ingest({
      ref: 'p',
      supabaseId: HOST,
      name: 'Revit',
      dataObjects: ['budgets'],
    });
    expect(response.skipped).toEqual([
      { ref: 'p', kind: 'data_object', reason: expect.stringContaining('neither') },
    ]);
    expect(await listOf(HOST)).toEqual([]);
  });

  it('a restated list writes nothing and audits nothing; an absent field leaves the list', async () => {
    await t.db.insert(productDataObjects).values({ productId: MODULE_B, dataObjectId: DO_BUDGETS });
    await ingest({
      ref: 'p',
      supabaseId: MODULE_B,
      name: 'Keystone Financials',
      dataObjects: ['budgets'],
    });
    await ingest({ ref: 'p', supabaseId: MODULE_B, name: 'Keystone Financials' });
    expect(await listOf(MODULE_B)).toEqual(['budgets']);
    expect(await actions()).toEqual(['product.updated', 'product.updated']);
  });

  it('an empty list clears it', async () => {
    await t.db.insert(productDataObjects).values({ productId: MODULE_B, dataObjectId: DO_BUDGETS });
    await ingest({ ref: 'p', supabaseId: MODULE_B, name: 'Keystone Financials', dataObjects: [] });
    expect(await listOf(MODULE_B)).toEqual([]);
  });

  it('a vendor-authored list is preserved and reported', async () => {
    await t.db.insert(productDataObjects).values({ productId: MODULE_B, dataObjectId: DO_BUDGETS });
    await t.db
      .update(products)
      .set({ dataObjectsSource: 'vendor' })
      .where(eq(products.id, MODULE_B));
    const { response } = await ingest({
      ref: 'p',
      supabaseId: MODULE_B,
      name: 'Keystone Financials',
      dataObjects: ['inspections'],
    });
    expect(await listOf(MODULE_B)).toEqual(['budgets']);
    expect(response.preserved).toContainEqual({
      ref: 'p',
      kind: 'data_objects',
      reason: expect.stringContaining('vendor-authored'),
      count: 1,
    });
    expect(await actions()).toEqual(['product.updated']);
  });

  // The fence is in the SQL: a vendor edit landing after the plan still wins.
  it('the SQL fence holds when the vendor edits between the plan and the batch', async () => {
    await t.db.insert(productDataObjects).values({ productId: MODULE_B, dataObjectId: DO_BUDGETS });
    const original = t.db.batch.bind(t.db);
    vi.spyOn(t.db, 'batch').mockImplementation(async (queries) => {
      const sqlText = JSON.stringify(
        queries.map((q) => (q as { toSQL?: () => unknown }).toSQL?.()),
      );
      if (sqlText.includes('product_data_objects') && sqlText.includes('promote_jobs')) {
        await t.db
          .update(products)
          .set({ dataObjectsSource: 'vendor' })
          .where(eq(products.id, MODULE_B));
      }
      return original(queries);
    });
    const { auditEntries } = await ingest({
      ref: 'p',
      supabaseId: MODULE_B,
      name: 'Keystone Financials',
      dataObjects: ['inspections'],
    });
    vi.restoreAllMocks();
    expect(await listOf(MODULE_B)).toEqual(['budgets']);
    // The audit row is gated on the same fence: no phantom row, and no forward.
    expect(await actions()).toEqual(['product.updated']);
    expect(auditEntries.map((e) => e.action)).not.toContain('product.data_objects_updated');
  });
});

describe('promote purge for relations (§14.12(c))', () => {
  it('extensionHostSlugs returns the parents of every kind and a module siblings', async () => {
    await t.db.insert(productExtensions).values([
      { productId: MODULE_A, hostProductId: PLATFORM, kind: 'module' },
      { productId: MODULE_A, hostProductId: HOST },
    ]);
    expect((await extensionHostSlugs(t.db, MODULE_A)).sort()).toEqual([
      'keystone',
      'keystone-financials',
      'revit',
    ]);
    // A platform has no parents; its modules are reached by their own embedded tags.
    expect(await extensionHostSlugs(t.db, PLATFORM)).toEqual([]);
  });

  // §14.12(b), the promote writer class: a row's write purges both endpoints, so a
  // module page that embeds its platform's tag repaints when a platform row changes.
  it('a promote that writes an integration purges both endpoint product tags', async () => {
    const sendBatch = vi.fn().mockResolvedValue(undefined);
    const env = {
      ENV: 'staging',
      CACHE_PURGE_QUEUE: { send: vi.fn(), sendBatch },
    } as unknown as Env;
    const waits: Promise<unknown>[] = [];
    const ctx = rc(env, waits);
    const result = await runPromoteIngest(
      ctx,
      PromotePayloadSchema.parse({
        integrations: [
          {
            ref: 'i1',
            sourceProduct: { supabaseId: PLATFORM },
            targetProduct: { supabaseId: HOST },
            claims: [],
          },
        ],
      }),
      deps(),
      { jobId: 'relations-edge-purge' },
    );
    dispatchPromoteHooks(ctx, result, deps());
    await Promise.all(waits);
    const tags = (sendBatch.mock.calls[0]?.[0] as { body: CachePurgeMessage }[]).flatMap(
      (m) => m.body.tags ?? [],
    );
    expect(tags).toEqual(expect.arrayContaining(['product:keystone', 'product:revit']));
  });

  it('a promote that links a module purges the platform and the siblings', async () => {
    const sendBatch = vi.fn().mockResolvedValue(undefined);
    const env = {
      ENV: 'staging',
      CACHE_PURGE_QUEUE: { send: vi.fn(), sendBatch },
    } as unknown as Env;
    const waits: Promise<unknown>[] = [];
    const ctx = rc(env, waits);
    const result = await runPromoteIngest(
      ctx,
      PromotePayloadSchema.parse({
        product: {
          ref: 'p',
          supabaseId: MODULE_A,
          name: 'Keystone Quality',
          moduleOf: { supabaseId: PLATFORM },
        },
      }),
      deps(),
      { jobId: 'relations-purge' },
    );
    dispatchPromoteHooks(ctx, result, deps());
    await Promise.all(waits);
    const tags = (sendBatch.mock.calls[0]?.[0] as { body: CachePurgeMessage }[]).flatMap(
      (m) => m.body.tags ?? [],
    );
    expect(tags).toEqual(
      expect.arrayContaining([
        'product:keystone-quality',
        'product:keystone',
        'product:keystone-financials',
      ]),
    );
  });
});
