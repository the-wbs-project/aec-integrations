import { describe, expect, it } from 'vitest';

import { makeApiStub } from '../test/api-stub';
import { seedCatalog } from '../test/catalog-fixture';
import { readSourceWithoutComments } from '../test/source-scan';
import { buildCorpus } from './corpus';
import { readOnlyD1, ReadOnlyD1Error, readOnlyViolation, withReadOnlyDb } from './read-only-d1';

/** AECI-2667: the runtime guard on the production D1 binding. */

describe('readOnlyViolation', () => {
  it.each([
    'SELECT 1',
    'select p.slug from products p where p.slug = ?',
    '  \n  SELECT 1',
    '-- a note\nSELECT 1',
    '/* a note */ SELECT 1',
    'WITH x AS (SELECT 1) SELECT * FROM x',
    'SELECT 1;',
    'SELECT p.updated_at FROM products p',
  ])('allows the read %j', (sql) => {
    expect(readOnlyViolation(sql)).toBeNull();
  });

  it.each([
    ['UPDATE products SET name = ?', 'does not start'],
    ['delete from products', 'does not start'],
    ['INSERT INTO products (id) VALUES (?)', 'does not start'],
    ['PRAGMA foreign_keys = OFF', 'does not start'],
    ['DROP TABLE products', 'does not start'],
    ['WITH x AS (SELECT 1) DELETE FROM products', 'write SQL'],
    ['with x as (select 1) update products set name = ?', 'write SQL'],
    ['WITH x AS (SELECT 1) INSERT INTO products SELECT * FROM x', 'write SQL'],
    ['SELECT 1; DROP TABLE products', 'write SQL'],
    ['SELECT 1; SELECT 2', 'more than one statement'],
    ['', 'does not start'],
  ])('refuses %j', (sql, why) => {
    expect(readOnlyViolation(sql)).toContain(why);
  });
});

describe('readOnlyD1', () => {
  it('runs a read through to D1', async () => {
    const t = await seedCatalog();
    const db = readOnlyD1(t.db);
    const row = await db
      .prepare('SELECT name FROM products WHERE slug = ?')
      .bind('zoho')
      .first<{ name: string }>();
    expect(row).toEqual({ name: 'Zoho' });
    t.dispose();
  });

  it('throws on a write before D1 sees it, and the row is unchanged', async () => {
    const t = await seedCatalog();
    const db = readOnlyD1(t.db);
    expect(() => db.prepare("UPDATE products SET name = 'x' WHERE slug = 'zoho'")).toThrow(
      ReadOnlyD1Error,
    );
    expect(t.raw.prepare("SELECT name FROM products WHERE slug = 'zoho'").get()).toEqual({
      name: 'Zoho',
    });
    t.dispose();
  });

  it('refuses batch, exec, dump and withSession', async () => {
    const t = await seedCatalog();
    const db = readOnlyD1(t.db);
    expect(() => db.batch([])).toThrow(ReadOnlyD1Error);
    expect(() => db.exec('SELECT 1')).toThrow(ReadOnlyD1Error);
    expect(() => db.dump()).toThrow(ReadOnlyD1Error);
    expect(() => db.withSession()).toThrow(ReadOnlyD1Error);
    t.dispose();
  });

  it("lets the reindex corpus's reads through", async () => {
    const t = await seedCatalog();
    expect((await buildCorpus(readOnlyD1(t.db))).length).toBeGreaterThan(0);
    t.dispose();
  });

  it('wraps once', async () => {
    const t = await seedCatalog();
    const db = readOnlyD1(t.db);
    expect(readOnlyD1(db)).toBe(db);
    t.dispose();
  });
});

describe('withReadOnlyDb', () => {
  it('replaces DB and keeps every other binding as it was', async () => {
    const t = await seedCatalog();
    const api = makeApiStub(() => ({ status: 404, body: {} })).fetcher;
    const env = withReadOnlyDb({ DB: t.db, API: api, API_BASE_URL: 'https://x' });
    expect(env.API).toBe(api);
    expect(env.API_BASE_URL).toBe('https://x');
    expect(() => env.DB.prepare('DELETE FROM products')).toThrow(ReadOnlyD1Error);
    t.dispose();
  });

  it('wraps the tool registry and the Worker routes', () => {
    // Guards: a later edit that hands the tools or the routes the raw binding.
    // Every tool spec in `src/tools/index.spec.ts` runs through the wrapped
    // registry, which proves the wrapper lets each tool's real SQL through.
    const tools = readSourceWithoutComments(new URL('../tools/index.ts', import.meta.url));
    expect(tools).toMatch(/const env = withReadOnlyDb\(deps\);/);
    expect(tools).not.toMatch(/\bdeps\.DB\b/);
    const app = readSourceWithoutComments(new URL('../app.ts', import.meta.url));
    expect(app).toMatch(/c\.env = withReadOnlyDb\(c\.env\);/);
    expect(app.indexOf('withReadOnlyDb(c.env)')).toBeLessThan(app.indexOf("app.route('/admin'"));
  });

  it('leaves an env with no DB alone', () => {
    const env = { DB: undefined as unknown as D1Database };
    expect(withReadOnlyDb(env)).toBe(env);
  });
});
