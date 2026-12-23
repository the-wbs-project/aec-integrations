import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { searchConsoleUrlStatus } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { readGoogleIndexStatus } from './google-index-status';

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

const row = {
  engine: 'google' as const,
  url: 'https://www.aecintegrations.com/products/a',
  host: 'www.aecintegrations.com',
  verdict: 'NEUTRAL' as string | null,
  coverageState: 'URL is unknown to Google',
  checkedAt: '2026-12-20T22:01:00.000Z',
};

describe('readGoogleIndexStatus', () => {
  it('returns the stored answer, and unavailable for a page never inspected', async () => {
    await t.db.insert(searchConsoleUrlStatus).values(row);
    const got = await readGoogleIndexStatus(t.db, ['/products/a', '/products/b']);
    expect(Object.fromEntries(got)).toEqual({
      '/products/a': {
        verdict: 'NEUTRAL',
        coverage_state: 'URL is unknown to Google',
        last_crawled_at: null,
        google_canonical: null,
        checked_at: '2026-12-20T22:01:00.000Z',
      },
      '/products/b': { unavailable: 'not_inspected' },
    });
  });

  it('answers a path with a trailing slash, under the path as given', async () => {
    await t.db
      .insert(searchConsoleUrlStatus)
      .values([row, { ...row, url: 'https://www.aecintegrations.com/', verdict: 'PASS' }]);
    const got = await readGoogleIndexStatus(t.db, ['/products/a/', '/products/a', '/']);
    expect([...got.keys()]).toEqual(['/products/a/', '/products/a', '/']);
    expect(got.get('/products/a/')).toMatchObject({ verdict: 'NEUTRAL' });
    expect(got.get('/products/a')).toMatchObject({ verdict: 'NEUTRAL' });
    expect(got.get('/')).toMatchObject({ verdict: 'PASS' });
  });

  it('never answers from another engine or from a row with no verdict', async () => {
    await t.db.insert(searchConsoleUrlStatus).values([
      { ...row, engine: 'bing', verdict: 'PASS' },
      { ...row, url: `${row.url}2`, verdict: null },
    ]);
    const got = await readGoogleIndexStatus(t.db, ['/products/a', '/products/a2']);
    expect([...got.values()]).toEqual([
      { unavailable: 'not_inspected' },
      { unavailable: 'not_inspected' },
    ]);
  });

  it('takes more pages than D1 has bound parameters, and an empty list', async () => {
    await t.db.insert(searchConsoleUrlStatus).values(row);
    const many = Array.from({ length: 500 }, (_, i) => `/products/x${i}`);
    const got = await readGoogleIndexStatus(t.db, [...many, '/products/a']);
    expect(got.size).toBe(501);
    expect(got.get('/products/a')).toMatchObject({ verdict: 'NEUTRAL' });
    expect((await readGoogleIndexStatus(t.db, [])).size).toBe(0);
  });
});
