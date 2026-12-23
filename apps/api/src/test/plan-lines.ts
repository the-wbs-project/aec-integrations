/**
 * Postgres query plans as the lines the old SQLite plan specs read (AECI-2625).
 *
 * The index-discipline specs asserted on `EXPLAIN QUERY PLAN` lines such as
 * `SEARCH audit_log USING INDEX audit_log_entity_idx (entity_type=?)` and
 * `SCAN audit_log`. This runs Postgres `EXPLAIN (FORMAT JSON)` on the same SQL and
 * prints one line per access to `table` in that vocabulary, so the assertions keep
 * their meaning:
 *
 * - `Seq Scan` reads every row: `SCAN <table>`.
 * - An index scan with an `Index Cond` seeks a range: `SEARCH <table> USING INDEX <name>`.
 *   A `Bitmap Index Scan` always has one. An index-only scan says `COVERING INDEX`.
 * - An index scan with no `Index Cond` walks the whole index:
 *   `SCAN <table> USING INDEX <name>`.
 *
 * The plan runs with `enable_seqscan = off`, in a transaction that ends with the call.
 * A test table holds a few rows, and on so few the planner reads the heap even when an
 * index fits. Turning the sequential scan off asks which index the query CAN use. A query
 * no index serves still plans as a `Seq Scan`, which is the failure these specs look for.
 *
 * `seekOnly` also turns off plain and index-only scans, leaving bitmap scans, which
 * always seek. Use it where the spec asks whether every leg CAN seek, and the planner's
 * pick on a few rows is a different question: with no statistics, a `LIMIT` page may
 * walk the `ORDER BY` index and filter, a plan it would not pick on a full table.
 */

import type { TestDb } from './d1';

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Plans?: PlanNode[];
}

export async function planLines(
  t: TestDb,
  query: { sql: string; params: unknown[] },
  table: string,
  opts: { seekOnly?: boolean } = {},
): Promise<string[]> {
  const rows = await t.transaction(async () => {
    await t.run('SET LOCAL enable_seqscan = off');
    if (opts.seekOnly) {
      await t.run('SET LOCAL enable_indexscan = off');
      await t.run('SET LOCAL enable_indexonlyscan = off');
    }
    return t.all<{ 'QUERY PLAN': string | [{ Plan: PlanNode }] }>(
      `EXPLAIN (FORMAT JSON) ${query.sql}`,
      ...query.params,
    );
  });
  const lines: string[] = [];
  const walk = (node: PlanNode, heap: string | undefined) => {
    const type = node['Node Type'];
    const relation = node['Relation Name'];
    if (type === 'Seq Scan' && relation === table) {
      lines.push(`SCAN ${table}`);
    } else if ((type === 'Index Scan' || type === 'Index Only Scan') && relation === table) {
      const covering = type === 'Index Only Scan' ? 'COVERING ' : '';
      const verb = node['Index Cond'] ? 'SEARCH' : 'SCAN';
      lines.push(`${verb} ${table} USING ${covering}INDEX ${node['Index Name']}`);
    } else if (type === 'Bitmap Index Scan' && heap === table) {
      lines.push(`SEARCH ${table} USING INDEX ${node['Index Name']}`);
    }
    const nextHeap = type === 'Bitmap Heap Scan' ? relation : heap;
    for (const child of node.Plans ?? []) walk(child, nextHeap);
  };
  // The client parses no JSON, so the plan may arrive as text.
  const raw = rows[0]!['QUERY PLAN'];
  const doc = (typeof raw === 'string' ? JSON.parse(raw) : raw) as [{ Plan: PlanNode }];
  walk(doc[0].Plan, undefined);
  return lines;
}
