/**
 * AECI-2468: every read of `stack_items` by account uses `stack_items_profile_group_idx`.
 *
 * Both unique indexes on `stack_items` are partial (`group_id IS NOT NULL`, and
 * `group_id IS NULL`), so SQLite can use neither for `WHERE profile_id = ?` on its own.
 * Until migration `0153` the list read, the item cap, the match subquery, the employer
 * script's count and the erasure delete each scanned the whole table. This spec plans
 * each statement the way `live-integration-count.spec.ts` does, and plans the same
 * statements on the schema before `0153` to prove the pin fails without the index.
 * The reads that name a group could already use the partial unique index. AECI-2564
 * adds several groups, the scope check and the "Most matches" order to them.
 */
import { ProductsListQuerySchema } from '@aeci/shared';
import { count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { stackItems } from '../db/schema';
import { makeTestDb, migrationFiles, type TestDb } from '../test/d1';
import { readMyStack, stackErasureStatements, stackLimitSentinel } from './my-stack';
import {
  listedStackProductIds,
  readStackProductsByMatches,
  readStackScopeGroups,
  stackPartnerWhere,
} from './my-stack-matches';
import { stackCountsQuery } from './stack-employer-deletion';

const INDEX = 'stack_items_profile_group_idx';
const MIGRATION = migrationFiles().find((f) => f.includes('0153_'))!;
const ME = '00000000-0000-4000-8000-000000000900';
const GROUP = '00000000-0000-4000-8000-000000000031';
const GROUP_2 = '00000000-0000-4000-8000-000000000032';

interface Planned {
  sql: string;
  plan: string[];
}

/** The plan lines of one statement, as SQLite reports them. */
function explain(t: TestDb, query: { sql: string; params: unknown[] }): Planned {
  const rows = t.raw.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params) as Array<{
    detail: string;
  }>;
  return { sql: query.sql, plan: rows.map((r) => r.detail.trim()) };
}

/** Every statement `fn` sends that touches `stack_items`, planned. */
async function plansOf(t: TestDb, fn: () => Promise<unknown>): Promise<Planned[]> {
  const recorded: string[] = [];
  const original = t.raw.prepare.bind(t.raw);
  const holder = t.raw as unknown as { prepare: typeof t.raw.prepare };
  holder.prepare = ((source: string) => {
    recorded.push(source);
    return original(source);
  }) as typeof t.raw.prepare;
  try {
    await fn();
  } finally {
    holder.prepare = original;
  }
  return [...new Set(recorded)]
    .filter((source) => source.includes('stack_items'))
    .map((source) =>
      // Planning needs a value per placeholder, not a real one.
      explain(t, { sql: source, params: Array(source.split('?').length - 1).fill(ME) }),
    );
}

/** The statements that read or delete `stack_items` by account, each planned on `t`. */
async function accountReads(t: TestDb): Promise<Record<string, Planned[]>> {
  return {
    'the list read (readMyStack)': await plansOf(t, () => readMyStack(t.db, ME)),
    'the item count (routes/my-stack.ts)': [
      explain(
        t,
        t.db.select({ n: count() }).from(stackItems).where(eq(stackItems.profileId, ME)).toSQL(),
      ),
    ],
    'the item cap (stackLimitSentinel)': [
      explain(t, (stackLimitSentinel(t.db, ME, 'items') as unknown as Sqlable).toSQL()),
    ],
    'the match subquery (listedStackProductIds)': [
      explain(t, listedStackProductIds(t.db, ME).toSQL()),
    ],
    'the match subquery, one group': [explain(t, listedStackProductIds(t.db, ME, [GROUP]).toSQL())],
    // AECI-2564: several ticked groups, the scope check, and "Most matches" order.
    'the match subquery, several groups': [
      explain(t, listedStackProductIds(t.db, ME, [GROUP, GROUP_2]).toSQL()),
    ],
    'the scope check (readStackScopeGroups)': await plansOf(t, () =>
      readStackScopeGroups(t.db, ME, [GROUP, GROUP_2]),
    ),
    'the most-matches page (readStackProductsByMatches)': await plansOf(t, () =>
      readStackProductsByMatches(
        t.db,
        ME,
        ProductsListQuerySchema.parse({ stack_sort: 'matches' }),
        { groupIds: [GROUP, GROUP_2], match: 'any' },
        stackPartnerWhere(t.db, ME, [GROUP, GROUP_2]),
      ),
    ),
    "the employer script's count (stackCountsQuery)": [
      explain(t, stackCountsQuery(t.db, [ME]).toSQL()),
    ],
    'the erasure delete (stackErasureStatements)': [
      explain(t, (stackErasureStatements(t.db, ME)[0] as unknown as Sqlable).toSQL()),
    ],
  };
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

/** A plan line that seeks an index whose first column is `profile_id`. */
const BY_PROFILE = /^SEARCH .* USING (COVERING )?INDEX \S+ \(profile_id=\?/;

/** The plan lines that visit `stack_items`. */
const stackItemLines = (planned: Planned): string[] =>
  planned.plan.filter((line) => /\bstack_items\b/.test(line));

describe('AECI-2468: stack_items reads by account', () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await makeTestDb();
  });
  afterAll(() => t.dispose());

  it('migration 0153 is one CREATE INDEX and nothing else', () => {
    expect(MIGRATION).toBeDefined();
    const indexes = t.raw
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`)
      .all(INDEX) as Array<{ sql: string }>;
    expect(indexes).toHaveLength(1);
    expect(indexes[0]!.sql).toMatch(/ON `stack_items` \(`profile_id`,`group_id`\)$/);
    expect(indexes[0]!.sql).not.toMatch(/WHERE/i); // plain, not partial
  });

  it('never scans stack_items, and reaches it through an index on profile_id', async () => {
    const reads = await accountReads(t);
    for (const [name, planned] of Object.entries(reads)) {
      expect(planned.length, name).toBeGreaterThan(0);
      for (const p of planned) {
        const lines = stackItemLines(p);
        expect(lines.length, `${name}: ${p.plan.join(' | ')}`).toBeGreaterThan(0);
        for (const line of lines) {
          expect(line, name).not.toMatch(/^SCAN/);
          expect(line, name).toMatch(BY_PROFILE);
        }
      }
    }
  });

  it('a read with no group filter uses the new index by name', async () => {
    const reads = await accountReads(t);
    for (const name of Object.keys(reads).filter((n) => !NAMES_A_GROUP.includes(n))) {
      for (const p of reads[name]!) {
        for (const line of stackItemLines(p)) expect(line, name).toContain(INDEX);
      }
    }
  });

  it('before 0153 none of those reads could reach stack_items by profile_id', async () => {
    const before = await makeTestDb({ upToExclusive: MIGRATION });
    try {
      const reads = await accountReads(before);
      // Each one scanned the table, or probed it once per product.
      const byAccount = Object.entries(reads).filter(([, planned]) =>
        planned.every((p) => stackItemLines(p).every((line) => BY_PROFILE.test(line))),
      );
      expect(byAccount.map(([name]) => name)).toEqual(NAMES_A_GROUP);
      const scans = Object.values(reads)
        .flat()
        .flatMap(stackItemLines)
        .filter((line) => /^SCAN/.test(line));
      expect(scans.length).toBeGreaterThan(0);
    } finally {
      before.dispose();
    }
  });
});
