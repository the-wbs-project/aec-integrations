/**
 * AECI-2659: every statement of the My stack match reads stays inside the D1 read budget
 * (`D1_READ_BUDGET_ROWS`, `docs/OBSERVABILITY.md` "D1 query cost") for the largest stack a
 * reader can save, on a catalog the size of production.
 *
 * It measures D1's own `meta.rows_read` on a real local D1 (`test/local-d1.ts`), because
 * a query plan does not show it: D1 counts a probe into a subquery's result, and a row
 * sorted for a `GROUP BY`, as a row read. Running on D1 also holds each statement to the
 * 100 bound parameters D1 allows, which better-sqlite3 does not. "All" over 13 or more
 * groups went over that and answered 500 until AECI-2659.
 *
 * To print the numbers and the plans, per statement:
 *
 *     MY_STACK_COST_REPORT=1 pnpm --filter @aeci/api exec vitest run \
 *       src/lib/my-stack-read-cost.spec.ts --disable-console-intercept
 *
 * If a statement goes over, fix the query. If the catalog has grown past what one
 * statement can read, split the statement. Do not add it to `D1_BUDGET_ALLOWLIST`: these
 * run on a reader's request.
 */

import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Env } from '../env';
import { errorHandler } from '../errors';
import {
  createStackMatchesHandler,
  createStackProductFacetsHandler,
  createStackProductsHandler,
} from '../routes/my-stack';
import { makeTestDb } from '../test/d1';
import { fakeExecutionContext, TEST_ENV } from '../test/helpers';
import { makeLocalD1, type LocalD1, type MeasuredStatement } from '../test/local-d1';
import {
  categorySlug,
  PRODUCTION_SIZE,
  productId,
  seedCatalog,
  seededRandom,
  seedStack,
  STACK_OWNER,
  type StackShape,
} from '../test/my-stack-catalog';
import type { AuthzVariables } from './authz';
import { D1_BUDGET_ALLOWLIST, D1_READ_BUDGET_ROWS } from './d1-insights';

const REPORT = process.env.MY_STACK_COST_REPORT === '1';

/** The stacks AECI-2564 measured, and the worst case: the 200 most connected products. */
const CASES: ReadonlyArray<{ name: string; hubs: number; stack: StackShape }> = [
  { name: '40 items, 5 groups', hubs: 1, stack: { items: 40, groups: 5, pick: (i) => 9 + i * 2 } },
  {
    name: '200 items, 20 groups',
    hubs: 1,
    stack: { items: 200, groups: 20, pick: (i) => 9 + i * 2 },
  },
  {
    name: '200 items, 20 groups, the most connected products',
    hubs: 2.5,
    stack: { items: 200, groups: 20, pick: (i) => PRODUCTION_SIZE.hidden + i },
  },
];

const oneLine = (sql: string) => sql.replace(/\s+/g, ' ').trim();

/** The request paths to measure, by name. */
function readsFor(groupIds: readonly string[]): Record<string, string> {
  const two = `group_ids=${groupIds.slice(0, 2).join(',')}`;
  const every = `group_ids=${groupIds.join(',')}`;
  const page = (size: number) =>
    Array.from({ length: size }, (_, i) => productId(PRODUCTION_SIZE.hidden + i)).join(',');
  return {
    'list, whole stack': '/list',
    'list, whole stack, by name': '/list?sort=name',
    'list, whole stack, by update': '/list?sort=updated',
    'list, whole stack, by rating': '/list?sort=rating',
    'list, whole stack, 100 a page': '/list?perPage=100',
    'list, whole stack, one category': `/list?category=${categorySlug(3)}`,
    'list, one group': `/list?group_ids=${groupIds[0]}`,
    'list, two groups, any': `/list?${two}`,
    'list, two groups, all': `/list?${two}&group_match=all`,
    'list, every group, any': `/list?${every}`,
    'list, every group, all': `/list?${every}&group_match=all`,
    'most matches, whole stack': '/list?stack_sort=matches',
    'most matches, 100 a page': '/list?stack_sort=matches&perPage=100',
    'most matches, two groups, any': `/list?${two}&stack_sort=matches`,
    'most matches, two groups, all': `/list?${two}&group_match=all&stack_sort=matches`,
    'facets, whole stack': '/facets',
    'facets, whole stack, one category': `/facets?category=${categorySlug(3)}`,
    'facets, two groups, any': `/facets?${two}`,
    'facets, two groups, all': `/facets?${two}&group_match=all`,
    'facets, every group, all': `/facets?${every}&group_match=all`,
    'matches, 24 products': `/matches?product_ids=${page(24)}`,
    'matches, 100 products': `/matches?product_ids=${page(100)}`,
  };
}

describe.each(CASES)('My stack rows read: $name', ({ name, hubs, stack }) => {
  let d1: LocalD1 | undefined;
  const measured = new Map<string, MeasuredStatement[]>();

  beforeAll(async () => {
    const t = await makeTestDb();
    await seedCatalog(t, { ...PRODUCTION_SIZE, hubs }, seededRandom(1));
    const { groupIds } = await seedStack(t, stack);
    d1 = await makeLocalD1(t);
    t.dispose();

    const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
    app.onError(errorHandler());
    app.use('*', async (c, next) => {
      c.set('auth', { userId: STACK_OWNER } as AuthzVariables['auth']);
      await next();
    });
    app.get('/list', createStackProductsHandler(d1.factory) as never);
    app.get('/facets', createStackProductFacetsHandler(d1.factory) as never);
    app.get('/matches', createStackMatchesHandler(d1.factory) as never);
    for (const [read, path] of Object.entries(readsFor(groupIds))) {
      const statements = await d1.measure(async () => {
        const res = await app.request(path, {}, TEST_ENV, fakeExecutionContext());
        expect(res.status, read).toBe(200);
      });
      measured.set(read, statements);
    }
    if (REPORT) console.log(report(name, measured));
  }, 120_000);

  afterAll(() => d1?.dispose());

  it('every statement is under the budget, and none is exempt from it', () => {
    for (const [read, statements] of measured) {
      expect(statements.length, read).toBeGreaterThan(0);
      for (const { sql, rowsRead } of statements) {
        const text = oneLine(sql).toLowerCase();
        expect(rowsRead, `${read}: ${text}`).toBeLessThan(D1_READ_BUDGET_ROWS);
        expect(
          D1_BUDGET_ALLOWLIST.filter(({ match }) => text.includes(match)),
          text,
        ).toEqual([]);
      }
    }
  });

  it('a request reads each edge table twice at most, once from each end', () => {
    for (const [read, statements] of measured) {
      for (const table of ['integrations', 'connector_evidenced_pairs']) {
        const from = new RegExp(`\\bfrom "${table}"`, 'g');
        const reads = statements.flatMap((s) => s.sql.match(from) ?? []);
        expect(reads.length, `${read}: ${table}`).toBe(2);
      }
    }
  });

  it('no statement scans the edges, the catalog or the saved items', () => {
    const scan = /^SCAN (integrations|connector_evidenced_pairs|products|stack_items|claims)$/;
    for (const [read, statements] of measured) {
      for (const { sql, plan } of statements) {
        expect(
          plan.filter((step) => scan.test(step)),
          `${read}: ${oneLine(sql)}`,
        ).toEqual([]);
      }
    }
  });
});

/** The cost of each request and statement, then the plan of each distinct statement. */
function report(name: string, measured: ReadonlyMap<string, readonly MeasuredStatement[]>): string {
  const lines = [`\n## ${name}`];
  const plans = new Map<string, MeasuredStatement>();
  for (const [read, statements] of measured) {
    const rows = statements.map((s) => s.rowsRead);
    lines.push(`${read}: ${rows.reduce((a, b) => a + b, 0)} [${rows.join(', ')}]`);
    for (const s of statements) {
      const known = plans.get(s.sql);
      if (!known || known.rowsRead < s.rowsRead) plans.set(s.sql, s);
    }
  }
  for (const { sql, rowsRead, plan } of plans.values()) {
    lines.push(`\n${rowsRead} ${oneLine(sql)}`, ...plan.map((step) => `    ${step}`));
  }
  return lines.join('\n');
}
