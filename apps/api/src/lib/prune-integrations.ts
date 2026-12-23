/**
 * Prune orphaned `integrations` rows, with their claims and attestations (AECI-2637,
 * DRAFT for the AECI-2594 move). The Postgres port of the `apps/datatool` prune route,
 * which was itself the Worker port of
 * `scripts/ops/2026-08-orphan-integration-cleanup/cleanup.sh`. The CLI is
 * `scripts/prune-integrations.ts` (`ops:prune-integrations`).
 *
 * **What an orphan is.** A row that no upstream record points at: no integration record
 * in the review app holds its id in `supabase_integration_id`. Promote keys identity on
 * the caller-supplied `supabaseId`, so such a row is unreachable. No promote will update
 * it and nothing will delete it. It renders as a duplicate mechanism card on the pair page.
 *
 * **The id list is an input.** Deciding orphan-hood needs the review app's catalog, which
 * this tool has no credentials for (the live detector is
 * `scripts/ops/2026-09-stranded-row-audit/`, over the `aeci-review` MCP). The operator
 * supplies the ids and this module owns the dangerous half: guards, rollback SQL, an
 * ordered delete and the count repair.
 *
 * **Vendor-held rows are refused outright (AECI-1005, ADR 0035).** A row its owner has
 * claimed (`claimed_at` set) or a vendor created (`origin = 'vendor'`) is the vendor's.
 * Such ids land in `PrunePlan.vendorHeld` and the run refuses, with no override. Since
 * AECI-1088 a requested id that names a vendor-held `connector_evidenced_pairs` row is
 * refused the same way, although this tool never deletes one.
 *
 * **The three guards.** A non-zero value on any of them blocks the run. Each means "this
 * row is not a redundant copy":
 *   - `claimsUniqueToOrphans`: a claim exists only on the orphan, so the delete would
 *     destroy curation, not a duplicate.
 *   - `orphansWithoutATwin`: no surviving LIVE row shares its (source, target,
 *     mechanism_name). It is the only copy (AECI-1010: a retired row is not a survivor).
 *   - `orphansRicherThanTwin`: the orphan's `description` or `notes` is longer than its
 *     twin's, so deleting it would lose editorial content.
 * Blocking is the default, not an absolute. When a curator has editorially retracted an
 * edge, the row must go even with no twin (AECI-593). The CLI accepts an acknowledgment
 * that names EXACTLY the guards that tripped, plus a reason of at least
 * {@link MIN_ACK_REASON_LENGTH} characters. The reason is the durable record: a prune
 * writes no `audit_log` row for the rows it deletes, only a `thread.closed` row per
 * private thread it closes (AECI-1542).
 *
 * **This tool cannot see or delete `connector_evidenced_pairs`.** The repair for those is
 * `scripts/ops/2026-09-retraction-consumer/consume.mjs`.
 *
 * **What changed in the port.** The schema is fixed on Postgres (one baseline, every
 * column present), so the D1 tool's column probes are gone. The private-thread detach is
 * the API's own `claimRemovedThreadDetachWhere`, not a raw-SQL copy, and the recount is
 * the API's `integrationCountRecomputeStmts`. The stored taxonomy term counts are
 * recomputed in the same batch (`taxonomyCountRecomputeStmts`, AECI-2257), which the
 * datatool prune never did. The whole delete, detach and recount is one
 * `runBatch` transaction. The rollback SQL uses `ON CONFLICT DO NOTHING` so a partial
 * replay is safe to re-run.
 */
import { sql, type SQL } from 'drizzle-orm';

import { liveIntegrationSql } from '@aeci/shared/live-integration';

import { runBatch, type BatchStmt } from '../db/batch';
import type { Db } from '../db/client';
import { claimRemovedThreadDetachWhere } from './claim-thread-lifecycle';
import { integrationCountRecomputeStmts } from './recompute-counts';
import { taxonomyCountRecomputeStmts } from './taxonomy-counts';

/** Upper bound on a single prune, so a malformed paste can't become a mass delete. */
export const MAX_PRUNE_IDS = 500;

/** Shortest acceptable acknowledgment reason. "ok" or "yes" must not pass. */
export const MIN_ACK_REASON_LENGTH = 20;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PruneFootprint {
  integrations: number;
  claims: number;
  attestations: number;
}

/** The guard names, in report order. `PruneGuards` is derived from this list. */
export const PRUNE_GUARD_NAMES = [
  'claimsUniqueToOrphans',
  'orphansWithoutATwin',
  'orphansRicherThanTwin',
] as const;

export type PruneGuardName = (typeof PRUNE_GUARD_NAMES)[number];

/** Guard counts for a prune set. Zero on every key means the rows are redundant copies. */
export type PruneGuards = Record<PruneGuardName, number>;

export interface PruneRow {
  id: string;
  sourceSlug: string | null;
  targetSlug: string | null;
  mechanismName: string | null;
  createdAt: string | null;
}

export interface PrunePlan {
  requested: number;
  /** Requested ids whose row is vendor-held. Non-empty: the run refuses, with no override. */
  vendorHeld: string[];
  /** Ids that resolved to an `integrations` row. */
  found: number;
  /** Requested ids with no matching row (already deleted, or a bad paste). */
  missing: string[];
  footprint: PruneFootprint;
  guards: PruneGuards;
  /** Guards that tripped. Non-empty: the run refuses unless acknowledged exactly. */
  blocked: PruneGuardName[];
  rows: PruneRow[];
  affectedProductIds: string[];
  affectedSlugs: string[];
  /** Parent-to-child INSERTs recreating everything this prune would remove. */
  rollbackSql: string;
}

export interface PruneResult {
  deleted: PruneFootprint;
  /** Products whose `integration_count` was recomputed, and the new values. */
  recounted: { productId: string; from: number; to: number }[];
  remaining: { integrations: number };
}

/**
 * Normalize operator input into a validated id list: a JSON array or a pasted blob
 * (newline, comma or space separated). Throws on anything that is not a UUID rather
 * than dropping it, so a typo never shrinks the set the operator reviewed.
 */
export function parseIds(input: unknown): string[] {
  const raw: string[] = Array.isArray(input)
    ? input.map((v) => String(v))
    : typeof input === 'string'
      ? input.split(/[\s,]+/)
      : [];
  const cleaned = raw.map((s) => s.trim()).filter((s) => s.length > 0);
  const bad = cleaned.filter((s) => !UUID_RE.test(s));
  if (bad.length) {
    throw new Error(`Not a UUID: ${bad.slice(0, 3).join(', ')}${bad.length > 3 ? ' …' : ''}`);
  }
  const unique = [...new Set(cleaned.map((s) => s.toLowerCase()))];
  if (unique.length === 0) throw new Error('No integration ids supplied.');
  if (unique.length > MAX_PRUNE_IDS) {
    throw new Error(`Refusing to prune ${unique.length} ids (max ${MAX_PRUNE_IDS}).`);
  }
  return unique;
}

/**
 * Normalize a guard acknowledgment. Same contract as {@link parseIds}: throws on an
 * unknown name rather than dropping it. Case-sensitive: these are identifiers echoed
 * back from the plan's `blocked` list.
 */
export function parseAcknowledgedGuards(input: unknown): PruneGuardName[] {
  const raw: string[] = Array.isArray(input)
    ? input.map((v) => String(v))
    : typeof input === 'string'
      ? input.split(/[\s,]+/)
      : [];
  const cleaned = raw.map((s) => s.trim()).filter((s) => s.length > 0);
  const known: readonly string[] = PRUNE_GUARD_NAMES;
  const bad = cleaned.filter((s) => !known.includes(s));
  if (bad.length) {
    throw new Error(
      `Not a guard name: ${bad.slice(0, 3).join(', ')}${bad.length > 3 ? ' …' : ''}. Valid names: ${PRUNE_GUARD_NAMES.join(', ')}.`,
    );
  }
  return [...new Set(cleaned)] as PruneGuardName[];
}

/**
 * The acknowledgment rule: a blocked plan runs only when the acknowledged guards are
 * exactly the tripped ones, with a reason. Returns the refusal, or null to go. Naming a
 * guard that reads zero proves the plan acknowledged is not the plan that just ran.
 */
export function acknowledgmentProblem(
  blocked: readonly PruneGuardName[],
  acknowledged: readonly PruneGuardName[],
  reason: string | undefined,
): string | null {
  if (blocked.length === 0 && acknowledged.length === 0) return null;
  const a = [...blocked].sort().join(',');
  const b = [...acknowledged].sort().join(',');
  if (a !== b) {
    return `The acknowledged guards (${b || 'none'}) are not exactly the tripped guards (${a || 'none'}). Re-run the dry run and acknowledge what it reports.`;
  }
  if ((reason ?? '').trim().length < MIN_ACK_REASON_LENGTH) {
    return `An acknowledged guard needs --reason of at least ${MIN_ACK_REASON_LENGTH} characters. It is the only record of why.`;
  }
  return null;
}

/** The rule in `lib/integration-claims.ts` `isVendorHeld`, over a raw row. */
export function isVendorHeldRow(row: Record<string, unknown>): boolean {
  const claimedAt = row.claimed_at;
  return (claimedAt !== null && claimedAt !== undefined) || row.origin === 'vendor';
}

/** The `integrations` WHERE suffix that keeps a DELETE off vendor-held rows. */
export const NOT_VENDOR_HELD_SQL = ` AND "claimed_at" IS NULL AND "origin" <> 'vendor'`;

/** A parenthesised list of bound ids for an IN clause. Ids are never interpolated. */
function idList(ids: readonly string[]): SQL {
  return sql`(${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )})`;
}

async function rowsOf<T>(db: Db, query: SQL): Promise<T[]> {
  const r = await db.execute(query);
  return r.rows as T[];
}

const num = (v: unknown) => (typeof v === 'number' ? v : Number(v ?? 0));

/** A Postgres literal for one `row_to_json` value. */
export function pgLiteral(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  const text = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return `'${text.replace(/'/g, "''")}'`;
}

function toInsert(table: string, row: Record<string, unknown>): string {
  const cols = Object.keys(row);
  return `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${cols
    .map((c) => pgLiteral(row[c]))
    .join(',')}) ON CONFLICT DO NOTHING;`;
}

/** Columns Postgres computes and refuses to be given (`claims.anchor_id`). */
async function generatedColumns(db: Db): Promise<Map<string, Set<string>>> {
  const rows = await rowsOf<{ table_name: string; column_name: string }>(
    db,
    sql`SELECT table_name, column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND is_generated = 'ALWAYS'
           AND table_name IN ('integrations', 'claims', 'attestations')`,
  );
  const out = new Map<string, Set<string>>();
  for (const r of rows) {
    if (!out.has(r.table_name)) out.set(r.table_name, new Set());
    out.get(r.table_name)!.add(r.column_name);
  }
  return out;
}

/**
 * The full rows this prune would remove, as parent-to-child INSERTs so the keys hold on
 * replay. `row_to_json` on every column, so a column added later is never dropped from
 * the rollback. Generated columns are stripped, read from the catalog.
 */
async function buildRollbackSql(db: Db, ids: readonly string[]): Promise<string> {
  const generated = await generatedColumns(db);
  const read = async (table: string, where: SQL) => {
    const rows = await rowsOf<{ r: string }>(
      db,
      sql`SELECT row_to_json(t)::text AS r FROM ${sql.identifier(table)} t WHERE ${where} ORDER BY t.id`,
    );
    const skip = generated.get(table) ?? new Set<string>();
    return rows.map(({ r }) =>
      toInsert(
        table,
        Object.fromEntries(
          Object.entries(JSON.parse(r) as Record<string, unknown>).filter(([c]) => !skip.has(c)),
        ),
      ),
    );
  };
  const integrations = await read('integrations', sql`t.id IN ${idList(ids)}`);
  const claims = await read('claims', sql`t.integration_id IN ${idList(ids)}`);
  const attestations = await read(
    'attestations',
    sql`t.claim_id IN (SELECT id FROM claims WHERE integration_id IN ${idList(ids)})`,
  );
  return [
    '-- Rollback for ops:prune-integrations (AECI-2637).',
    '-- Replay order is parent -> child so the keys hold. ON CONFLICT DO NOTHING makes re-runs safe.',
    `-- integrations: ${integrations.length}, claims: ${claims.length}, attestations: ${attestations.length}`,
    ...integrations,
    ...claims,
    ...attestations,
    '',
  ].join('\n');
}

/** The requested ids whose rows are vendor-held, in either anchor table, in id order. */
async function vendorHeldIds(db: Db, ids: readonly string[]): Promise<string[]> {
  const rows = [
    ...(await rowsOf<Record<string, unknown>>(
      db,
      sql`SELECT id, claimed_at, origin FROM integrations WHERE id IN ${idList(ids)}`,
    )),
    ...(await rowsOf<Record<string, unknown>>(
      db,
      sql`SELECT id, claimed_at, origin FROM connector_evidenced_pairs WHERE id IN ${idList(ids)}`,
    )),
  ];
  // BINARY order: ids are uuids, never a display sort.
  return [...new Set(rows.filter(isVendorHeldRow).map((r) => String(r.id).toLowerCase()))].sort(
    (a, b) => (a < b ? -1 : a > b ? 1 : 0),
  );
}

/** The live-twin predicate over alias `s`, as raw SQL. */
const LIVE_S = sql.raw(liveIntegrationSql('s'));

/** Everything the operator needs to decide, computed without writing. */
export async function prunePlan(db: Db, ids: readonly string[]): Promise<PrunePlan> {
  const list = idList(ids);
  const rows = await rowsOf<PruneRow>(
    db,
    sql`SELECT i.id AS "id", s.slug AS "sourceSlug", t.slug AS "targetSlug",
               i.mechanism_name AS "mechanismName", i.created_at AS "createdAt"
          FROM integrations i
          LEFT JOIN products s ON s.id = i.source_product_id
          LEFT JOIN products t ON t.id = i.target_product_id
         WHERE i.id IN ${list}
         ORDER BY s.slug, t.slug, i.id`,
  );
  const foundIds = new Set(rows.map((r) => r.id.toLowerCase()));
  const missing = ids.filter((id) => !foundIds.has(id));

  const sameEdge = sql`s.source_product_id = o.source_product_id
                   AND s.target_product_id = o.target_product_id
                   AND coalesce(s.mechanism_name, '') = coalesce(o.mechanism_name, '')`;
  const [agg] = await rowsOf<Record<string, unknown>>(
    db,
    sql`SELECT
       (SELECT COUNT(*)::int FROM integrations WHERE id IN ${list}) AS "integrations",
       (SELECT COUNT(*)::int FROM claims WHERE integration_id IN ${list}) AS "claims",
       (SELECT COUNT(*)::int FROM attestations
          WHERE claim_id IN (SELECT id FROM claims WHERE integration_id IN ${list})) AS "attestations",
       (SELECT COUNT(*)::int FROM claims oc
          JOIN integrations o ON o.id = oc.integration_id
         WHERE o.id IN ${list}
           AND NOT EXISTS (
             SELECT 1 FROM integrations s JOIN claims sc ON sc.integration_id = s.id
              WHERE s.id NOT IN ${list} AND ${LIVE_S} AND ${sameEdge}
                AND sc.data_object_id = oc.data_object_id
                AND sc.direction = oc.direction
           )) AS "claimsUniqueToOrphans",
       (SELECT COUNT(*)::int FROM integrations o
         WHERE o.id IN ${list}
           AND NOT EXISTS (
             SELECT 1 FROM integrations s
              WHERE s.id NOT IN ${list} AND ${LIVE_S} AND ${sameEdge}
           )) AS "orphansWithoutATwin",
       (SELECT COUNT(*)::int FROM integrations o
          JOIN integrations s ON s.id NOT IN ${list} AND ${LIVE_S} AND ${sameEdge}
         WHERE o.id IN ${list}
           AND (length(coalesce(o.description, '')) > length(coalesce(s.description, ''))
             OR length(coalesce(o.notes, '')) > length(coalesce(s.notes, '')))) AS "orphansRicherThanTwin"`,
  );
  const guards: PruneGuards = {
    claimsUniqueToOrphans: num(agg?.claimsUniqueToOrphans),
    orphansWithoutATwin: num(agg?.orphansWithoutATwin),
    orphansRicherThanTwin: num(agg?.orphansRicherThanTwin),
  };
  const blocked = PRUNE_GUARD_NAMES.filter((k) => guards[k] > 0);

  const affected = await rowsOf<{ id: string; slug: string }>(
    db,
    sql`SELECT DISTINCT p.id AS id, p.slug AS slug
          FROM integrations i
          JOIN products p ON p.id IN (i.source_product_id, i.target_product_id)
         WHERE i.id IN ${list}
         ORDER BY p.slug, p.id`,
  );

  return {
    requested: ids.length,
    vendorHeld: await vendorHeldIds(db, ids),
    found: rows.length,
    missing,
    footprint: {
      integrations: num(agg?.integrations),
      claims: num(agg?.claims),
      attestations: num(agg?.attestations),
    },
    guards,
    blocked,
    rows,
    affectedProductIds: affected.map((r) => String(r.id)),
    affectedSlugs: affected.map((r) => String(r.slug)),
    rollbackSql: await buildRollbackSql(db, ids),
  };
}

/** `metadata.source` on the `thread.closed` rows a prune writes. */
export const PRUNE_THREAD_CLOSE_SOURCE = 'ops-prune-integrations';

/**
 * Delete child to parent, detach and close the private threads on the deleted claims
 * (AECI-1542, `STAGE_2_ATTESTATIONS_SPEC.md` §15.5), and repair `integration_count` on
 * every touched product, in ONE transaction. The recount counts delivered edges in both
 * tables (`STAGE_1_5_SPEC.md` §13.5), so a prune never writes the pre-AECI-721 answer
 * over a correct count.
 *
 * `affectedProductIds` comes from the plan: they must be captured BEFORE the delete.
 */
export async function pruneExecute(
  db: Db,
  ids: readonly string[],
  affectedProductIds: readonly string[],
): Promise<PruneResult> {
  // The second gate, so a caller that skips the plan still cannot delete a vendor's row.
  const held = await vendorHeldIds(db, ids);
  if (held.length > 0) {
    throw new Error(
      `Refusing to prune ${held.length} vendor-held integration(s): ${held.slice(0, 3).join(', ')}${held.length > 3 ? ' …' : ''}.`,
    );
  }
  const list = idList(ids);
  const [before] = await rowsOf<Record<string, unknown>>(
    db,
    sql`SELECT
       (SELECT COUNT(*)::int FROM integrations WHERE id IN ${list}) AS "integrations",
       (SELECT COUNT(*)::int FROM claims WHERE integration_id IN ${list}) AS "claims",
       (SELECT COUNT(*)::int FROM attestations
          WHERE claim_id IN (SELECT id FROM claims WHERE integration_id IN ${list})) AS "attestations"`,
  );
  const prior = affectedProductIds.length
    ? await rowsOf<{ id: string; c: number }>(
        db,
        sql`SELECT id, integration_count AS c FROM products WHERE id IN ${idList(affectedProductIds)}`,
      )
    : [];

  // Each DELETE re-asserts "not vendor-held" at write time, so a row claimed after the
  // check above survives with its claims and attestations (AECI-1005 review).
  const deletable = sql`(SELECT id FROM integrations WHERE id IN ${list}${sql.raw(NOT_VENDOR_HELD_SQL)})`;
  const doomedClaims = sql`SELECT id FROM claims WHERE integration_id IN ${deletable}`;
  const now = new Date().toISOString();
  const stmts: BatchStmt[] = [
    ...claimRemovedThreadDetachWhere(db, {
      claimIds: doomedClaims,
      now,
      metadata: { source: PRUNE_THREAD_CLOSE_SOURCE, issue: 'AECI-1542' },
    }),
    db.execute(sql`DELETE FROM attestations WHERE claim_id IN (${doomedClaims})`),
    db.execute(sql`DELETE FROM claims WHERE integration_id IN ${deletable}`),
    db.execute(sql`DELETE FROM integrations WHERE id IN ${list}${sql.raw(NOT_VENDOR_HELD_SQL)}`),
    ...integrationCountRecomputeStmts(db, affectedProductIds),
    // The stored term counts count live edges too (AECI-2257), so a prune moves them.
    // The datatool prune never recomputed them; the port does.
    ...taxonomyCountRecomputeStmts(db),
  ];
  await runBatch(db, stmts as [BatchStmt, ...BatchStmt[]]);

  const recounted: PruneResult['recounted'] = [];
  if (affectedProductIds.length) {
    const priorById = new Map(prior.map((r) => [String(r.id), num(r.c)]));
    const after = await rowsOf<{ id: string; c: number }>(
      db,
      sql`SELECT id, integration_count AS c FROM products WHERE id IN ${idList(affectedProductIds)} ORDER BY id`,
    );
    for (const row of after) {
      const pid = String(row.id);
      recounted.push({ productId: pid, from: priorById.get(pid) ?? 0, to: num(row.c) });
    }
  }
  const [left] = await rowsOf<{ n: number }>(db, sql`SELECT COUNT(*)::int AS n FROM integrations`);
  return {
    deleted: {
      integrations: num(before?.integrations),
      claims: num(before?.claims),
      attestations: num(before?.attestations),
    },
    recounted,
    remaining: { integrations: num(left?.n) },
  };
}
