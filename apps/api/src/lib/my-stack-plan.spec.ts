/**
 * AECI-2468: every read of `stack_items` by account uses `stack_items_profile_group_idx`.
 *
 * Both unique indexes on `stack_items` are partial (`group_id IS NOT NULL`, and
 * `group_id IS NULL`), so the database can use neither for `WHERE profile_id = ?` on its
 * own. Until migration `0153` the list read, the item cap, the match subquery, the
 * employer script's count and the erasure delete each scanned the whole table. This spec
 * plans each statement on tables with realistic statistics, and plans the same
 * statements with the index dropped to prove the pin fails without it. (On D1 it read SQLite's EXPLAIN QUERY PLAN and replayed the
 * migrations up to 0153. AECI-2624 ports it to Postgres.)
 * The reads that name a group could already use the partial unique index. AECI-2564
 * adds several groups, the scope check and the "Most matches" order to them.
 */
import { ProductsListQuerySchema } from '@aeci/shared';
import { count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { stackItems } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import { readMyStack, stackErasureStatements, stackLimitSentinel } from './my-stack';
import {
  listedStackProductIds,
  readStackProductsByMatches,
  readStackScopeGroups,
  stackPartnerWhere,
} from './my-stack-matches';
import { stackCountsQuery } from './stack-employer-deletion';

const INDEX = 'stack_items_profile_group_idx';
const ME = '00000000-0000-4000-8000-000000000900';
const GROUP = '00000000-0000-4000-8000-000000000031';
const GROUP_2 = '00000000-0000-4000-8000-000000000032';

/** One visit to `stack_items` in a plan: a sequential scan, or an index and its condition. */
interface Access {
  node: string;
  index: string | null;
  cond: string | null;
}

interface Planned {
  sql: string;
  accesses: Access[];
}

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Plans?: PlanNode[];
}

/** Every visit the plan makes to `stack_items`. A bitmap index scan names only its
 *  index, so an index named `stack_items_…` counts as a visit to the table. */
function stackItemAccesses(node: PlanNode, out: Access[] = []): Access[] {
  const type = node['Node Type'];
  const onTable = node['Relation Name'] === 'stack_items';
  if (type === 'Seq Scan' && onTable) out.push({ node: type, index: null, cond: null });
  if ((type === 'Index Scan' || type === 'Index Only Scan') && onTable) {
    out.push({ node: type, index: node['Index Name']!, cond: node['Index Cond'] ?? null });
  }
  if (type === 'Bitmap Index Scan' && node['Index Name']!.startsWith('stack_items_')) {
    out.push({ node: type, index: node['Index Name']!, cond: node['Index Cond'] ?? null });
  }
  for (const child of node.Plans ?? []) stackItemAccesses(child, out);
  return out;
}

/** The plan of one statement, read from EXPLAIN's JSON form. */
async function explain(t: TestDb, query: { sql: string; params: unknown[] }): Promise<Planned> {
  // The client parses no JSON (`db/client.ts`), so the plan arrives as text.
  const rows = await t.all<{ 'QUERY PLAN': string }>(
    `EXPLAIN (FORMAT JSON) ${query.sql}`,
    ...query.params,
  );
  const [{ Plan: plan }] = JSON.parse(rows[0]!['QUERY PLAN']) as [{ Plan: PlanNode }];
  return { sql: query.sql, accesses: stackItemAccesses(plan) };
}

/** Every statement `fn` sends that touches `stack_items`, with its parameters. */
async function recordedBy(
  t: TestDb,
  fn: () => Promise<unknown>,
): Promise<Array<{ sql: string; params: unknown[] }>> {
  const recorded = new Map<string, unknown[]>();
  const stop = t.onStatement((source, params) => {
    if (source.includes('stack_items') && !recorded.has(source)) recorded.set(source, params);
  });
  try {
    await fn();
  } finally {
    stop();
  }
  return [...recorded].map(([sql, params]) => ({ sql, params }));
}

/** The statements that read or delete `stack_items` by account. */
async function accountStatements(
  t: TestDb,
): Promise<Record<string, Array<{ sql: string; params: unknown[] }>>> {
  return {
    'the list read (readMyStack)': await recordedBy(t, () => readMyStack(t.db, ME)),
    'the item count (routes/my-stack.ts)': [
      t.db.select({ n: count() }).from(stackItems).where(eq(stackItems.profileId, ME)).toSQL(),
    ],
    'the item cap (stackLimitSentinel)': [
      (stackLimitSentinel(t.db, ME, 'items') as unknown as Sqlable).toSQL(),
    ],
    'the match subquery (listedStackProductIds)': [listedStackProductIds(t.db, ME).toSQL()],
    'the match subquery, one group': [listedStackProductIds(t.db, ME, [GROUP]).toSQL()],
    // AECI-2564: several ticked groups, the scope check, and "Most matches" order.
    'the match subquery, several groups': [
      listedStackProductIds(t.db, ME, [GROUP, GROUP_2]).toSQL(),
    ],
    'the scope check (readStackScopeGroups)': await recordedBy(t, () =>
      readStackScopeGroups(t.db, ME, [GROUP, GROUP_2]),
    ),
    'the most-matches page (readStackProductsByMatches)': await recordedBy(t, () =>
      readStackProductsByMatches(
        t.db,
        ME,
        ProductsListQuerySchema.parse({ stack_sort: 'matches' }),
        { groupIds: [GROUP, GROUP_2], match: 'any' },
        stackPartnerWhere(t.db, ME, [GROUP, GROUP_2]),
      ),
    ),
    "the employer script's count (stackCountsQuery)": [stackCountsQuery(t.db, [ME]).toSQL()],
    'the erasure delete (stackErasureStatements)': [
      (stackErasureStatements(t.db, ME)[0] as unknown as Sqlable).toSQL(),
    ],
  };
}

/**
 * Enough accounts that one account's rows are a small slice of `stack_items`: 400
 * accounts with 20 items each, half in a group. Postgres plans from table statistics,
 * and on an empty table it scans whatever the indexes, so the statistics come from this
 * data and an ANALYZE.
 */
const POPULATE = `
  INSERT INTO products (id, slug, name, created_at, updated_at)
    SELECT 'prod-' || n, 'prod-' || n, 'Prod ' || n, '2026-01-01', '2026-01-01'
    FROM generate_series(1, 200) AS n;
  INSERT INTO profiles (id, created_at, updated_at)
    SELECT 'acct-' || n, '2026-01-01', '2026-01-01' FROM generate_series(1, 400) AS n
    UNION ALL SELECT '${ME}', '2026-01-01', '2026-01-01';
  INSERT INTO stack_groups (id, profile_id, label, position, created_at, updated_at)
    SELECT p.id || '-g' || g, p.id, 'G' || g, g, '2026-01-01', '2026-01-01'
    FROM profiles p, generate_series(0, 2) AS g;
  INSERT INTO stack_items (id, profile_id, product_id, group_id, added_at)
    SELECT p.id || '-i' || i, p.id, 'prod-' || (1 + (abs(hashtext(p.id)) + i) % 200),
           CASE WHEN i % 2 = 0 THEN p.id || '-g' || (i % 3) END, '2026-01-01'
    FROM profiles p, generate_series(1, 20) AS i;
  ANALYZE products; ANALYZE profiles; ANALYZE stack_groups; ANALYZE stack_items;
`;

/** Plan every account statement on the populated tables. `ddl` runs first. The data,
 *  the statistics and the DDL are in one transaction that rolls back. */
async function accountReads(t: TestDb, ddl = ''): Promise<Record<string, Planned[]>> {
  const statements = await accountStatements(t);
  const rollback = new Error('rollback');
  const planned: Record<string, Planned[]> = {};
  await t
    .transaction(async () => {
      await t.exec(`${POPULATE} ${ddl}`);
      for (const [name, list] of Object.entries(statements)) {
        planned[name] = [];
        for (const q of list) planned[name].push(await explain(t, q));
      }
      throw rollback;
    })
    .catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
  return planned;
}

/**
 * The reads that name a group. They reach `stack_items` by `profile_id` through the
 * partial unique index, which they could before 0153 too.
 */
const NAMES_A_GROUP = [
  'the match subquery, one group',
  'the match subquery, several groups',
  'the scope check (readStackScopeGroups)',
  'the most-matches page (readStackProductsByMatches)',
];

interface Sqlable {
  toSQL(): { sql: string; params: unknown[] };
}

/** A visit through an index whose condition pins `profile_id`. */
const byProfile = (a: Access): boolean => a.index !== null && /\bprofile_id = /.test(a.cond ?? '');

const show = (p: Planned) =>
  p.accesses.map((a) => `${a.node} ${a.index ?? ''} ${a.cond ?? ''}`).join(' | ');

describe('AECI-2468: stack_items reads by account', () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await makeTestDb();
  });
  afterAll(() => t.dispose());

  it('the baseline carries the index on (profile_id, group_id), plain, not partial', async () => {
    const indexes = await t.all<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = ?`,
      INDEX,
    );
    expect(indexes).toHaveLength(1);
    expect(indexes[0]!.indexdef).toMatch(
      /ON public\.stack_items USING btree \(profile_id, group_id\)$/,
    );
    expect(indexes[0]!.indexdef).not.toMatch(/WHERE/i); // plain, not partial
  });

  it('never scans stack_items, and reaches it through an index on profile_id', async () => {
    const reads = await accountReads(t);
    for (const [name, planned] of Object.entries(reads)) {
      expect(planned.length, name).toBeGreaterThan(0);
      for (const p of planned) {
        expect(p.accesses.length, `${name}: ${show(p)}`).toBeGreaterThan(0);
        for (const a of p.accesses) {
          expect(a.node, `${name}: ${show(p)}`).not.toBe('Seq Scan');
          expect(byProfile(a), `${name}: ${show(p)}`).toBe(true);
        }
      }
    }
  });

  it('a read with no group filter uses the new index by name', async () => {
    const reads = await accountReads(t);
    for (const name of Object.keys(reads).filter((n) => !NAMES_A_GROUP.includes(n))) {
      for (const p of reads[name]!) {
        for (const a of p.accesses) expect(a.index, `${name}: ${show(p)}`).toBe(INDEX);
      }
    }
  });

  it('without the index none of those reads could reach stack_items by profile_id', async () => {
    // Stands in for the schema before migration 0153, which the Postgres baseline cannot
    // replay: the same statements planned with the index dropped, in a rolled-back
    // transaction.
    const reads = await accountReads(t, `DROP INDEX ${INDEX};`);
    // Each one scanned the table, or probed it once per product.
    const byAccount = Object.entries(reads).filter(([, planned]) =>
      planned.every((p) => p.accesses.every(byProfile)),
    );
    expect(byAccount.map(([name]) => name)).toEqual(NAMES_A_GROUP);
    const scans = Object.values(reads)
      .flat()
      .flatMap((p) => p.accesses)
      .filter((a) => a.node === 'Seq Scan');
    expect(scans.length).toBeGreaterThan(0);
  });
});
