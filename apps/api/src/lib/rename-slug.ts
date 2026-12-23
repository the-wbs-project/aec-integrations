/**
 * The tested core of `ops:rename-slug` (AECI-1960): change the slug of a live vendor
 * or product, and leave a 301 behind.
 *
 * Slugs are immutable by default (`STAGE_1_PHASE_2_SPEC.md` §6.2), and promote never
 * sends or changes one. A rebrand still needs a new slug now and then. AECI-1495
 * (Coda to Superhuman) and AECI-1574 (`openasset-connector` to `openasset-source`) each
 * did it with a hand-edited SQL folder. This module is those folders as one command.
 *
 * **What the write does, in one transaction** (the CLI has no Worker binding, so it runs
 * the statements in order inside one SERIALIZABLE Postgres transaction, its `runBatch`,
 * AECI-2636):
 *   0. A sentinel that aborts the batch unless the row still has the old slug and no
 *      row holds the new one. It covers a change between the dry run and the apply.
 *   1. The `UPDATE` of `slug` and `updated_at`. The stamp is the watermark-safe
 *      freshness stamp the retract lanes use (`PRODUCT_FRESHNESS_STAMP_SQL`), so the
 *      08:00 Algolia sync rewrites the record with the new slug.
 *   2. A `DELETE` of any redirect FROM the new slug. A live row beats a redirect at the
 *      resolver, but the sitemap leaves out every `from_slug`, and a rename back
 *      (`a` to `b`, later `b` to `a`) would otherwise leave a two-row cycle.
 *   3. The `slug_redirects` row old to new (`DATABASE_SCHEMA.md` §4.3b). The detail
 *      resolvers and, for a product, the pair route then 301 the old URLs.
 *   4. For a product only, the rewrite of the old slug in `integration_endpoint_moves`
 *      ({@link buildEndpointMovesStatements}). That table keys a moved edge's old pair
 *      page on two product slugs. Without the rewrite, the chain "old slug 301s to new
 *      slug, empty pair looks up its moves" finds no row under the new slug.
 *   5. The §26.1 audit row: `vendor.updated` or `product.updated`, actor `system`,
 *      the slug in `before_state` and `after_state`, the operator in `metadata`.
 *
 * Pure: no I/O. `scripts/rename-slug.ts` owns the database, fetch and `console`.
 * Procedure: `docs/runbooks/catalog.md` "Rename a live slug".
 */
import { slugify, SlugReservedError } from '@aeci/shared/slug';
import { sql } from 'drizzle-orm';

import { abortExprText, isAbortError } from '../db/batch';
import { containsText, sqlText } from '../db/dialect';
import {
  escapeSqlLiteral,
  PRODUCT_FRESHNESS_STAMP_SQL,
  VENDOR_FRESHNESS_STAMP_SQL,
} from './retract-product';

export type RenameEntity = 'vendor' | 'product';

/** The tier hosts `POST /admin/purge` is called on, per `docs/environments.md`. */
export const TIER_HOSTS = {
  staging: 'https://staging.aecintegrations.com',
  demo: 'https://demo.aecintegrations.com',
  production: 'https://www.aecintegrations.com',
} as const;
export type RemoteEnv = keyof typeof TIER_HOSTS;

/** The token the batch's first statement raises when a precondition no longer holds.
 *  `aeci_abort` raises SQLSTATE AE001 with it, and the transaction rolls back. */
export const RENAME_PRECONDITION_TOKEN = 'rename-slug-precondition-failed';

function lit(v: string | null | undefined): string {
  return v === null || v === undefined ? 'NULL' : `'${escapeSqlLiteral(v)}'`;
}

const TABLE: Record<RenameEntity, string> = { vendor: 'vendors', product: 'products' };
const PATH: Record<RenameEntity, string> = { vendor: 'vendors', product: 'products' };

// ─── Arguments ───────────────────────────────────────────────────────────────

export interface RenameArgs {
  entity: RenameEntity;
  id: string;
  newSlug: string;
  /** `undefined` for `--local`. */
  env: RemoteEnv | undefined;
  apply: boolean;
  operator: string | undefined;
  issue: string | undefined;
  reason: string | undefined;
  skipCache: boolean;
}

export type ParsedRenameArgs =
  | { kind: 'help' }
  | { kind: 'error'; message: string }
  | ({ kind: 'run' } & RenameArgs);

const VALUE_FLAGS = ['--vendor', '--product', '--to', '--env', '--operator', '--issue', '--reason'];
const BOOLEAN_FLAGS = ['--apply', '--allow-production', '--local', '--skip-cache', '--help', '-h'];

/**
 * Parse argv. Unknown flags are refused, so a typo fails instead of being ignored.
 * Dry run unless `--apply`. Any production run needs `--allow-production`, a dry run
 * included: a production connection is always a deliberate act (`scripts/lib/pg-script.ts`,
 * AECI-2636).
 */
export function parseRenameArgs(argv: readonly string[]): ParsedRenameArgs {
  const values: Record<string, string> = {};
  const booleans = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') continue; // pnpm passes the separator through
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (VALUE_FLAGS.includes(name)) {
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined || value.trim() === '' || value.startsWith('--')) {
        return { kind: 'error', message: `${name} needs a value.` };
      }
      if (name in values) return { kind: 'error', message: `${name} was given more than once.` };
      values[name] = value.trim();
      continue;
    }
    if (BOOLEAN_FLAGS.includes(arg)) {
      booleans.add(arg);
      continue;
    }
    return { kind: 'error', message: `Unknown argument: ${arg}` };
  }
  if (booleans.has('--help') || booleans.has('-h')) return { kind: 'help' };

  const vendor = values['--vendor'];
  const product = values['--product'];
  if ((vendor === undefined) === (product === undefined)) {
    return { kind: 'error', message: 'Pass exactly one of --vendor <id> or --product <id>.' };
  }
  const newSlug = values['--to'];
  if (newSlug === undefined)
    return { kind: 'error', message: 'Pass the new slug with --to <slug>.' };
  const slugProblem = newSlugProblem(newSlug);
  if (slugProblem) return { kind: 'error', message: slugProblem };

  let env: RemoteEnv | undefined;
  if (booleans.has('--local')) {
    if (values['--env'] !== undefined) {
      return { kind: 'error', message: 'Pass --env or --local, not both.' };
    }
  } else {
    const e = values['--env'];
    if (e === undefined || !(e in TIER_HOSTS)) {
      return {
        kind: 'error',
        message: `Set --env ${Object.keys(TIER_HOSTS).join('|')}, or --local. Got: ${e ?? '(unset)'}.`,
      };
    }
    env = e as RemoteEnv;
  }

  const apply = booleans.has('--apply');
  if (env === 'production' && !booleans.has('--allow-production')) {
    return {
      kind: 'error',
      message:
        'Refusing to connect to production without --allow-production. Re-run with it if you mean production.',
    };
  }
  const reason = values['--reason'];
  if (reason !== undefined && /[;\n\r]/.test(reason)) {
    return { kind: 'error', message: '--reason may not contain a semicolon or a line break.' };
  }

  return {
    kind: 'run',
    entity: vendor !== undefined ? 'vendor' : 'product',
    id: (vendor ?? product)!,
    newSlug,
    env,
    apply,
    operator: values['--operator'],
    issue: values['--issue'],
    reason,
    skipCache: booleans.has('--skip-cache'),
  };
}

/** Why `slug` cannot be a new slug, or `null` when it can. It must already be in the
 *  canonical form `slugify` produces, and must not be a reserved path. */
export function newSlugProblem(slug: string): string | null {
  let canonical: string;
  try {
    canonical = slugify(slug);
  } catch (err) {
    if (err instanceof SlugReservedError) return `"${slug}" is a reserved slug.`;
    return `"${slug}" is not a usable slug.`;
  }
  if (canonical !== slug) {
    return `"${slug}" is not in canonical form. Use "${canonical}": lowercase letters, digits and single hyphens.`;
  }
  return null;
}

// ─── Preflight read ──────────────────────────────────────────────────────────

/** One row the preflight read returns. `kind` says which part of the read it is. */
export interface PreflightRow {
  kind: 'row' | 'taken' | 'redirect_from_new' | 'redirect_from_old' | 'vendor';
  id: string | null;
  slug: string | null;
  name: string | null;
  owned_at: string | null;
}

/**
 * One read that answers every preflight question: the row itself, any row already at
 * the new slug, any redirect from either slug, and (for a product) its vendors with
 * their `owned_at`. Promote skips an owned vendor's row, which decides a follow-up.
 */
export function buildPreflightSql(entity: RenameEntity, id: string, newSlug: string): string {
  const t = TABLE[entity];
  const nameCol = entity === 'vendor' ? '"company_name"' : '"name"';
  const ownedCol = entity === 'vendor' ? '"owned_at"' : 'NULL';
  const parts = [
    `SELECT 'row' AS kind, "id", "slug", ${nameCol} AS name, ${ownedCol} AS owned_at FROM "${t}" WHERE "id" = ${lit(id)}`,
    `SELECT 'taken', "id", "slug", ${nameCol}, NULL FROM "${t}" WHERE "slug" = ${lit(newSlug)}`,
    `SELECT 'redirect_from_new', NULL, "to_slug", NULL, NULL FROM "slug_redirects" WHERE "entity" = ${lit(entity)} AND "from_slug" = ${lit(newSlug)}`,
    `SELECT 'redirect_from_old', NULL, "to_slug", NULL, NULL FROM "slug_redirects" WHERE "entity" = ${lit(entity)} AND "from_slug" = (SELECT "slug" FROM "${t}" WHERE "id" = ${lit(id)})`,
  ];
  if (entity === 'product') {
    parts.push(
      `SELECT 'vendor', v."id", v."slug", v."company_name", v."owned_at" FROM "product_vendors" pv JOIN "vendors" v ON v."id" = pv."vendor_id" WHERE pv."product_id" = ${lit(id)}`,
    );
  }
  return `${parts.join(' UNION ALL ')};`;
}

export interface Preflight {
  row: { id: string; slug: string; name: string; ownedAt: string | null };
  /** The row already holding the new slug, if any. */
  taken: { id: string; name: string } | null;
  /** Where a redirect from the new slug points today, if one exists. */
  redirectFromNew: string | null;
  /** Where a redirect from the current slug points today, if one exists. Normally none. */
  redirectFromOld: string | null;
  /** A product's vendors. Empty for a vendor rename. */
  vendors: { id: string; slug: string; name: string; ownedAt: string | null }[];
}

/** Fold the preflight rows. `null` when the id matched no row. */
export function parsePreflight(rows: readonly PreflightRow[]): Preflight | null {
  const row = rows.find((r) => r.kind === 'row');
  if (!row?.id || !row.slug) return null;
  const taken = rows.find((r) => r.kind === 'taken');
  return {
    row: { id: row.id, slug: row.slug, name: row.name ?? '', ownedAt: row.owned_at },
    taken: taken?.id ? { id: taken.id, name: taken.name ?? '' } : null,
    redirectFromNew: rows.find((r) => r.kind === 'redirect_from_new')?.slug ?? null,
    redirectFromOld: rows.find((r) => r.kind === 'redirect_from_old')?.slug ?? null,
    vendors: rows
      .filter((r) => r.kind === 'vendor' && r.id)
      .map((r) => ({ id: r.id!, slug: r.slug ?? '', name: r.name ?? '', ownedAt: r.owned_at })),
  };
}

/** Why the rename cannot run, or `null` when it can. */
export function refusal(p: Preflight, newSlug: string): string | null {
  if (p.row.slug === newSlug) return `The row already has the slug "${newSlug}". Nothing to do.`;
  if (p.taken) return `"${newSlug}" is already held by ${p.taken.name} (${p.taken.id}).`;
  return null;
}

// ─── The write ───────────────────────────────────────────────────────────────

export interface RenamePlanInput {
  entity: RenameEntity;
  preflight: Preflight;
  newSlug: string;
  auditId: string;
  now: string;
  operator: string | undefined;
  issue: string | undefined;
  reason: string | undefined;
  /** Product rename only: the endpoint-move rows the dry run counted. Recorded in the
   *  audit row's metadata. */
  endpointMoves?: EndpointMovesCount;
}

// ─── integration_endpoint_moves (product renames only) ───────────────────────

/** What a product rename does to `integration_endpoint_moves`, as read before the write. */
export interface EndpointMovesCount {
  /** Rows that name the old slug and are rewritten to the new one. */
  rewritten: number;
  /** Rows that name the old slug and are dropped. The rewritten row already exists for
   *  the same edge (the primary key), or the rewrite would pair the new slug with itself
   *  (the `a < b` CHECK). */
  dropped: number;
}

/**
 * `a < b` in byte order, whatever the database locale. Slug pairs are kept canonical in
 * byte order. The locale is open (AECI-2596) and no clause may depend on it, so the
 * comparison runs on the UTF-8 bytes, which `bytea` orders bytewise.
 */
function binaryLess(a: string, b: string): string {
  return `convert_to(${a}, 'UTF8') < convert_to(${b}, 'UTF8')`;
}

/** The pair's other slug, on a moves row with one side equal to `oldSlug`. */
function otherSide(oldSlug: string, alias = ''): string {
  const a = `${alias}"from_product_a_slug"`;
  const b = `${alias}"from_product_b_slug"`;
  return `CASE WHEN ${a} = ${oldSlug} THEN ${b} ELSE ${a} END`;
}

/**
 * The moves rows a rewrite cannot keep, as a predicate on alias `m`. A row pairing the old
 * slug with the new one would become a self-pair, which the canonical CHECK forbids and no
 * URL can name. A row whose rewritten pair already exists for the same edge would break
 * the primary key, and the row already there redirects the same way.
 */
function droppedMovesPredicate(oldSlug: string, newSlug: string): string {
  const other = otherSide(oldSlug, 'm.');
  return (
    `(m."from_product_a_slug" = ${oldSlug} OR m."from_product_b_slug" = ${oldSlug}) AND (` +
    `${other} = ${newSlug} OR EXISTS (SELECT 1 FROM "integration_endpoint_moves" x ` +
    `WHERE x."integration_id" = m."integration_id" ` +
    `AND x."from_product_a_slug" = CASE WHEN ${binaryLess(newSlug, other)} THEN ${newSlug} ELSE ${other} END ` +
    `AND x."from_product_b_slug" = CASE WHEN ${binaryLess(newSlug, other)} THEN ${other} ELSE ${newSlug} END))`
  );
}

/** The dry-run read behind {@link EndpointMovesCount}. One row: `touching`, `dropped`. */
export function buildEndpointMovesCountSql(oldSlug: string, newSlug: string): string {
  const o = lit(oldSlug);
  return (
    `SELECT (SELECT count(*) FROM "integration_endpoint_moves" WHERE "from_product_a_slug" = ${o} OR "from_product_b_slug" = ${o}) AS touching, ` +
    `(SELECT count(*) FROM "integration_endpoint_moves" m WHERE ${droppedMovesPredicate(o, lit(newSlug))}) AS dropped;`
  );
}

export function parseEndpointMovesCount(
  row: { touching?: number | null; dropped?: number | null } | undefined,
): EndpointMovesCount {
  const touching = Number(row?.touching ?? 0);
  const dropped = Number(row?.dropped ?? 0);
  return { rewritten: touching - dropped, dropped };
}

/**
 * The two statements that move a renamed product's old slug to its new one in
 * `integration_endpoint_moves` (`DATABASE_SCHEMA.md` §4.3a). First the DELETE of the rows
 * a rewrite cannot keep, then the UPDATE. The UPDATE keeps each pair canonical
 * (`from_product_a_slug < from_product_b_slug`). Each column is a CASE on how the new slug
 * sorts against the other side, in byte order ({@link binaryLess}), so a row whose order
 * flips swaps its columns. Postgres evaluates every SET expression against the row as it
 * was, so both CASEs read the old values.
 */
export function buildEndpointMovesStatements(oldSlug: string, newSlug: string): string[] {
  const o = lit(oldSlug);
  const n = lit(newSlug);
  const other = otherSide(o);
  return [
    `DELETE FROM "integration_endpoint_moves" AS m WHERE ${droppedMovesPredicate(o, n)};`,
    `UPDATE "integration_endpoint_moves" SET ` +
      `"from_product_a_slug" = CASE WHEN ${binaryLess(n, other)} THEN ${n} ELSE ${other} END, ` +
      `"from_product_b_slug" = CASE WHEN ${binaryLess(n, other)} THEN ${other} ELSE ${n} END ` +
      `WHERE "from_product_a_slug" = ${o} OR "from_product_b_slug" = ${o};`,
  ];
}

/** The redirect row's `reason`, which is operator prose and rendered nowhere. */
export function redirectReason(i: Pick<RenamePlanInput, 'issue' | 'reason'>): string {
  const lead = i.issue ? `${i.issue}: ` : '';
  return `${lead}${i.reason ?? 'live slug renamed'} (ops:rename-slug).`;
}

/** The statements of the one batch, in order. Run each in one transaction. */
export function buildRenameStatements(i: RenamePlanInput): string[] {
  const t = TABLE[i.entity];
  const id = lit(i.preflight.row.id);
  const oldSlug = lit(i.preflight.row.slug);
  const newSlug = lit(i.newSlug);
  const stamp = i.entity === 'vendor' ? VENDOR_FRESHNESS_STAMP_SQL : PRODUCT_FRESHNESS_STAMP_SQL;

  // The audit row names the vendor holding the entity (DATABASE_SCHEMA.md §8.4): the
  // vendor itself, or a product's one vendor. A product with several vendors names none.
  const vendorId =
    i.entity === 'vendor'
      ? i.preflight.row.id
      : i.preflight.vendors.length === 1
        ? i.preflight.vendors[0]!.id
        : null;
  const productId = i.entity === 'product' ? i.preflight.row.id : null;
  const metadata = {
    source: 'ops',
    script: 'ops:rename-slug',
    ...(i.operator ? { operator: i.operator } : {}),
    ...(i.issue ? { issue: i.issue } : {}),
    ...(i.reason ? { reason: i.reason } : {}),
    redirect: { from: i.preflight.row.slug, to: i.newSlug },
    ...(i.preflight.redirectFromNew
      ? { removed_redirect: { from: i.newSlug, to: i.preflight.redirectFromNew } }
      : {}),
    ...(i.entity === 'product' && i.endpointMoves ? { endpoint_moves: i.endpointMoves } : {}),
  };

  return [
    `SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM "${t}" WHERE "id" = ${id} AND "slug" = ${oldSlug}) ` +
      `OR EXISTS (SELECT 1 FROM "${t}" WHERE "slug" = ${newSlug}) ` +
      `THEN ${abortExprText(RENAME_PRECONDITION_TOKEN)} END;`,
    `UPDATE "${t}" SET "slug" = ${newSlug}, "updated_at" = ${stamp} WHERE "id" = ${id} AND "slug" = ${oldSlug};`,
    `DELETE FROM "slug_redirects" WHERE "entity" = ${lit(i.entity)} AND "from_slug" = ${newSlug};`,
    `INSERT INTO "slug_redirects" ("entity", "from_slug", "to_slug", "reason", "created_at") ` +
      `VALUES (${lit(i.entity)}, ${oldSlug}, ${newSlug}, ${lit(redirectReason(i))}, ${lit(i.now)}) ` +
      `ON CONFLICT ("entity", "from_slug") DO UPDATE SET "to_slug" = excluded."to_slug", "reason" = excluded."reason";`,
    ...(i.entity === 'product'
      ? buildEndpointMovesStatements(i.preflight.row.slug, i.newSlug)
      : []),
    `INSERT INTO "audit_log" ("id", "actor_type", "action", "entity_type", "entity_id", "before_state", "after_state", "metadata", "vendor_id", "product_id", "created_at") ` +
      `VALUES (${lit(i.auditId)}, 'system', '${i.entity}.updated', ${lit(i.entity)}, ${id}, ` +
      `${lit(JSON.stringify({ slug: i.preflight.row.slug }))}, ${lit(JSON.stringify({ slug: i.newSlug }))}, ` +
      `${lit(JSON.stringify(metadata))}, ${lit(vendorId)}, ${lit(productId)}, ${lit(i.now)});`,
  ];
}

/** Did an `--apply` fail because the batch's sentinel fired? Reads the SQLSTATE (AE001)
 *  or the token, on the error or on its text. */
export function isPreconditionAbort(error: unknown): boolean {
  return isAbortError(error, RENAME_PRECONDITION_TOKEN);
}

export const PRECONDITION_ABORT_MESSAGE =
  '✗ Aborted before any write: the row no longer has the slug the dry run read, or another\n' +
  '  row took the new slug since. Nothing was written. Re-run the dry run to see why.';

export interface RenamePlanView {
  entity: RenameEntity;
  preflight: Preflight;
  newSlug: string;
  owned: boolean;
  tags: readonly string[];
  endpointMoves: EndpointMovesCount | undefined;
}

/** The "Plan" block the dry run and the apply both print, as lines. */
export function formatRenamePlan(v: RenamePlanView): string[] {
  const { entity, preflight: p, newSlug } = v;
  const lines = [
    'Plan',
    `  ${entity.padEnd(11)}: ${p.row.name} (${p.row.id})`,
    `  slug       : ${p.row.slug} → ${newSlug}`,
    `  redirect   : ${entity} ${p.row.slug} → ${newSlug}`,
  ];
  if (p.redirectFromNew) {
    lines.push(
      `  removes    : the redirect ${newSlug} → ${p.redirectFromNew} (the new slug is live)`,
    );
  }
  if (p.redirectFromOld) {
    lines.push(`  replaces   : the stale redirect ${p.row.slug} → ${p.redirectFromOld}`);
  }
  if (entity === 'product') {
    lines.push(`  vendors    : ${p.vendors.map((x) => x.slug).join(', ') || '(none)'}`);
    const m = v.endpointMoves ?? { rewritten: 0, dropped: 0 };
    lines.push(
      `  pair moves : ${m.rewritten} integration_endpoint_moves row(s) rewritten to the new slug` +
        (m.dropped > 0 ? `, ${m.dropped} dropped as duplicates or self-pairs` : ''),
    );
  }
  lines.push(`  owned      : ${v.owned ? 'yes, promote skips the vendor row' : 'no'}`);
  lines.push(`  cache tags : ${v.tags.join(', ')}`);
  return lines;
}

/** The verify read after the write: the row's slug and stamp, the redirect, the audit row. */
export function buildVerifySql(
  entity: RenameEntity,
  id: string,
  oldSlug: string,
  auditId: string,
): string {
  const t = TABLE[entity];
  return (
    `SELECT 'row' AS kind, "slug" AS a, "updated_at" AS b FROM "${t}" WHERE "id" = ${lit(id)} ` +
    `UNION ALL SELECT 'redirect', "from_slug", "to_slug" FROM "slug_redirects" WHERE "entity" = ${lit(entity)} AND "from_slug" = ${lit(oldSlug)} ` +
    `UNION ALL SELECT 'audit', "action", "after_state"::text FROM "audit_log" WHERE "id" = ${lit(auditId)};`
  );
}

export interface VerifyRow {
  kind: 'row' | 'redirect' | 'audit';
  a: string | null;
  b: string | null;
}

/** What the verify read says is wrong, or an empty list when the rename landed whole. */
export function verifyProblems(rows: readonly VerifyRow[], newSlug: string): string[] {
  const problems: string[] = [];
  const row = rows.find((r) => r.kind === 'row');
  if (row?.a !== newSlug) problems.push(`slug reads "${row?.a ?? '(no row)'}", not "${newSlug}"`);
  const redirect = rows.find((r) => r.kind === 'redirect');
  if (redirect?.b !== newSlug) problems.push('no redirect row from the old slug to the new one');
  if (!rows.some((r) => r.kind === 'audit')) problems.push('no audit_log row');
  return problems;
}

// ─── After the write ─────────────────────────────────────────────────────────

/**
 * The Cache-Tags to purge (`CACHE_STRATEGY.md` §2 and §3 rule 6). The old tag reaches
 * every page that showed the row under its old slug: the detail page, a product's pair
 * pages, the browse cards, and for a vendor each product page that names it. The new tag
 * reaches the retired-slug 301 and any copy of the new URL. `route:404` drops a 404 cached
 * for the new URL before it existed; the tag exists for this case.
 */
export function renameCacheTags(entity: RenameEntity, oldSlug: string, newSlug: string): string[] {
  return [`${entity}:${oldSlug}`, `${entity}:${newSlug}`, 'route:404'];
}

/** The public paths that now only redirect, for the URL check. A product's pair pages
 *  redirect by prefix, so one is named as the pattern. */
export function oldPaths(entity: RenameEntity, oldSlug: string): string[] {
  const base = `/${PATH[entity]}/${oldSlug}`;
  return entity === 'product' ? [base, `${base}/integrations/<other-slug>`] : [base];
}

/** A read of the Search Console queue rows that may name the old slug. The match is a
 *  plain substring test ({@link containsText}), so a `%` or `_` in a slug is not a
 *  wildcard; {@link isOldSlugUrl} then keeps only whole path segments. */
export function buildQueuedUrlSql(entity: RenameEntity, oldSlug: string): string {
  const needles =
    entity === 'vendor'
      ? [`/vendors/${oldSlug}`]
      : [`/products/${oldSlug}`, `/integrations/${oldSlug}`];
  const matches = needles.map((n) => sqlText(containsText(sql.raw('"url"'), sql.raw(lit(n)))));
  return `SELECT "url" FROM "gsc_recrawl_queue" WHERE ${matches.join(' OR ')};`;
}

/** Whether `url` is a page under the old slug: the detail page or, for a product, a pair
 *  page with the product on either side. */
export function isOldSlugUrl(entity: RenameEntity, oldSlug: string, url: string): boolean {
  let path: string;
  try {
    path = new URL(url).pathname.replace(/\/+$/, '');
  } catch {
    return false;
  }
  const parts = path.split('/').filter(Boolean);
  if (entity === 'vendor')
    return parts.length === 2 && parts[0] === 'vendors' && parts[1] === oldSlug;
  if (parts[0] !== 'products') return false;
  if (parts.length === 2) return parts[1] === oldSlug;
  return (
    parts.length === 4 &&
    parts[2] === 'integrations' &&
    (parts[1] === oldSlug || parts[3] === oldSlug)
  );
}

export interface RenameFollowUpOptions {
  entity: RenameEntity;
  env: RemoteEnv | undefined;
  oldSlug: string;
  newSlug: string;
  tags: readonly string[];
  /** The CLI's own purge returned 200, or there was nothing to purge (`--local`). */
  purged: boolean;
  /** `--skip-cache` was passed. */
  cacheSkipped: boolean;
  /** The CLI's own `sitemap:dirty` put landed. */
  sitemapMarked: boolean;
  /** The manual sitemap command, from `sitemapDirtyManualCommand`. */
  sitemapCommand: string;
  /** Vendor rename: whether the vendor has `owned_at`. Product rename: whether any of
   *  its vendors does. Promote skips an owned vendor's row. */
  owned: boolean;
  /** Search Console queue rows that name the old slug. */
  queuedOldUrls: readonly string[];
}

/** The steps the command cannot do, in run order. */
export function renameFollowUps(o: RenameFollowUpOptions): string[] {
  const steps: string[] = [];
  const where = o.env ? `--env ${o.env}` : '--local';
  if (!o.sitemapMarked) {
    steps.push(
      `Mark the sitemap dirty. The command's own write failed. From apps/api:\n     ${o.sitemapCommand}`,
    );
  }
  if (o.env && !o.purged && !o.cacheSkipped) {
    steps.push(
      'Purge the edge cache. The command did not (no ADMIN_PURGE_TOKEN, or the call failed).\n' +
        `     POST ${TIER_HOSTS[o.env]}/admin/purge  {"tags": ${JSON.stringify(o.tags)}}\n` +
        '     Auth: Bearer ADMIN_PURGE_TOKEN. Staging and demo also need the CF Access service token.\n' +
        '     Detail pages cache for 900 s, so skipping this only delays the change.',
    );
  }
  if (o.env === 'production') {
    const subject = o.entity === 'vendor' ? "one of the vendor's products" : 'the product';
    steps.push(
      `Promote ${subject} from the review app. The review app stores the slug a promote\n` +
        '     returns, and no tool writes its supabase_slug directly. Then read supabaseSlug back\n' +
        '     with the aeci-review read tools.' +
        (o.owned
          ? '\n     The vendor has owned_at set, so promote skips the vendor row. Check the review\n' +
            "     app's vendor slug by hand."
          : ''),
    );
  }
  const dependent = o.entity === 'vendor' ? 'products' : 'integrations';
  const named =
    o.entity === 'vendor'
      ? 'Product records name the vendor slug'
      : 'Integration records name the product slug';
  const guard = o.env === 'production' ? ' --allow-production' : '';
  steps.push(
    `Optional: rewrite the ${dependent} search records. ${named}, and the nightly sync\n` +
      '     rewrites only rows whose updated_at moved. Until then those cards link the old URL,\n' +
      '     which 301s. The renamed record itself is rewritten at the next 08:00 UTC sync.\n' +
      `     pnpm --filter @aeci/api db:algolia-reset-watermark -- ${where} --entity ${dependent}\n` +
      `     Re-run with --apply${guard} to schedule the sweep.`,
  );
  if (o.queuedOldUrls.length > 0) {
    const shown = o.queuedOldUrls.slice(0, 10).map((u) => `       ${u}`);
    const more =
      o.queuedOldUrls.length > 10 ? [`       … and ${o.queuedOldUrls.length - 10} more`] : [];
    steps.push(
      `Report the ${o.queuedOldUrls.length} Search Console queue row(s) that name the old slug. They now\n` +
        '     only 301. Delete them only on a ruling (docs/runbooks/catalog.md "Rename a live slug").\n' +
        [...shown, ...more].join('\n'),
    );
  }
  if (o.env) {
    const host = TIER_HOSTS[o.env];
    steps.push(
      'Check the old URLs. Each should answer 301 with a location on the new slug. Send a\n' +
        "     browser user agent: the WAF answers curl's default with 403.\n" +
        oldPaths(o.entity, o.oldSlug)
          .map((p) => `       ${host}${p}`)
          .join('\n'),
    );
  }
  return steps;
}
