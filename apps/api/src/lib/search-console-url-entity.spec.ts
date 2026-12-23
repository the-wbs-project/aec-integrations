import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { products, slugRedirects, vendors } from '../db/schema';
import { runBatch } from '../db/batch';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  NO_SEARCH_CONSOLE_ENTITY,
  parseSearchConsoleUrl,
  resolveSearchConsoleUrlEntities,
} from './search-console-url-entity';

// Every batch goes through `runBatch`, so the spec watches it: the statements of
// each batch are its second argument.
vi.mock('../db/batch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/batch')>();
  return { ...actual, runBatch: vi.fn(actual.runBatch) };
});
const { runBatch: realRunBatch } =
  await vi.importActual<typeof import('../db/batch')>('../db/batch');

/** The `runBatch` spy, cleared and back on the real implementation. */
function batchSpy() {
  const spy = vi.mocked(runBatch);
  spy.mockReset();
  spy.mockImplementation(realRunBatch);
  return spy;
}

const WWW = 'https://www.aecintegrations.com';
// Ids chosen so BINARY order is the reverse of the slug order in the pair URLs below.
const REVIT = 'p-b-revit';
const PROCORE = 'p-a-procore';
const BENTLEY = 'v-bentley';

let t: TestDb;

beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(products).values([
    { id: REVIT, slug: 'revit', name: 'Revit', promotionStatus: 'promoted' },
    { id: PROCORE, slug: 'procore', name: 'Procore', promotionStatus: 'promoted' },
  ]);
  await t.db.insert(vendors).values({ id: BENTLEY, slug: 'bentley', companyName: 'Bentley' });
});
afterEach(() => {
  t.dispose();
  vi.restoreAllMocks();
  batchSpy();
});

async function resolveOne(url: string) {
  return (await resolveSearchConsoleUrlEntities(t.db, [url])).get(url);
}

describe('parseSearchConsoleUrl', () => {
  it('reads the three catalogue shapes on the canonical host', () => {
    expect(parseSearchConsoleUrl(`${WWW}/products/revit`)).toEqual({
      kind: 'product',
      slug: 'revit',
    });
    expect(parseSearchConsoleUrl(`${WWW}/vendors/bentley`)).toEqual({
      kind: 'vendor',
      slug: 'bentley',
    });
    expect(parseSearchConsoleUrl(`${WWW}/products/revit/integrations/procore`)).toEqual({
      kind: 'pair',
      a: 'revit',
      b: 'procore',
    });
  });

  it('ignores the query string and fragment, and strips trailing slashes', () => {
    expect(parseSearchConsoleUrl(`${WWW}/products/revit/?utm_source=x#top`)).toEqual({
      kind: 'product',
      slug: 'revit',
    });
    expect(parseSearchConsoleUrl(`${WWW}/vendors/bentley//`)).toEqual({
      kind: 'vendor',
      slug: 'bentley',
    });
  });

  it('names nothing for another host, a non-catalogue path or a broken URL', () => {
    expect(parseSearchConsoleUrl('https://demo.aecintegrations.com/products/revit')).toBeNull();
    expect(parseSearchConsoleUrl('https://aecintegrations.com/products/revit')).toBeNull();
    expect(parseSearchConsoleUrl(`${WWW}/categories/bim`)).toBeNull();
    expect(parseSearchConsoleUrl(`${WWW}/products`)).toBeNull();
    expect(parseSearchConsoleUrl(`${WWW}/products/revit/reviews`)).toBeNull();
    expect(parseSearchConsoleUrl(`${WWW}/`)).toBeNull();
    expect(parseSearchConsoleUrl('not a url')).toBeNull();
    expect(parseSearchConsoleUrl(`${WWW}/products/%E0%A4%A`)).toBeNull();
  });

  it('treats a pair page naming one slug twice as no pair', () => {
    expect(parseSearchConsoleUrl(`${WWW}/products/revit/integrations/revit`)).toBeNull();
  });
});

describe('resolveSearchConsoleUrlEntities', () => {
  it('resolves a product page and a vendor page', async () => {
    expect(await resolveOne(`${WWW}/products/revit`)).toEqual({
      ...NO_SEARCH_CONSOLE_ENTITY,
      productId: REVIT,
    });
    expect(await resolveOne(`${WWW}/vendors/bentley`)).toEqual({
      ...NO_SEARCH_CONSOLE_ENTITY,
      vendorId: BENTLEY,
    });
  });

  it('gives both pair orientations one canonical key, with product_id NULL', async () => {
    const urls = [
      `${WWW}/products/revit/integrations/procore`,
      `${WWW}/products/procore/integrations/revit`,
    ];
    const out = await resolveSearchConsoleUrlEntities(t.db, urls);
    const expected = {
      ...NO_SEARCH_CONSOLE_ENTITY,
      pairProductAId: PROCORE,
      pairProductBId: REVIT,
    };
    expect(out.get(urls[0]!)).toEqual(expected);
    expect(out.get(urls[1]!)).toEqual(expected);
  });

  it('keeps the resolved side of a pair with one unknown slug, in the first column', async () => {
    expect(await resolveOne(`${WWW}/products/nope/integrations/revit`)).toEqual({
      ...NO_SEARCH_CONSOLE_ENTITY,
      pairProductAId: REVIT,
    });
  });

  it('follows slug_redirects for a renamed product, vendor and pair side, to the end of the chain', async () => {
    await t.db.insert(slugRedirects).values([
      { entity: 'product', fromSlug: 'revit-old', toSlug: 'revit-mid' },
      { entity: 'product', fromSlug: 'revit-mid', toSlug: 'revit' },
      { entity: 'vendor', fromSlug: 'bentley-systems', toSlug: 'bentley' },
    ]);
    const urls = [
      `${WWW}/products/revit-old`,
      `${WWW}/vendors/bentley-systems`,
      `${WWW}/products/revit-old/integrations/procore`,
    ];
    const out = await resolveSearchConsoleUrlEntities(t.db, urls);
    expect(out.get(urls[0]!)).toEqual({ ...NO_SEARCH_CONSOLE_ENTITY, productId: REVIT });
    expect(out.get(urls[1]!)).toEqual({ ...NO_SEARCH_CONSOLE_ENTITY, vendorId: BENTLEY });
    expect(out.get(urls[2]!)).toEqual({
      ...NO_SEARCH_CONSOLE_ENTITY,
      pairProductAId: PROCORE,
      pairProductBId: REVIT,
    });
  });

  it('prefers a live slug over a redirect, and keys a redirect by entity kind', async () => {
    await t.db.insert(products).values({
      id: 'p-c-other',
      slug: 'other',
      name: 'Other',
      promotionStatus: 'promoted',
    });
    await t.db.insert(slugRedirects).values([
      { entity: 'product', fromSlug: 'revit', toSlug: 'other' },
      { entity: 'vendor', fromSlug: 'procore', toSlug: 'bentley' },
    ]);
    expect((await resolveOne(`${WWW}/products/revit`))?.productId).toBe(REVIT);
    expect((await resolveOne(`${WWW}/products/procore`))?.productId).toBe(PROCORE);
    expect((await resolveOne(`${WWW}/vendors/procore`))?.vendorId).toBe(BENTLEY);
  });

  it('stores NULL for an unknown slug, a retracted product and a redirect to nothing or a cycle', async () => {
    await t.db.insert(slugRedirects).values([
      { entity: 'product', fromSlug: 'gone-old', toSlug: 'gone' },
      { entity: 'product', fromSlug: 'loop-a', toSlug: 'loop-b' },
      { entity: 'product', fromSlug: 'loop-b', toSlug: 'loop-a' },
    ]);
    // A retraction deletes the product row; its old URL keeps being reported.
    await t.db.delete(products).where(eq(products.id, PROCORE));
    for (const path of [
      '/products/unknown',
      '/products/procore',
      '/products/gone-old',
      '/products/loop-a',
    ]) {
      expect(await resolveOne(`${WWW}${path}`), path).toEqual(NO_SEARCH_CONSOLE_ENTITY);
    }
    expect(await resolveOne(`${WWW}/vendors/unknown`)).toEqual(NO_SEARCH_CONSOLE_ENTITY);
  });

  it('treats a pair whose two slugs now resolve to one product as no pair', async () => {
    await t.db
      .insert(slugRedirects)
      .values({ entity: 'product', fromSlug: 'revit-lt', toSlug: 'revit' });
    expect(await resolveOne(`${WWW}/products/revit-lt/integrations/revit`)).toEqual(
      NO_SEARCH_CONSOLE_ENTITY,
    );
  });

  it('resolves query strings and trailing slashes like the bare URL, keyed by the URL as given', async () => {
    const urls = [`${WWW}/products/revit/`, `${WWW}/products/revit?hl=en`];
    const out = await resolveSearchConsoleUrlEntities(t.db, urls);
    for (const url of urls) expect(out.get(url)?.productId, url).toBe(REVIT);
  });

  it('resolves nothing on the wrong host or a non-catalogue path, and runs no query for them', async () => {
    const batch = batchSpy();
    const urls = [
      'https://demo.aecintegrations.com/products/revit',
      `${WWW}/categories/bim`,
      `${WWW}/`,
      'garbage',
    ];
    const out = await resolveSearchConsoleUrlEntities(t.db, urls);
    expect([...out.keys()]).toEqual(urls);
    for (const url of urls) expect(out.get(url), url).toEqual(NO_SEARCH_CONSOLE_ENTITY);
    expect(batch).not.toHaveBeenCalled();
  });

  it('reads every slug in one batch, chunked under the bound-parameter cap', async () => {
    const many = Array.from({ length: 250 }, (_, i) => ({
      id: `p-many-${String(i).padStart(3, '0')}`,
      slug: `many-${i}`,
      name: `Many ${i}`,
      promotionStatus: 'promoted' as const,
    }));
    for (let i = 0; i < many.length; i += 20)
      await t.db.insert(products).values(many.slice(i, i + 20));
    const batch = batchSpy();
    const select = vi.spyOn(t.db, 'select');
    const urls = [...many.map((p) => `${WWW}/products/${p.slug}`), `${WWW}/vendors/bentley`];
    const out = await resolveSearchConsoleUrlEntities(t.db, urls);
    expect(batch).toHaveBeenCalledTimes(1);
    // The redirect map, three product chunks, one vendor chunk, two redirect-target reads.
    expect(select).toHaveBeenCalledTimes(7);
    expect(out.get(`${WWW}/products/many-249`)?.productId).toBe('p-many-249');
    expect(out.get(`${WWW}/vendors/bentley`)?.vendorId).toBe(BENTLEY);
  });
});
